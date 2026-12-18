/**
 * A workflow: one issue's whole story across the Cloud jobs that work on it (#136, #139). A
 * labeled issue's job, the review loop's jobs on its pull request (a review, a push, a CI fix)
 * and their retries all belong to one workflow, so the console can show them as one timeline and
 * the reconciler (workflows/reconcile.ts) can tell legitimate waits from work that stopped.
 *
 * Identity: `<repositoryId>-i<issue>`, by the repository's GitHub id (stable across renames). A
 * pull request is mapped to its issue's workflow once a job reports opening it; a pull request
 * event Updraft never saw opened (published before workflows existed) gets `<repositoryId>-p<n>`.
 * A label applied again after the workflow finished, or blocked, starts a new generation of the
 * same workflow; a retry does not.
 *
 * Everything here is derived from what Updraft itself recorded (the job, the runner's checked
 * finish detail, the reconciler's own reads of GitHub), never from text an agent wrote.
 */
import type { Job, JobFinishDetail } from '../store/store.js';
import { isFailure } from '../store/store.js';
import type { JobLoop, JobRouting, LoopStage } from '../jobs/lifecycle.js';

export type WorkflowStatus = 'active' | 'waiting' | 'blocked' | 'finished';

/** Where a workflow is: the review loop's stage, or the step before it has one. */
export type WorkflowStage = 'implementing' | 'reviewing-loop' | 'awaiting-sign-in' | 'queued' | 'publish-failed' | LoopStage | 'done' | 'failed';

export interface Workflow {
  workflowId: string;
  installationId: number;
  repository: string;
  repositoryId: number;
  issue?: number;
  pullRequest?: number;
  prUrl?: string;
  /** 1 for the first labeled run; +1 each time the issue is labeled again after it finished or blocked. `pullRequest` and `prUrl` are the current run's. */
  generation: number;
  status: WorkflowStatus;
  stage: WorkflowStage;
  /** A code for why it waits or is blocked (needs_human, job_failed, ci_pending, stalled, ...). */
  reason?: string;
  /** The same, in words, and what a person can do next. */
  message?: string;
  nextAction?: string;
  /** The job running now, or the last one, and when it was created. */
  lastJobId?: string;
  lastJobAt?: string;
  /** The run each recent job belongs to (newest last, at most MAX_JOB_RUNS): a late finish is filed under its own run. */
  jobRuns?: { jobId: string; generation: number }[];
  /** When the reconciler looks at it next (ISO); absent: nothing to check. */
  nextCheckAt?: string;
  /** Since when it has waited in its current stage (ISO). */
  waitingSince?: string;
  /** Awaiting a sign-in for Codex's ChatGPT plan (#125). Absent: a Claude sign-in, as before. */
  signInProvider?: 'codex';
  /**
   * The branch commit a wait on the head's review last found GitHub's pull request not showing,
   * and when (reconcile.ts, #199): lag_stuck is blocked only on a second look that finds the same.
   */
  headLag?: { branch: string; at: string };
  /** Pull requests of earlier runs (newest last, at most MAX_PAST_PULL_REQUESTS): their events are history of the run they belong to. */
  pastPullRequests?: { number: number; generation: number }[];
  createdAt: string;
  updatedAt: string;
  /** Optimistic concurrency: incremented on every save. */
  version: number;
  /** A job queued (jobs/queue.ts) while the latest job still ran: it becomes the latest only when it starts. */
  pendingJobId?: string;
  /** Presentation overlay; the authoritative admission fence is the durable PAUSE record. */
  controlPause?: {
    jobId: string; at: number; by: string;
    /** What made the pause, when not a console stop (a command, say): for its wording only. */
    control?: PauseControl;
    /** What the workflow said before the pause, restored on resume. */
    previous: Pick<Workflow, 'status' | 'reason' | 'message' | 'nextAction' | 'nextCheckAt'>;
  };
  /**
   * Automatic recovery (workflows/recovery.ts): the latest action the reconciler took for this
   * run, and how many it took. Its key is the action's idempotency key: an action is claimed with
   * a versioned save before anything is launched, and never claimed again for the same key once
   * its attempts are spent, so a duplicate or stale look can never start a second job for it.
   */
  recovery?: WorkflowRecovery;
}

/** What made a pause, as its PAUSE record says (a command's pause or cancel, from where). Wording only: the record is the fence. */
export interface PauseControl {
  kind: 'pause' | 'cancel';
  /** Where it came from (a GitHub comment, the console, ...), as a short code. */
  source: string;
  by?: string;
}

