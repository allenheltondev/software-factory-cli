/**
 * Kiro adapter: one headless `kiro-cli chat --no-interactive` run per job, prompt on stdin.
 *
 * Invocation (`launch` is the resolved CLI, normally the native `kiro-cli` binary):
 *
 *   <launch> chat --no-interactive --v3 --trust-all-tools --output-format stream-json <agents.<name>.args>
 *
 * - `chat --no-interactive` runs one instruction to completion without the terminal UI
 *   (https://kiro.dev/docs/cli/headless/; `--no-interactive`: "Print first response to STDOUT
 *   without interactive mode", https://kiro.dev/docs/reference/cli-commands/). "When stdin is
 *   piped and no positional argument is given, Kiro reads the full stream as the instruction"
 *   (https://kiro.dev/docs/cli/headless/). The executor opens prompt.md as stdin and no prompt
 *   argument is ever passed, so no issue text is on the command line. A positional argument in
 *   agents.<name>.args would replace the prompt: "V2 and V3 only read stdin when no positional
 *   argument is present".
 * - `--v3` pins the agent harness. The docs recommend naming it in scripts: a headless run with
 *   no harness named runs V2, except that `--trust-all-tools` takes the interactive default
 *   (V3 on a capable machine, V2 on older-glibc Linux), so "pass `--v2` or `--v3` explicitly so
 *   the pipeline doesn't change when defaults do" (https://kiro.dev/docs/cli/agent-harness/).
 *   The adapter is written against Kiro CLI 3.0.0, where V3 is the default harness; `--v3` exists
 *   in some earlier releases too, which are not verified here (discovery and doctor note an older
 *   CLI as a warning). `--v2`, `--v3` or
 *   `--agent-engine` in agents.<name>.args replaces it (they conflict with each other,
 *   https://kiro.dev/docs/reference/cli-commands/).
 * - `--trust-all-tools` ("Allow the model to use any tool without confirmation",
 *   https://kiro.dev/docs/reference/cli-commands/) is the project's default profile: full auto
 *   inside the job worktree. Headless runs can't answer approval prompts, so without it a tool
 *   call that needs approval is denied (https://kiro.dev/docs/cli/headless/). `--trust-all-tools`
 *   or `--trust-tools` in agents.<name>.args replaces it, so a narrower profile is e.g.
 *   `args: [--trust-tools=read_file,grep_search]`.
 * - Config args go last.
 *
 * - `--output-format stream-json` writes the run's events as JSON Lines on stdout (V2 and V3,
 *   https://kiro.dev/docs/cli/headless/). Plain text names no model, credits or tool calls, so this
 *   is what a job's usage is read from. `--output-format` in agents.<name>.args replaces it.
 *
 * Output: Kiro documents only the error record, so the rest is as kiro-cli 3.5.0 on V3 writes it
 * (test/fixtures/kiro). Each line is `{type, data}`:
 * - `runStarted` (`engine`), then `sessionUpdate` records, each an ACP session update in
 *   `data.update`: `config_option_update` (the `model` option's `currentValue` is the session's
 *   model), `agent_message_chunk` (`_meta.kiro.replayId` is the same for one message's chunks;
 *   `_meta.kiro.agentSubtaskId` marks a sub-agent's), `tool_call` and `tool_call_update`, and
 *   `session_info_update` with `_meta.kiro.kind: session_usage` (the credits used so far).
 * - last, `runFinished` (`status`, `finalText`) or `runError` (`message`, `errorType`).
 * Token counts and a cost in dollars are in none of them. Usage is read by the telemetry
 * (src/telemetry/runner/telemetry.mjs, onKiro); this adapter reads the message, the model and errors.
 *
 * Result: the exit code decides (https://kiro.dev/docs/reference/exit-codes/): 0 "Command
 * completed successfully"; 1 "General failure (auth error, invalid args, operation failed)";
 * 3 an MCP server required by `--require-mcp-startup` did not start; 4 the agent a
 * non-interactive run named is unavailable (possibly after tool calls already ran). "If stdout
 * closes before completion, Kiro exits with a nonzero status" (https://kiro.dev/docs/cli/headless/).
 * The summary is what the agent said, then a status line. In plain text, the last output lines.
 *
 * Streams: kiro-cli writes its answer to stdout and its own log records, such as
 * `[INFO] [KRS] <-- GenerateAssistantResponseCommand done totalEvents=140` (kiro-cli 3.5.0), to
 * stderr. Through one shared file descriptor the two interleave in no guaranteed order, and a
 * record once landed on the end of a reviewer's unterminated verdict line, which then did not
 * read as a verdict. So the invocation asks for `separateStderr`: stdout alone is the agent's
 * output, and the stderr is appended to run.log after the run.
 *
 * Authentication: KIRO_API_KEY ("Headless mode requires an API key set as the KIRO_API_KEY
 * environment variable", https://kiro.dev/docs/cli/headless/), or a `kiro-cli login` session for
 * the worker's user, which headless runs also accept (verified with kiro-cli 3.5.0 and IAM
 * Identity Center; see kiroAuth in ../discovery.ts). The worker passes its environment through,
 * so a key belongs in the worker's runtime environment, not in agents.<name>.env (see
 * docs/agents/kiro.md).
 */
