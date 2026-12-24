import type { Job } from '../store/store.js';

/**
 * What a job that has started is doing now, from its runner's reports (deploy/aws-microvm/image/
 * runner/progress.mjs, the broker's `progress`). Its steps, logs and telemetry only arrive when it
 * finishes, so this is what tells an agent at work from a job that hangs until then.
 */

/** No sign of work for this long: shown as stalled. */
export const STALL_WARN_MS = 15 * 60_000;
/**
 * No sign of work for this long: a job on the subscription worker is stopped (native/control.ts),
 * since the worker runs one job at a time and every other one waits for it. Well above what an
 * agent is silent for while one command runs. A wait the job declared (a usage limit) does not count.
 */
export const STALL_STOP_MS = 45 * 60_000;
/** The outcome of a job stopped for it. */
export const STALLED_OUTCOME = 'stalled';

export interface JobActivity {
  /** Epoch ms, this side's clock. */
  reportedAt: number;
  /** When the job last showed it was working: its agent wrote, or Updraft logged a step. */
  lastActivityAt: number;
  phase: 'working' | 'agent' | 'waiting';
  step?: 'implement' | 'review' | 'revision';
  agent?: string;
  waitReason?: 'usage_limit';
  /** Kept once past: it is when the wait stopped counting as activity. */
  waitUntil?: number;
}

const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Longer than any job may run: a larger number is not an age. */
const MAX_SECONDS = 24 * 3600;
const seconds = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SECONDS;

/** Until when it waits, relative to the report: negative once that is over. */
const offset = (v: unknown): v is number => typeof v === 'number' && seconds(Math.abs(v));

/** A runner's report, kept only where it checks out: codes, an agent's name and two ages. */
export function activityOf(raw: unknown, now: number): JobActivity | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if ((r.phase !== 'working' && r.phase !== 'agent' && r.phase !== 'waiting') || !seconds(r.idleSeconds)) return null;
  const agent = r.phase === 'agent';
  const waiting = r.phase === 'waiting';
  return {
    reportedAt: now,
    lastActivityAt: now - r.idleSeconds * 1000,
    phase: r.phase,
    ...(agent && (r.step === 'implement' || r.step === 'review' || r.step === 'revision') ? { step: r.step } : {}),
    ...(agent && typeof r.agent === 'string' && AGENT.test(r.agent) ? { agent: r.agent } : {}),
    ...(waiting && r.waitReason === 'usage_limit' ? { waitReason: r.waitReason } : {}),
    ...(waiting && offset(r.waitSeconds) ? { waitUntil: now + r.waitSeconds * 1000 } : {}),
  };
}

/** Since when the job has been without a sign of work, a declared wait counted as one. */
const quietSince = (a: JobActivity) => Math.max(a.lastActivityAt, a.waitUntil ?? 0);

/** Whether to stop the job as stalled. Never one whose runner reports nothing (an image from before reports). */
export const isStalled = (job: Pick<Job, 'activity' | 'startedAt' | 'status'>, now: number) =>
  job.status !== 'finished' && job.startedAt !== undefined && job.activity !== undefined && now - quietSince(job.activity) >= STALL_STOP_MS;

export interface JobActivityView {
  /**
   * `running`: started, and its runner says no more (an older image). `working`: Updraft's own
   * steps between agents (preparing, verifying, publishing). `stalled`: no sign of work for
   * STALL_WARN_MS.
   */
  state: 'running' | 'coding' | 'reviewing' | 'revising' | 'working' | 'waiting' | 'stalled';
  message: string;
  agent?: string;
  lastActivityAt?: string;
  idleSeconds?: number;
  /** `waiting`: for what, and until when. */
  waitReason?: 'usage_limit';
  waitUntil?: string;
  /** `stalled`, on the subscription worker: when it is stopped if nothing changes. */
  stopsAt?: string;
}

const STATES = { implement: 'coding', review: 'reviewing', revision: 'revising' } as const;
const iso = (ms: number) => new Date(ms).toISOString();

/** Undefined unless the job has started and not finished; before that, `wait` says why (native/wait.ts). */
export function jobActivity(job: Job, now: number): JobActivityView | undefined {
  if (job.status === 'finished' || job.startedAt === undefined) return undefined;
  const a = job.activity;
  if (!a) return { state: 'running', message: 'It has started. Its runner has reported no progress yet; its steps and logs arrive when it finishes.' };
  const idleSeconds = Math.max(0, Math.round((now - a.lastActivityAt) / 1000));
  const base = { ...(a.agent ? { agent: a.agent } : {}), lastActivityAt: iso(a.lastActivityAt), idleSeconds };
  if (now - quietSince(a) >= STALL_WARN_MS) {
    return { state: 'stalled', message: `Nothing it does has shown for ${Math.round(idleSeconds / 60)} minutes.`, ...base, ...(job.native ? { stopsAt: iso(quietSince(a) + STALL_STOP_MS) } : {}) };
  }
  if (a.phase === 'waiting' && (a.waitUntil === undefined || a.waitUntil > now)) {
    return { state: 'waiting', message: `An agent hit a usage limit; the job waits for it to pass${a.waitUntil !== undefined ? ` until ${iso(a.waitUntil)}` : ''}.`, ...base,
      ...(a.waitReason ? { waitReason: a.waitReason } : {}), ...(a.waitUntil !== undefined ? { waitUntil: iso(a.waitUntil) } : {}) };
  }
  if (a.phase === 'agent') {
    const state = STATES[a.step ?? 'implement'];
    return { state, message: `${a.agent ?? 'An agent'} is ${state}.`, ...base };
  }
  return { state: 'working', message: 'Updraft is preparing, verifying or publishing between agent runs.', ...base };
}