export type RecoveryKind = 'missed_check_event' | 'lost_job';

export interface WorkflowRecovery {
  /** The run (generation) these counts belong to: a new run starts with none. */
  generation: number;
  /** Distinct actions started for this run, at most MAX_RECOVERIES_PER_RUN. */
  used: number;
  kind: RecoveryKind;
  /** `ci:<generation>:<head sha>` or `lost:<job id>`. */
  key: string;
  /** When the action was first claimed, and when it was last tried (ISO). */
  since: string;
  at: string;
  /** Tries of this action (a transient refusal is tried again, at most MAX_RECOVERY_ATTEMPTS). */
  attempts: number;
  /** missed_check_event: the job the synthesized event runs as; lost_job: the lost job retried. */
  jobId: string;
  deliveryId?: string;
  headSha?: string;
  /** What the last try came to (the launch's disposition or the retry's code), and the job it started. */
  result?: string;
  startedJobId?: string;
}

export type WorkflowEventKind = 'job_started' | 'job_finished' | 'ci_checked' | 'blocked' | 'finished' | 'waiting' | 'label_missed' | 'finish_recovered' | 'recovery'
  /** A queued job was admitted (jobs/queue.ts): it started after waiting for capacity. */
  | 'admitted'
  /** A person's control of the workflow: a stop that paused it, a resume (timeline.ts). */
  | 'control';

/** A wait that ended at an event: what it waited for, since when, and for how long (server clocks). */
export interface WorkflowWait {
  for: 'capacity' | 'sign_in' | 'ci' | 'person' | 'merge' | 'review_event' | 'pause';
  since: string;
  seconds: number;
}

/** A person's control action, as the timeline shows it. */
export interface WorkflowControl {
  /** `paused` / `canceled`: a command's (a GitHub mention's) pause or cancel. */
  action: 'stop_requested' | 'paused' | 'canceled' | 'resumed';
  /** Who: the GitHub login (or the console caller) Updraft authorized. */
  by: string;
  /** Their own short reason, as they gave it to the console. */
  reason?: string;
}

/** The route a job ran on, as the runner reported it (jobs/lifecycle.ts routingOf): fixed codes only. */
export type WorkflowRouting = Pick<JobRouting, 'source' | 'pool' | 'tier' | 'requestedTier' | 'reason' | 'hops' | 'assessedTier'>;

/** One entry of a workflow's timeline. `id` is immutable and unique: recording an event twice changes nothing. */
export interface WorkflowEvent {
  id: string;
  at: string;
  /** The workflow's version this event came with: orders events of the same instant. */
  seq?: number;
  kind: WorkflowEventKind;
  generation: number;
  jobId?: string;
  /** What started the job: issues, pull_request_review, check_suite, ... */
  eventName?: string;
  /** A retry of an earlier job, from the console or a redelivery. */
  retry?: boolean;
  outcome?: string;
  stage?: WorkflowStage;
  prNumber?: number;
  prUrl?: string;
  /** The steps the job reported: role (implement, review, revision), agent profile, the adapter, model and effort it ran with, and outcome. */
  steps?: { kind: string; agent?: string; adapter?: string; model?: string; effort?: string; modelSource?: 'configured' | 'response'; verificationPassed?: boolean; publication?: string; outcome?: string; usage?: StepUsage }[];
  /** The route the job ran on (tier, the tier first chosen, why), once the runner reported it. */
  routing?: WorkflowRouting;
  verificationPassed?: boolean;
  publication?: string;
  /** A code for why (a queue wait's reason, a queue end's, a block's). */
  reason?: string;
  /** The wait this event ended. */
  waited?: WorkflowWait;
  /** A person's stop or resume. */
  control?: WorkflowControl;
  /** When it happened, where that is earlier than when it was recorded (`at`): a finish found later from the job's own record. */
  occurredAt?: string;
  /** The job ran on a Claude subscription worker: its cost is an estimate, not what was billed. */
  subscription?: boolean;
  loop?: Pick<JobLoop, 'rounds' | 'maxRevisions' | 'reviews' | 'verdict'>;
  headSha?: string;
  /** In Updraft's own words. */
  message?: string;
}

/** What one step reported it used: tokens, the agent's own cost estimate, its duration. */
export interface StepUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  durationMs?: number;
}