import type { AgentAdapter, AgentExit, AgentInvocation, AgentVerdict, InvocationRequest, TriageInvocationRequest } from './adapter.js';
import { defaultVerdict } from './adapter.js';
import { failureLine } from '../failure-line.js';
import { hasOption } from './claude.js';

/** The flags that set Kiro's tool-trust profile; any of them in the config's args replaces the default. */
const TRUST_FLAGS = ['--trust-all-tools', '--trust-tools'];
/** The flags that select Kiro's agent harness; any of them in the config's args replaces the default. */
const HARNESS_FLAGS = ['--v3', '--v2', '--agent-engine'];
const NO_INTERACTIVE = '--no-interactive';
const OUTPUT_FORMAT_FLAG = '--output-format';

/**
 * The Kiro CLI release this adapter is written against: the one that made V3 the default harness.
 * It is a recommended baseline, not a minimum. `--v3`, which the adapter passes by default, also
 * exists in some 2.x releases, and nothing here has been run against them.
 */
export const KIRO_V3_BASELINE_VERSION = '3.0.0';

/** True when agents.<name>.args select the harness themselves, so the adapter adds no `--v3`. */
export function kiroArgsChooseHarness(args: readonly string[]): boolean {
  return HARNESS_FLAGS.some((f) => hasOption(args, f));
}

/**
 * Whether a Kiro CLI version (as discovery parsed it from `kiro-cli --version`) is at the
 * baseline ({@link KIRO_V3_BASELINE_VERSION}) or later: 'unknown' when there is no
 * `major.minor.patch` to read. 'no' means older than the baseline, which is unverified rather
 * than unsupported. Only the numeric part is compared, so a 3.0.0 pre-release counts as 3.0.0.
 */
export function kiroSupportsV3(version: string | null): 'yes' | 'no' | 'unknown' {
  const m = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return 'unknown';
  const have = m.slice(1, 4).map(Number);
  const need = KIRO_V3_BASELINE_VERSION.split('.').map(Number);
  for (let i = 0; i < need.length; i++) {
    if (have[i]! !== need[i]!) return have[i]! > need[i]! ? 'yes' : 'no';
  }
  return 'yes';
}

/**
 * What to tell the user when the Kiro CLI is older than the baseline ('no') or its version could
 * not be read ('unknown'); null when it is at the baseline. Worded as a caution: an older CLI may
 * have `--v3` and work. `argsKey` names the config args to change.
 */
export function kiroV3Problem(version: string | null, supported: 'yes' | 'no' | 'unknown', argsKey = 'agents.<name>.args'): string | null {
  if (supported === 'yes') return null;
  const starts = 'Updraft starts Kiro with --v3';
  const remedy = `If live runs fail to start, upgrade Kiro CLI or add --v2 to ${argsKey}`;
  if (supported === 'no') {
    return (
      `Kiro CLI ${version} is older than ${KIRO_V3_BASELINE_VERSION}, the release Updraft is written against. ${starts}; ` +
      `earlier releases that have the V3 harness may work but are not verified. ${remedy}`
    );
  }
  return `could not read a Kiro CLI version${version ? ` from "${version}"` : ''}, so it is unknown whether it is ${KIRO_V3_BASELINE_VERSION} or later. ${starts}. ${remedy}`;
}

/** What Kiro's documented non-zero exit codes mean (https://kiro.dev/docs/reference/exit-codes/). */
const EXIT_MEANINGS: Readonly<Record<number, string>> = {
  1: 'general failure: an auth error, invalid arguments or a failed operation',
  3: 'an MCP server required by --require-mcp-startup did not start',
  4: 'the agent the run named (--agent or chat.defaultAgent) is not available',
};

/** One stream-json line (see the header). Every field is checked before use: Kiro documents few of them. */
interface KiroRecord {
  type: string;
  data: {
    sessionId?: unknown;
    status?: unknown;
    finalText?: unknown;
    message?: unknown;
    update?: {
      sessionUpdate?: unknown;
      content?: { type?: unknown; text?: unknown } | null;
      configOptions?: unknown;
      _meta?: { kiro?: { replayId?: unknown; agentSubtaskId?: unknown } | null } | null;
    } | null;
  };
}

const RECORD_TYPES = new Set(['runStarted', 'sessionUpdate', 'metadata', 'sandboxStatus', 'runFinished', 'runError']);

/** The output's stream-json records in order, and its other lines (plain text, stderr). */
function scan(output: string): { records: KiroRecord[]; text: string[] } {
  const records: KiroRecord[] = [];
  const text: string[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const v = JSON.parse(line) as KiroRecord;
        if (typeof v.type === 'string' && v.data && typeof v.data === 'object') {
          if (RECORD_TYPES.has(v.type)) records.push(v);
          continue;
        }
      } catch {
        // Not a record: a plain line that starts with a brace.
      }
    }
    text.push(raw);
  }
  return { records, text };
}

