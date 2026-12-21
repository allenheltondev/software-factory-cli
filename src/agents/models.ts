/**
 * The models an installed agent CLI says this user can use, for the model picker in
 * `updraft configure`.
 *
 * Only Kiro has a listing command: `kiro-cli chat --list-models`
 * (https://kiro.dev/docs/reference/cli-commands/). It lists the models the signed-in account can
 * use and runs no model, so it costs no tokens. Updraft asks for `--format json` first and falls
 * back to the plain listing when that is refused. Both forms are read leniently because Kiro does
 * not promise their shape: a JSON array (or an object with a `models` array) of strings or of
 * objects with an id field, or one model per line in the text form. When nothing can be read, the
 * result says why and the picker still lets the person type an id.
 */
import { settingProblem } from './profile.js';

export interface ModelInfo {
  id: string;
  /** Name or description the CLI printed, when it differs from the id. */
  label?: string;
  /** The CLI marked this model as its default. */
  isDefault?: boolean;
}

export interface ModelListing {
  models: ModelInfo[];
  /** Why no model could be listed; absent on success. */
  error?: string;
}

type Run = (file: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; error?: string }>;

/** Adapters whose CLI can list the user's models. */
export function canListModels(adapter: string): boolean {
  return adapter === 'kiro';
}

const ID_KEYS = ['model_id', 'modelId', 'id', 'model', 'name'];
const LABEL_KEYS = ['model_name', 'modelName', 'display_name', 'displayName', 'name', 'description'];
const DEFAULT_KEYS = ['default', 'is_default', 'isDefault', 'current', 'selected'];

function str(o: Record<string, unknown>, keys: readonly string[], not?: string): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '' && v.trim() !== not) return v.trim();
  }
  return undefined;
}

function fromJson(value: unknown): ModelInfo[] | null {
  let list: unknown = value;
  let defaultId: string | undefined;
  if (list && typeof list === 'object' && !Array.isArray(list)) {
    const o = list as Record<string, unknown>;
    defaultId = str(o, ['default_model', 'defaultModel', 'default']);
    list = o.models ?? o.available_models ?? o.availableModels;
  }
  if (!Array.isArray(list)) return null;
  const out: ModelInfo[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      out.push({ id: item.trim() });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = str(o, ID_KEYS);
    if (!id) continue;
    const label = str(o, LABEL_KEYS, id);
    const isDefault = DEFAULT_KEYS.some((k) => o[k] === true);
    out.push({ id, ...(label ? { label } : {}), ...(isDefault ? { isDefault } : {}) });
  }
  if (defaultId) for (const m of out) if (m.id === defaultId) m.isDefault = true;
  return out;
}

const TOKEN_RE = /^[A-Za-z0-9][\w.:/@+-]*$/;

function fromText(text: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || line.endsWith(':')) continue;
    const marked = /^[*>✓✔●]/.test(line);
    const body = line.replace(/^[-*>•✓✔●]+\s*/, '');
    const [first = '', ...rest] = body.split(/\s+/);
    const id = first.replace(/[,;]$/, '');
    if (!TOKEN_RE.test(id) || settingProblem(id)) continue;
    const restText = rest.join(' ').trim();
    const isDefault = marked || /\(?\bdefault\b\)?/i.test(restText);
    const label = restText.replace(/\(?\b(default|current)\b\)?/gi, '').replace(/^[-|:\s]+|[-|:\s]+$/g, '').trim();
    out.push({ id, ...(label ? { label } : {}), ...(isDefault ? { isDefault } : {}) });
  }
  return out;
}

/** The models in a `--list-models` output, JSON or text; duplicates removed, CLI order kept. */
export function parseModelList(output: string): ModelInfo[] {
  const trimmed = output.trim();
  let models: ModelInfo[] | null = null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      models = fromJson(JSON.parse(trimmed));
    } catch {
      models = null;
    }
  }
  models ??= fromText(trimmed);
  const seen = new Map<string, ModelInfo>();
  for (const m of models) {
    if (settingProblem(m.id)) continue;
    const prev = seen.get(m.id);
    if (prev) prev.isDefault ||= m.isDefault;
    else seen.set(m.id, m);
  }
  return [...seen.values()];
}

/**
 * Ask the CLI at `launch` for the models this user can use. Never sends a prompt. Never throws:
 * a failure comes back as `error`.
 */
export async function listModels(adapter: string, launch: { file: string; args: readonly string[] } | null | undefined, run: Run): Promise<ModelListing> {
  if (!canListModels(adapter)) return { models: [], error: `the ${adapter} CLI has no command that lists models` };
  if (!launch) return { models: [], error: 'the CLI was not found' };
  const attempts = [
    ['chat', '--list-models', '--format', 'json'],
    ['chat', '--list-models'],
  ];
  let why = 'it listed no models';
  for (const extra of attempts) {
    try {
      const r = await run(launch.file, [...launch.args, ...extra]);
      if (r.code === 0) {
        const models = parseModelList(r.stdout.trim() ? r.stdout : r.stderr);
        if (models.length) return { models };
        why = 'its output listed no models Updraft could read';
        continue;
      }
      const said = `${r.stderr}\n${r.stdout}`.trim().split(/\r?\n/).find((l) => l.trim()) ?? '';
      why = r.timedOut ? 'it timed out' : r.error ? r.error : `it exited with code ${r.code}${said ? `: ${said.slice(0, 160)}` : ''}`;
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
  }
  return { models: [], error: `could not list models (${launch.file} chat --list-models: ${why})` };
}