/** Jobs whose run the workflow remembers. */
export const MAX_JOB_RUNS = 50;
/** A pull request ready for a person, or stopped for one, is looked at this often: a merge or close whose delivery was missed still ends the workflow. */
export const PR_POLL_MS = 6 * 60 * 60 * 1000;

/** Earlier runs' pull requests the workflow remembers. */
export const MAX_PAST_PULL_REQUESTS = 20;

/** The earlier run a pull request belongs to, if it is not the current run's. */
const pastRunOf = (w: Workflow, pr: number | undefined): number | undefined =>
  pr === undefined || pr === w.pullRequest ? undefined : w.pastPullRequests?.findLast((p) => p.number === pr)?.generation;

const withJobRun = (w: Workflow, jobId: string, generation: number): Workflow['jobRuns'] =>
  [...(w.jobRuns ?? []).filter((r) => r.jobId !== jobId), { jobId, generation }].slice(-MAX_JOB_RUNS);

/** A job lost with its worker is looked at this soon after: automatic recovery (workflows/recovery.ts) decides whether it may be retried. */
export const LOST_JOB_LOOK_MS = 5 * 60 * 1000;

/** A job that waits for a Claude sign-in is blocked once it has waited this long. */
export const SIGN_IN_LIMIT_MS = 24 * 60 * 60 * 1000;
/** After a job's maximum duration, how long its finish has to be recorded before the reconciler looks at the job itself. */
export const FINISH_GRACE_MS = 15 * 60 * 1000;

/** How long a CI wait goes before the reconciler first looks at GitHub itself. */
export const CI_FIRST_CHECK_MS = 15 * 60 * 1000;
/** Between its looks while checks are still pending. */
export const CI_RECHECK_MS = 15 * 60 * 1000;
/** A head whose checks have not finished after this is blocked: a person has to look. */
export const CI_WAIT_LIMIT_MS = 24 * 60 * 60 * 1000;
/** A loop stage that waits for an event (a review, a push) is looked at after this, and blocked after STALL_LIMIT_MS. */
export const STALL_CHECK_MS = 2 * 60 * 60 * 1000;
export const STALL_LIMIT_MS = 6 * 60 * 60 * 1000;
/**
 * Loop stages in which the pull request waits on a review of its head: a check suite may be the
 * only delivery for it (recorder.ts loopWaitsOnHead, #197), and GitHub's pull request may lag
 * behind the App's own push of that head.
 */
export const LOOP_WAITS_ON_HEAD = ['awaiting-review', 'reviewing', 'revising'] as const;
/**
 * How long a workflow waits in one of those stages while GitHub's pull request still shows another
 * commit than its branch (the App's push never reached the pull request): then it is blocked as
 * `lag_stuck`, with a please-act comment (reconcile.ts, #199). Such a wait is looked at
 * HEAD_LAG_RECHECK_MS before this, instead of after STALL_CHECK_MS, and again at it.
 */
export const HEAD_LAG_LIMIT_MS = 30 * 60 * 1000;
/**
 * A mismatch first seen at or past HEAD_LAG_LIMIT_MS is looked at once more, this long after, and
 * blocked only if the branch is still at the same commit GitHub's pull request does not show: a
 * person's push that GitHub had not shown yet at that one look does not block the workflow (#199).
 */
export const HEAD_LAG_RECHECK_MS = 5 * 60 * 1000;

const ISSUE_EVENTS = new Set(['issues']);

export function workflowIdFor(repositoryId: number, o: { issue?: number; pullRequest?: number }): string | null {
  if (o.issue !== undefined) return `${repositoryId}-i${o.issue}`;
  if (o.pullRequest !== undefined) return `${repositoryId}-p${o.pullRequest}`;
  return null;
}

export const WORKFLOW_ID = /^[0-9]{1,20}-[ip][0-9]{1,10}$/;

/** A retry: a console retry or a GitHub redelivery a failed job gave its claim back for. */
export const isRetryDelivery = (job: Pick<Job, 'deliveryId'>) => job.deliveryId.startsWith('retry-');

const iso = (ms: number) => new Date(ms).toISOString();

function stageOfStart(job: Pick<Job, 'eventName'>): WorkflowStage {
  if (ISSUE_EVENTS.has(job.eventName)) return 'implementing';
  if (job.eventName === 'check_suite') return 'fixing-ci';
  return 'reviewing-loop';
}

