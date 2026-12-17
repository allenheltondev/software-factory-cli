/**
 * Hidden tests of a benchmark case (#224): a test suite the coding agent never sees, run against the
 * job's final pull request head after its last agent step. The harness names it in the dispatch
 * body; the launcher records it on the job; the broker hands it to the runner with the job's own
 * repository (never one from the request); the runner reports `{ status, counts, durationMs }` at
 * the finish; the Job Finished event carries that as `quality.hiddenTests`.
 *
 * The runner (deploy/aws-microvm/image/runner/hidden-tests.mjs) checks the spec with the same rules.
 */

export interface HiddenTestsSpec {
  /** A ref of the benchmark repository holding the hidden files, e.g. `refs/updraft/hidden/<caseId>`. */
  ref: string;
  /**
   * The commit `ref` must point at, 40 hex characters: the grader revision, pinned per benchmark run
   * by the dispatcher so every arm of a case is graded by the same tests. The runner refuses any other.
   */
  sha: string;
  /** Relative paths overlaid from that ref onto the pull request head. */
  paths: string[];
  /** Run in the job's sandbox, in the overlaid checkout. */
  command: string;
}

export const HIDDEN_TESTS_STATUSES = ['passed', 'failed', 'error', 'not-run'] as const;
export type HiddenTestsStatus = (typeof HIDDEN_TESTS_STATUSES)[number];

export interface HiddenTestsResult {
  status: HiddenTestsStatus;
  passed?: number;
  failed?: number;
  total?: number;
  durationMs?: number;
}

const MAX_PATHS = 50;
/**
 * A ref of the benchmark repository by its full name. Not a branch, tag or pull request ref:
 * those are what a clone, the base-branch fetch or GitHub's UI bring in front of an agent.
 */
const REF = /^refs\/[A-Za-z0-9._/-]{1,240}$/;
const VISIBLE_REF = /^refs\/(heads|tags|pull)\//;
const SEGMENT = /^[A-Za-z0-9_@+=,.-]+$/;
const SHA = /^[0-9a-f]{40}$/;

function refOk(ref: unknown): ref is string {
  if (typeof ref !== 'string' || !REF.test(ref) || VISIBLE_REF.test(ref)) return false;
  // git check-ref-format: no empty, dot-led or `.lock` components, no `..`.
  return ref.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock')) && !ref.includes('..');
}

/** A path relative to the repository root: no leading `/`, no `.`, `..` or `.git` segment; a trailing `/` names a directory. */
export function hiddenTestsPathOk(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 256) return false;
  const parts = raw.endsWith('/') ? raw.slice(0, -1).split('/') : raw.split('/');
  return parts.every((part) => SEGMENT.test(part) && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' && !part.startsWith('-'));
}

/**
 * The dispatch body's `hiddenTests`: undefined when absent, null when present and not valid
 * (the dispatch is then refused as `invalid_benchmark`).
 */
export function hiddenTestsSpecOf(raw: unknown): HiddenTestsSpec | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { ref, sha, paths, command, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) return null;
  if (!refOk(ref) || typeof sha !== 'string' || !SHA.test(sha)) return null;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_PATHS || !paths.every(hiddenTestsPathOk)) return null;
  // eslint-disable-next-line no-control-regex
  if (typeof command !== 'string' || command.trim() === '' || command.length > 1000 || /[\u0000-\u001f\u007f]/.test(command)) return null;
  return { ref, sha, paths: [...paths], command };
}

const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000_000 ? v : undefined);

/** What the runner reported, kept only as a status and counts (broker finish, Job Finished event). */
export function hiddenTestsResultOf(raw: unknown): HiddenTestsResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.status !== 'string' || !(HIDDEN_TESTS_STATUSES as readonly string[]).includes(r.status)) return undefined;
  const out: HiddenTestsResult = { status: r.status as HiddenTestsStatus };
  for (const name of ['passed', 'failed', 'total'] as const) {
    const n = count(r[name]);
    if (n !== undefined) out[name] = n;
  }
  const duration = count(r.durationMs);
  if (duration !== undefined && duration <= 24 * 3600 * 1000) out.durationMs = duration;
  return out;
}

/**
 * The Job Finished event's `quality` object, as far as #224 fills it: only `hiddenTests`. #223
 * defines the rest of `quality` (acceptance, findings, tests, checks); when it lands, this helper
 * is where the two are put together. Undefined when there is nothing to report.
 */
export function qualityOf(hiddenTests: unknown): { hiddenTests: HiddenTestsResult } | undefined {
  const result = hiddenTestsResultOf(hiddenTests);
  return result ? { hiddenTests: result } : undefined;
}
