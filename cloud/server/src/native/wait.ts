import type { Job } from '../store/store.js';
import { jobLogins, providerKeys } from './provider.js';
import { loginState, type NativeStore, type Worker } from './store.js';

/**
 * Why a launched job has not started (display only; nothing here decides dispatch). A subscription
 * job is recorded `launched` as soon as it is queued on the installation's one worker, which runs
 * one job at a time, so `launched` alone does not say whether an agent is at work.
 */
export type JobWaitReason =
  /** The worker is running (or settling) another job. */
  | 'worker_busy'
  /** The worker is free and takes a job at its next poll. */
  | 'worker_next_poll'
  /** The worker has not been heard from, is being replaced, or was never there. */
  | 'worker_offline'
  /** A login the job runs on is not signed in on the worker. */
  | 'login_required'
  /** An owner paused the job's workflow. */
  | 'workflow_paused'
  /** It has its machine; the runner has not reported in yet. */
  | 'starting'
  /** The worker, or whether the workflow is paused, could not be read just now. */
  | 'unknown';

export interface JobWait {
  reason: JobWaitReason;
  message: string;
  /** Since it was launched. */
  waitedSeconds: number;
  /**
   * Its place among the jobs queued on the worker, from 1, in the order the worker looks at them.
   * That order is by job id, not by arrival: a job launched later can be ahead, or move ahead.
   */
  position?: number;
  /** How many jobs are queued on the worker, this one included. */
  queued?: number;
  /** The job the worker is on. */
  activeJobId?: string;
  /** The job's time limit, which counts from its launch: still waiting then, it ends `launch_failed`. */
  deadlineAt: string;
}

/** The worker's row and its queue, as read for display; null when the read failed. */
export type WorkerRead = { worker: Worker | null; queued: string[] } | null;
export type WorkerReader = Pick<NativeStore, 'get' | 'queued'>;

const STALE_MS = 60_000;

/** Undefined once the job has started or finished. `paused` undefined: it could not be read. */
export function jobWait(job: Job, read: WorkerRead, paused: boolean | undefined, now: number): JobWait | undefined {
  if (job.status === 'finished' || job.startedAt !== undefined) return undefined;
  const base = { waitedSeconds: Math.max(0, Math.round((now - Date.parse(job.createdAt)) / 1000)), deadlineAt: new Date(job.expiresAt).toISOString() };
  if (!job.native || job.microvmId) return { reason: 'starting', message: 'Its machine is assigned; the runner has not reported in yet.', ...base };
  if (!read) return { reason: 'unknown', message: 'It is queued on the subscription worker, whose state could not be read just now.', ...base };
  const { worker, queued } = read;
  const index = queued.indexOf(job.jobId);
  const place = { ...base, ...(index >= 0 ? { position: index + 1 } : {}), queued: queued.length };
  if (paused) return { reason: 'workflow_paused', message: 'Its workflow is paused; an owner resumes it.', ...place };
  if (!worker || worker.fenced || now - worker.heartbeatAt > STALE_MS) {
    return { reason: 'worker_offline', message: 'The subscription worker is offline or being replaced. The job is queued on it and starts when it is back.', ...place };
  }
  const missing = jobLogins(job.native).find((login) => loginState(worker, login) !== 'connected');
  if (missing) return { reason: 'login_required', message: `The subscription worker is not signed in to ${providerKeys(missing).account}.`, ...place };
  const activeJobId = (worker.active ?? worker.settling)?.jobId;
  if (activeJobId) {
    return { reason: 'worker_busy', message: `The installation's subscription worker runs one job at a time and is on ${activeJobId}.`, ...place, activeJobId };
  }
  // What is true of the worker above holds, paused or not; that the job is next does not.
  if (paused === undefined) return { reason: 'unknown', message: 'The subscription worker is free, but whether the workflow is paused could not be read just now.', ...place };
  return { reason: 'worker_next_poll', message: 'The subscription worker is free and takes a queued job at its next poll.', ...place };
}