/** A new workflow for a job's first event. */
export function newWorkflow(job: Pick<Job, 'installationId' | 'repository' | 'repositoryId' | 'issue' | 'pullRequest'>, workflowId: string, at: number): Workflow {
  return {
    workflowId,
    installationId: job.installationId,
    repository: job.repository,
    repositoryId: job.repositoryId,
    ...(job.issue !== undefined ? { issue: job.issue } : {}),
    ...(job.pullRequest !== undefined ? { pullRequest: job.pullRequest } : {}),
    generation: 1,
    status: 'active',
    stage: 'implementing',
    createdAt: iso(at),
    updatedAt: iso(at),
    version: 0,
  };
}

const clearWait = (w: Workflow): Workflow => {
  const { reason: _r, message: _m, nextAction: _n, nextCheckAt: _c, waitingSince: _w, controlPause: _p, signInProvider: _s, headLag: _h, ...rest } = w;
  return rest as Workflow;
};

/**
 * Labeled again once it had ended: a new run, not a retry. A job parked before it started (a
 * Claude sign-in or reconnect wait) began its run when it was parked, so its start is not a new one.
 */
function isNewRun(w: Workflow, job: Pick<Job, 'eventName'> & { jobId?: string; deliveryId?: string }): boolean {
  return ISSUE_EVENTS.has(job.eventName) && !(job.deliveryId !== undefined && isRetryDelivery({ deliveryId: job.deliveryId })) &&
    (w.status === 'finished' || w.status === 'blocked') && w.lastJobId !== undefined && (job.jobId === undefined || w.lastJobId !== job.jobId);
}

function newRun(w: Workflow): Workflow {
  const { pullRequest, prUrl: _u, ...rest } = w;
  return {
    ...rest,
    ...(pullRequest !== undefined ? { pastPullRequests: [...(w.pastPullRequests ?? []).filter((p) => p.number !== pullRequest), { number: pullRequest, generation: w.generation }].slice(-MAX_PAST_PULL_REQUESTS) } : {}),
  } as Workflow;
}

/** A job of the workflow was launched. */
export function onJobStarted(w: Workflow, job: Pick<Job, 'jobId' | 'eventName' | 'deliveryId' | 'pullRequest'> & Partial<Pick<Job, 'expiresAt' | 'native' | 'createdAt'>>, at: number): { workflow: Workflow; event: WorkflowEvent } {
  const retry = isRetryDelivery(job);
  const again = isNewRun(w, job);
  // A job on an earlier run's pull request (an event on it after the issue was labeled again):
  // history of that run, which changes nothing about the current one.
  const pastRun = again ? undefined : pastRunOf(w, job.pullRequest);
  if (pastRun !== undefined) {
    return {
      workflow: { ...w, jobRuns: withJobRun(w, job.jobId, pastRun), updatedAt: iso(at) },
      event: { id: `${job.jobId}:started`, at: iso(at), kind: 'job_started', generation: pastRun, jobId: job.jobId, eventName: job.eventName, ...(retry ? { retry: true } : {}), ...(job.native ? { subscription: true } : {}), prNumber: job.pullRequest, message: `On pull request #${job.pullRequest} of run ${pastRun}: history only, the current run is not changed.` },
    };
  }
  const generation = again ? w.generation + 1 : w.generation;
  // A new run starts from no pull request: the last run's is history, and what it found or did
  // there (its pull request, its CI) says nothing about this one.
  const base = again ? newRun(w) : w;
  const workflow: Workflow = {
    ...clearWait(base),
    generation,
    status: 'active',
    stage: stageOfStart(job),
    lastJobId: job.jobId,
    lastJobAt: job.createdAt ?? iso(at),
    jobRuns: withJobRun(w, job.jobId, generation),
    ...(job.pullRequest !== undefined && base.pullRequest === undefined ? { pullRequest: job.pullRequest } : {}),
    // Looked at once the job could no longer be running: a finish that was never recorded is found then.
    ...(job.expiresAt !== undefined ? { nextCheckAt: iso(job.expiresAt + FINISH_GRACE_MS) } : {}),
    updatedAt: iso(at),
  };
  // A pending queued job that starts is pending no more.
  if (workflow.pendingJobId === job.jobId) delete workflow.pendingJobId;
  return {
    workflow,
    event: {
      id: `${job.jobId}:started`,
      at: iso(at),
      kind: 'job_started',
      generation,
      jobId: job.jobId,
      eventName: job.eventName,
      ...(retry ? { retry: true } : {}),
      ...(job.native ? { subscription: true } : {}),
      // The pull request the job runs on: the lifecycle view links it to the job that opened it.
      ...(job.pullRequest !== undefined ? { prNumber: job.pullRequest } : {}),
      stage: workflow.stage,
    },
  };
}