const last = (records: KiroRecord[], type: string) => records.filter((r) => r.type === type).at(-1);

/** What the agent itself said, each message on its own lines. A sub-agent's words are not the agent's. */
function saidText(records: KiroRecord[]): string {
  let said = '';
  let message: unknown;
  for (const { data } of records) {
    const u = data.update;
    if (u?.sessionUpdate !== 'agent_message_chunk' || typeof u.content?.text !== 'string') continue;
    const kiro = u._meta?.kiro;
    if (kiro?.agentSubtaskId !== undefined) continue;
    if (said && kiro?.replayId !== message && !said.endsWith('\n')) said += '\n';
    message = kiro?.replayId;
    said += u.content.text;
  }
  if (said) return said;
  const text = last(records, 'runFinished')?.data.finalText;
  return typeof text === 'string' ? text : '';
}

const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const kiroAdapter: AgentAdapter = {
  name: 'kiro',

  buildInvocation(req: InvocationRequest): AgentInvocation {
    const extra = [...req.extraArgs];
    const args = [...req.launch.args, 'chat'];
    if (!extra.includes(NO_INTERACTIVE)) args.push(NO_INTERACTIVE);
    if (!kiroArgsChooseHarness(extra)) args.push('--v3');
    if (!TRUST_FLAGS.some((f) => hasOption(extra, f))) args.push('--trust-all-tools');
    if (!hasOption(extra, OUTPUT_FORMAT_FLAG)) args.push(OUTPUT_FORMAT_FLAG, 'stream-json');
    args.push(...extra);
    // kiro-cli logs to stderr while it answers on stdout; keep them apart (see the header).
    return { file: req.launch.file, args, promptVia: 'stdin', separateStderr: true };
  },

  triageIsolation: 'best-effort',

  /**
   * Triage: `chat --no-interactive --v3 --trust-tools=` (an empty list trusts no tool). A headless
   * run cannot answer an approval prompt, so a tool that needs approval is denied. Kiro does not
   * document whether read-only tools run without approval, so this is not a no-tools guarantee;
   * the run starts in an empty directory. The answer is plain text: no usage is read from it. A trust flag in agents.<name>.args is refused.
   */
  buildTriageInvocation(req: TriageInvocationRequest): AgentInvocation {
    const bad = TRUST_FLAGS.find((f) => hasOption(req.extraArgs, f));
    if (bad) throw new Error(`agents.<name>.args sets ${bad}, which would give a triage run tools`);
    const args = [...req.launch.args, 'chat', NO_INTERACTIVE];
    if (!kiroArgsChooseHarness(req.extraArgs)) args.push('--v3');
    args.push('--trust-tools=', ...req.extraArgs);
    return { file: req.launch.file, args, promptVia: 'stdin', separateStderr: true };
  },

  interpretExit(exit: AgentExit): AgentVerdict {
    const fallback = defaultVerdict(exit);
    if (fallback.outcome === 'succeeded' || exit.code === null) return fallback;
    const meaning = EXIT_MEANINGS[exit.code];
    const { records, text } = scan(exit.output);
    const reported = last(records, 'runError')?.data.message;
    const said = failureLine(typeof reported === 'string' && reported.trim() ? reported : text.join('\n'));
    return {
      outcome: 'failed',
      error: `kiro-cli exited with code ${exit.code}${meaning ? ` (${meaning})` : ''}${said ? `: ${clip(said)}` : ''}`,
    };
  },

  /** Everything the agent said, as plain text output would have it. Null when the run did not finish. */
  finalMessage(output: string): string | null | undefined {
    const { records } = scan(output);
    if (!records.length) return undefined;
    return last(records, 'runFinished')?.data.status === 'success' ? saidText(records) : null;
  },

  /** The session's model as Kiro set it: `auto` when Kiro picks one per request (it does not say which). */
  observedModel(output: string): string | null {
    let model: string | null = null;
    for (const { data } of scan(output).records) {
      const options = data.update?.sessionUpdate === 'config_option_update' ? data.update.configOptions : null;
      for (const o of Array.isArray(options) ? (options as ({ id?: unknown; currentValue?: unknown } | null)[]) : []) {
        if (o?.id === 'model' && typeof o.currentValue === 'string' && o.currentValue) model = o.currentValue;
      }
    }
    return model;
  },

  summarizeOutput(output: string): string[] | null {
    const { records } = scan(output);
    if (!records.length) return null;
    const said = saidText(records);
    const finished = last(records, 'runFinished')?.data.status;
    const error = last(records, 'runError')?.data.message;
    const session = records.map((r) => r.data.sessionId).find((id) => typeof id === 'string');
    const how = typeof finished === 'string' ? finished : error !== undefined ? 'run failed' : 'no run result';
    return [
      ...(said ? said.trimEnd().split(/\r?\n/) : []),
      ...(typeof error === 'string' && error.trim() ? error.split(/\r?\n/) : []),
      `kiro: ${how}${session ? `, session ${session as string}` : ''}`,
    ];
  },
};
