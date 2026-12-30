/**
 * Best-effort classification of a failed agent CLI exit: did the subscription run out of
 * allowance, or did something else go wrong?
 *
 * Only text a CLI actually printed on exit is looked at (never a model's prose about limits in a
 * successful run, never HTTP calls of our own). The phrases below are what Claude Code, Codex CLI
 * and Kiro CLI print today; they are best effort and can change with CLI versions, which is why an
 * unrecognized failure is always `other` and keeps today's behavior (a plain failed run). Auth
 * failures are recognized first and never count as quota exhaustion.
 *
 * Pure: no I/O.
 */

/**
 * `billing`: the account behind an API key has no paid quota left. Time does not bring it back (a
 * person adds credit or changes the key), so it is an ordinary failure and never a cooldown.
 */
export type CliFailureKind = 'usage-limit' | 'billing' | 'auth' | 'other';

export interface CliFailure {
  kind: CliFailureKind;
  /** The matched line, cleaned and capped, for status and logs. */
  detail: string;
  /** usage-limit only: milliseconds until the CLI says the allowance returns, when it said so reliably. */
  retryAfterMs?: number;
}

const AUTH: readonly RegExp[] = [
  /not (logged|signed) in/i,
  /please (run )?\/?(login|log in|sign in)/i,
  /\b(invalid|missing|expired) (api key|token|credentials|authentication)/i,
  /authentication (failed|error|required)/i,
  /\b401\b.*unauthori[sz]ed|unauthori[sz]ed.*\b401\b/i,
  /\bnot authenticated\b/i,
  /\brun `?(claude|codex|kiro-cli|kiro) (login|auth)/i,
];

/** OpenAI's `insufficient_quota`, and the sentence Codex CLI prints for it. A plan's own limit is worded "You've hit your usage limit". */
const BILLING: readonly RegExp[] = [/\binsufficient_quota\b/i, /\bquota\b.*\bcheck your plan and billing\b/i];

const USAGE_LIMIT: readonly RegExp[] = [
  /usage limit/i,
  /you(?:'|’)ve hit your (?:\w+ )?limit/i,
  /\b(?:5-hour|five-hour|weekly|monthly|daily) limit (?:reached|exceeded|hit)/i,
  /\blimit reached\b.*\b(?:resets?|try again)/i,
  /\brate[- ]limit(?:ed)?\b/i,
  /\btoo many requests\b/i,
  /\b(?:http|status|error|code)\W{0,3}429\b/i,
  /\bquota (?:exceeded|exhausted|reached)\b/i,
  /\b(?:out of|no more|insufficient) (?:credits|requests)\b/i,
  /\bmonthly request limit\b/i,
];

const UNIT_MS: Record<string, number> = {
  s: 1000,
  sec: 1000,
  second: 1000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
};

/** "2 hours 30 minutes", "1 day 3 hrs", "45m": the total in ms, or undefined when no duration is stated. */
function parseDuration(text: string): number | undefined {
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])\b/gi)) {
    const unit = m[2]!.toLowerCase().replace(/s$/, '');
    const ms = UNIT_MS[unit];
    if (ms === undefined) continue;
    total += Number(m[1]) * ms;
    found = true;
  }
  return found && total > 0 ? Math.round(total) : undefined;
}

/**
 * A retry delay the CLI stated plainly: a `Retry-After: <seconds>` header, "try again in <duration>"
 * / "resets in <duration>", or Claude's legacy `...limit reached|<unix seconds>`. Anything vaguer
 * (a clock time without a date or zone, "later") is not reliable and yields undefined.
 */
function retryAfter(line: string, nowMs: number): number | undefined {
  const header = /retry-after\s*[:=]\s*(\d+)\b/i.exec(line);
  if (header) return Number(header[1]) * 1000;
  const rel = /(?:try again|retry|resets?|available again|wait)\s+in\s+([^.;,)]*?(?:\d[^.;,)]*))/i.exec(line);
  if (rel) {
    const d = parseDuration(rel[1]!);
    if (d !== undefined) return d;
  }
  const epoch = /limit reached\|(\d{10})\b/i.exec(line);
  if (epoch) {
    const at = Number(epoch[1]) * 1000;
    return at > nowMs ? at - nowMs : undefined;
  }
  return undefined;
}

const clean = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();

/**
 * What a transcript event (Codex `--json`, Claude `stream-json`) says went wrong with the run itself:
 * Codex's `error` and `turn.failed`, Claude's `result` when it reports an error, Kiro's `runError`. Every other event is
 * the agent's work (files it read, command output, what it wrote), which can mention any error.
 */
function eventErrors(o: Record<string, unknown>): unknown[] {
  if (o.type === 'error' || o.type === 'turn.failed') return [o.message, o.error, (o.error as { message?: unknown } | null | undefined)?.message];
  if (o.type === 'runError') return [(o.data as { message?: unknown } | null | undefined)?.message];
  if (o.type !== 'result') return [];
  const errors = Array.isArray(o.errors) ? (o.errors as unknown[]) : [];
  return o.is_error ? [o.result, o.error, ...errors] : errors;
}

/** Lines worth testing: plain lines, and what JSON lines report as an error (never the agent's own work). */
function candidateLines(output: string): string[] {
  const out: string[] = [];
  const add = (values: unknown[]) => {
    for (const v of values) if (typeof v === 'string' && v.trim()) out.push(clean(v));
  };
  for (const raw of output.split('\n')) {
    const line = clean(raw);
    if (!line) continue;
    if (!line.startsWith('{')) {
      out.push(line);
      continue;
    }
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // An event cut short is still not the CLI's error; anything else is a plain line.
      if (!/^\{\s*"type"\s*:/.test(line)) out.push(line);
      continue;
    }
    if (typeof o.type === 'string') add(eventErrors(o));
    else add([line, o.result, o.message, o.error, (o.error as Record<string, unknown> | null | undefined)?.message, o.detail]);
  }
  return out;
}

/**
 * Classify the output of an agent CLI that exited unsuccessfully. `adapter` is only used to name
 * the CLI in the detail today; the phrase lists are shared because the three CLIs overlap and a
 * false negative merely leaves the run an ordinary failure.
 */
export function classifyCliFailure(adapter: string, output: string, nowMs: number = Date.now()): CliFailure {
  void adapter;
  const lines = candidateLines(output);
  // The error a CLI ends on is the one that stopped it: scan from the last line backwards.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (AUTH.some((r) => r.test(line)) && !USAGE_LIMIT.some((r) => r.test(line))) {
      return { kind: 'auth', detail: line.slice(0, 200) };
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (BILLING.some((r) => r.test(line))) return { kind: 'billing', detail: line.slice(0, 200) };
    if (USAGE_LIMIT.some((r) => r.test(line))) {
      const after = retryAfter(line, nowMs) ?? retryAfter(lines.slice(i, i + 3).join(' '), nowMs);
      return { kind: 'usage-limit', detail: line.slice(0, 200), ...(after !== undefined ? { retryAfterMs: after } : {}) };
    }
  }
  return { kind: 'other', detail: '' };
}

/** The end of `output`, at most `max` characters, without a line cut at its start (half an event would read as plain text). */
export function lastWholeLines(output: string, max: number): string {
  if (output.length <= max) return output;
  const end = output.slice(-max);
  return output[output.length - max - 1] === '\n' ? end : end.slice(end.indexOf('\n') + 1);
}