/**
 * A job of the workflow finished, with the runner's checked detail (or none: it never reported,
 * its microVM is gone). What state the workflow is in now follows from where the review loop
 * left the pull request, and from the outcome.
 */
export function onJobFinished(
  w: Workflow,
  job: Pick<Job, 'jobId' | 'eventName'> & Partial<Pick<Job, 'createdAt' | 'pullRequest'>>,
  outcome: string,
  detail: JobFinishDetail | undefined,
  at: number,
): { workflow: Workflow; event: WorkflowEvent } {
  // Only the workflow's latest job decides its state. Any other job's finish (an earlier job's,
  // late or replayed, whatever stage the workflow is in now) is history, filed under its own run.
  // A job whose start was never recorded is the latest only if it was created after the last one.
  // A job on (or reporting) an earlier run's pull request is history of that run.
  const known = (w.jobRuns ?? []).find((r) => r.jobId === job.jobId);
  const pastRun = pastRunOf(w, job.pullRequest) ?? pastRunOf(w, detail?.prNumber);
  const lostStart = !known && w.lastJobId !== undefined && w.lastJobId !== job.jobId && job.createdAt !== undefined && w.lastJobAt !== undefined && job.createdAt > w.lastJobAt;
  const isLatest = (known === undefined || known.generation === w.generation) && pastRun === undefined && (w.lastJobId === undefined || w.lastJobId === job.jobId || lostStart);
  // A pull request a person already merged or closed (seen by the reconciler) stays that way.
  const ended = w.status === 'finished' && (w.stage === 'merged' || w.stage === 'closed');
  const superseded = !isLatest || ended;
  const run = known?.generation ?? pastRun ?? w.generation;
  const loop = detail?.loop;
  const prNumber = detail?.prNumber;
  const eventPr = prNumber ?? job.pullRequest;
  const base: Workflow = {
    ...w,
    // A job whose start was never recorded, created after the last one: the latest from now on.
    ...(lostStart || w.lastJobId === undefined ? { lastJobId: job.jobId, ...(job.createdAt ? { lastJobAt: job.createdAt } : {}), jobRuns: withJobRun(w, job.jobId, w.generation) } : {}),
    ...(prNumber !== undefined && w.pullRequest === undefined ? { pullRequest: prNumber } : {}),
    ...(detail?.prUrl && !w.prUrl ? { prUrl: detail.prUrl } : {}),
    updatedAt: iso(at),
  };
  const event: WorkflowEvent = {
    id: `${job.jobId}:finished`,
    at: iso(at),
    kind: 'job_finished',
    generation: run,
    jobId: job.jobId,
    eventName: job.eventName,
    outcome,
    // The pull request it reported, or the one it ran on (a review-loop job's).
    ...(eventPr !== undefined ? { prNumber: eventPr } : {}),
    ...(detail?.prUrl ? { prUrl: detail.prUrl } : {}),
    ...(typeof detail?.verificationPassed === 'boolean' ? { verificationPassed: detail.verificationPassed } : {}),
    ...(detail?.updraftOutcome === 'publish-failed' ? { publication: 'failed' } : {}),
    ...(detail?.steps?.length ? { steps: detail.steps.map(stepOf) } : {}),
    ...(routingSummary(detail?.routing) ? { routing: routingSummary(detail?.routing)! } : {}),
    ...(loop ? { loop: { rounds: loop.rounds, reviews: loop.reviews, ...(loop.maxRevisions !== undefined ? { maxRevisions: loop.maxRevisions } : {}), ...(loop.verdict ? { verdict: loop.verdict } : {}) } } : {}),
  };
  if (superseded) {
    const why = pastRun !== undefined
      ? `On pull request #${job.pullRequest ?? prNumber} of run ${pastRun}: this finish is history.`
      : isLatest
        ? `Pull request #${w.pullRequest} had already been ${w.stage}; this finish is history.`
        : 'A later job of this workflow had already started; this finish is history.';
    return { workflow: { ...w, updatedAt: iso(at) }, event: { ...event, message: why } };
  }

  const next = detail?.updraftOutcome === 'publish-failed' && outcome === 'succeeded'
    ? { ...clearWait(base), status: 'blocked' as const, stage: 'publish-failed' as const, reason: 'publish_failed', message: 'The agent finished, but its work could not be published to GitHub.', nextAction: 'Open the job to see why, fix it, then apply the label again on GitHub: the run\'s work is kept, and publication is tried again.' }
    : settle(clearWait(base), outcome, loop?.stage, at);
  return { workflow: next, event: { ...event, stage: next.stage } };
}

function settle(w: Workflow, outcome: string, stage: LoopStage | undefined, at: number): Workflow {
  const waiting = (s: WorkflowStage, reason: string, message: string, checkIn: number | null, nextAction?: string): Workflow => ({
    ...w,
    status: 'waiting',
    stage: s,
    reason,
    message,
    ...(nextAction ? { nextAction } : {}),
    waitingSince: iso(at),
    ...(checkIn !== null ? { nextCheckAt: iso(at + checkIn) } : {}),
  });
  const blocked = (s: WorkflowStage, reason: string, message: string, nextAction: string): Workflow => ({ ...w, status: 'blocked', stage: s, reason, message, nextAction });
  const finished = (s: WorkflowStage): Workflow => ({ ...w, status: 'finished', stage: s });

  if (outcome === 'canceled') return blocked('failed', 'job_canceled', 'The job was canceled; its existing PR and commits are preserved.', 'Resume automation from the stopped job, or explicitly retry it where supported.');
  if (isFailure(outcome) && outcome !== 'superseded') {
    if (outcome === 'microvm_gone') {
      // Looked at again soon: where it is safe, recovery retries it once; otherwise it stays blocked.
      return { ...blocked('failed', 'job_lost', 'The job stopped without reporting how it ended: its microVM is gone.', 'Retry the job from its page.'), nextCheckAt: iso(at + LOST_JOB_LOOK_MS) };
    }
    return blocked('failed', 'job_failed', `The last job ended ${outcome}.`, 'Open the job to see why, then retry it from its page.');
  }
  switch (stage) {
    case 'merged':
      return finished('merged');
    case 'closed':
      return finished('closed');
    case 'ready-to-merge':
      return waiting('ready-to-merge', 'ready_for_person', 'Review and checks are done: the pull request is ready for a person to merge.', PR_POLL_MS, 'Merge the pull request.');
    case 'needs-human':
      return { ...blocked('needs-human', 'needs_human', 'The review loop stopped for a person: its revision rounds ran out, or something only a person can decide.', 'Read the pull request\'s last comments and act on them.'), nextCheckAt: iso(at + PR_POLL_MS) };
    case 'waiting-for-ci':
      return waiting('waiting-for-ci', 'ci_pending', "Waiting for the pull request's checks. No worker is held while they run.", CI_FIRST_CHECK_MS);
    case 'merging':
      return waiting('merging', 'merging', 'Merging once the merge conditions hold.', STALL_CHECK_MS);
    case undefined:
      // No review loop: an issue run that published, or found nothing to do.
      return finished('done');
    default:
      // awaiting-review, reviewing, changes-requested, revising, fixing-ci: the next job comes from a GitHub event.
      // A wait on the head's review is looked at sooner: GitHub's pull request may never show the
      // App's push (#199). First HEAD_LAG_RECHECK_MS before the cap, so the second look a block
      // needs falls at the cap.
      return waiting(stage, 'awaiting_event', 'Waiting for the next step of the review loop to start.', (LOOP_WAITS_ON_HEAD as readonly string[]).includes(stage) ? HEAD_LAG_LIMIT_MS - HEAD_LAG_RECHECK_MS : STALL_CHECK_MS);
  }
}

/** A step as the timeline keeps it: what ran and how it ended, never what it wrote. */
function stepOf(s: NonNullable<JobFinishDetail['steps']>[number]): NonNullable<WorkflowEvent['steps']>[number] {
  const usage = usageOf(s.usage);
  return {
    kind: s.kind,
    ...(s.agent ? { agent: s.agent } : {}),
    ...(s.adapter ? { adapter: s.adapter } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.modelSource ? { modelSource: s.modelSource } : {}),
    ...(typeof s.verificationPassed === 'boolean' ? { verificationPassed: s.verificationPassed } : {}),
    ...(s.publication ? { publication: s.publication } : {}),
    ...(s.outcome ? { outcome: s.outcome } : {}),
    ...(usage ? { usage } : {}),
  };
}

function routingSummary(r: JobRouting | undefined): WorkflowRouting | null {
  if (!r) return null;
  return {
    source: r.source,
    ...(r.pool ? { pool: r.pool } : {}),
    ...(r.hops !== undefined ? { hops: r.hops } : {}),
    ...(r.tier ? { tier: r.tier } : {}),
    ...(r.requestedTier ? { requestedTier: r.requestedTier } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.assessedTier ? { assessedTier: r.assessedTier } : {}),
  };
}

function usageOf(u: { inputTokens?: number; outputTokens?: number; costUsd?: number; durationMs?: number } | undefined): StepUsage | null {
  if (!u) return null;
  const out: StepUsage = {};
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const set = (k: keyof StepUsage, v: unknown) => {
    const n = num(v);
    if (n !== undefined) out[k] = n;
  };
  set('inputTokens', u.inputTokens);
  set('outputTokens', u.outputTokens);
  set('costUsd', u.costUsd);
  set('durationMs', u.durationMs);
  return Object.keys(out).length ? out : null;
}

/** A job is waiting for something only a person can give (a Claude sign-in): the workflow waits, and blocks after SIGN_IN_LIMIT_MS. */
export function onJobWaiting(
  w: Workflow,
  job: { jobId?: string; eventName: string; deliveryId?: string },
  why: { reason: string; message: string; nextAction: string; provider?: 'codex' },
  at: number,
): { workflow: Workflow; event: WorkflowEvent } {
  // A new label parked for a sign-in starts its run now: the job that starts later continues it.
  const again = isNewRun(w, job);
  const generation = again ? w.generation + 1 : w.generation;
  const base = again ? newRun(w) : w;
  const workflow: Workflow = {
    ...clearWait(base),
    generation,
    status: 'waiting',
    stage: 'awaiting-sign-in',
    reason: why.reason,
    message: why.message,
    nextAction: why.nextAction,
    ...(why.provider === 'codex' ? { signInProvider: 'codex' as const } : {}),
    waitingSince: iso(at),
    nextCheckAt: iso(at + SIGN_IN_LIMIT_MS),
    ...(job.jobId ? { lastJobId: job.jobId, lastJobAt: iso(at), jobRuns: withJobRun(w, job.jobId, generation) } : {}),
    updatedAt: iso(at),
  };
  return {
    workflow,
    event: { id: `${job.jobId ?? `pending-${job.deliveryId ?? 'unknown'}`}:waiting:${why.reason}`, at: iso(at), kind: 'waiting', generation, ...(job.jobId ? { jobId: job.jobId } : {}), eventName: job.eventName, stage: 'awaiting-sign-in', message: why.message },
  };
}

/**
 * A job waits in the admission queue (jobs/queue.ts) for execution capacity: the workflow waits,
 * with why, and needs no one to act. It is not due a reconciler look: the queue's dispatcher starts
 * the job, or records why it never will (onQueueEnded). A relabel queued after the last run ended
 * starts a new run now, as a parked sign-in does; an event on an earlier run's pull request is history.
 */
export function onJobQueued(
  w: Workflow,
  job: { jobId: string; eventName: string; deliveryId?: string; pullRequest?: number },
  why: { reason: string; message: string },
  at: number,
): { workflow: Workflow; event: WorkflowEvent } | null {
  // Known already: it started (its admission's start can be recorded before the enqueue's own
  // record of the wait, now that the enqueue lets go of its delivery first), or it was recorded
  // queued before. Nothing to add: a late "queued" must never move a started job back.
  if ((w.jobRuns ?? []).some((r) => r.jobId === job.jobId) || w.lastJobId === job.jobId) return null;
  const again = isNewRun(w, job);
  const pastRun = again ? undefined : pastRunOf(w, job.pullRequest);
  const event = (generation: number, message: string): WorkflowEvent => ({ id: `${job.jobId}:queued`, at: iso(at), kind: 'waiting', generation, jobId: job.jobId, eventName: job.eventName, stage: 'queued', message });
  if (pastRun !== undefined) {
    return { workflow: { ...w, jobRuns: withJobRun(w, job.jobId, pastRun), updatedAt: iso(at) }, event: event(pastRun, `On pull request #${job.pullRequest} of run ${pastRun}: queued, history only.`) };
  }
  // The run's latest job has not finished: it runs (CI finishing on its own pull request, a review
  // while it revises), or it has not started yet itself (parked for a Claude sign-in, or queued).
  // It stays the workflow's latest job, and what becomes of it decides the workflow's state. This
  // queued job is only pending; its start makes it the latest then.
  const unfinished = w.status === 'active' || (w.status === 'waiting' && (w.stage === 'awaiting-sign-in' || w.stage === 'queued'));
  if (unfinished && !again && w.lastJobId !== undefined) {
    const why2 = w.status === 'active' ? 'which is still running' : w.stage === 'queued' ? 'which is queued too' : 'which waits for a Claude sign-in';
    return {
      workflow: { ...w, pendingJobId: job.jobId, jobRuns: withJobRun(w, job.jobId, w.generation), updatedAt: iso(at) },
      event: event(w.generation, `${why.message} Pending behind job ${w.lastJobId}, ${why2}.`),
    };
  }
  const generation = again ? w.generation + 1 : w.generation;
  const base = again ? newRun(w) : w;
  const workflow: Workflow = {
    ...clearWait(base),
    generation,
    status: 'waiting',
    stage: 'queued',
    reason: why.reason,
    message: why.message,
    nextAction: 'No action is needed: the job starts automatically when capacity is available.',
    waitingSince: iso(at),
    lastJobId: job.jobId,
    lastJobAt: iso(at),
    jobRuns: withJobRun(w, job.jobId, generation),
    updatedAt: iso(at),
  };
  return { workflow, event: event(generation, why.message) };
}

/**
 * A queued job will not start (its label was removed, its issue closed, a stop paused the
 * workflow, a budget or a key refused it, or it waited too long). Only while it is still the
 * workflow's latest job and still queued: anything newer decides the workflow's state.
 */
export function onQueueEnded(
  w: Workflow,
  job: { jobId: string },
  why: { reason: string; message: string; nextAction?: string },
  at: number,
): { workflow: Workflow; event: WorkflowEvent } | null {
  // Pending behind a job that still runs, or ran: history only. That job decides the state.
  if (w.pendingJobId === job.jobId) {
    const { pendingJobId: _p, ...rest } = w;
    return { workflow: { ...rest, updatedAt: iso(at) }, event: { id: `${job.jobId}:queue-ended`, at: iso(at), kind: 'waiting', generation: w.generation, jobId: job.jobId, stage: 'queued', message: `${why.message} (A queued job that never started; the workflow follows its other jobs.)` } };
  }
  if (w.lastJobId !== job.jobId || w.stage !== 'queued' || w.status !== 'waiting') return null;
  const { waitingSince: _w, nextCheckAt: _c, nextAction: _n, ...rest } = w;
  return {
    workflow: { ...rest, status: 'blocked', reason: why.reason, message: why.message, ...(why.nextAction ? { nextAction: why.nextAction } : {}), updatedAt: iso(at) },
    event: { id: `${job.jobId}:queue-ended`, at: iso(at), kind: 'blocked', generation: w.generation, jobId: job.jobId, stage: 'queued', message: why.message },
  };
}

/**
 * A queued pull request event was folded into another job of the same pull request (coalesced):
 * that job, which reads the pull request as it is, is the workflow's from now on. The queued job
 * never runs, so the workflow must not keep waiting on it.
 */
export function onQueueCovered(w: Workflow, job: { jobId: string }, holderJobId: string | undefined, at: number): { workflow: Workflow; event: WorkflowEvent } | null {
  const message = `Folded into ${holderJobId ? `job ${holderJobId}` : 'another job'} of the same pull request, which sees this event.`;
  const event: WorkflowEvent = { id: `${job.jobId}:queue-covered`, at: iso(at), kind: 'waiting', generation: w.generation, jobId: job.jobId, stage: 'queued', message };
  if (w.pendingJobId === job.jobId) {
    const { pendingJobId: _p, ...rest } = w;
    return { workflow: { ...rest, updatedAt: iso(at) }, event };
  }
  if (w.lastJobId !== job.jobId || w.stage !== 'queued' || w.status !== 'waiting') return null;
  const base = clearWait(w);
  if (!holderJobId) {
    // Covered, by a job not named: the latest is unknown; the loop waits for its next event.
    return { workflow: { ...base, status: 'waiting', stage: 'reviewing-loop', reason: 'awaiting_event', message, waitingSince: iso(at), nextCheckAt: iso(at + STALL_CHECK_MS), updatedAt: iso(at) }, event };
  }
  return {
    workflow: { ...base, status: 'active', stage: 'reviewing-loop', lastJobId: holderJobId, lastJobAt: iso(at), jobRuns: withJobRun(w, holderJobId, w.generation), updatedAt: iso(at) },
    event,
  };
}
