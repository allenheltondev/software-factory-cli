import type { WorkflowEvent, WorkflowPause, WorkflowView } from '../api/client';

export const LIFECYCLE_STAGES = [
  'Triage / routing', 'Implementation', 'Verification / publication', 'Review', 'Revision / remediation', 'Delivery',
] as const;
const TRIAGE = 0, VERIFICATION = 2, REVISION = 4, DELIVERY = 5;
export type LifecycleStatus = 'Completed' | 'Running' | 'Waiting' | 'Paused' | 'Failed' | 'Canceled' | 'Closed' | 'Skipped' | 'Not observed' | 'Unknown';
export interface LifecycleAttempt {
  id: string;
  event: WorkflowEvent;
  label: string;
  status: LifecycleStatus;
  agent?: string;
  adapter?: string;
  model?: string;
  modelSource?: string;
  tier?: string;
  durationMs?: number;
  waitSeconds?: number;
  waitFor?: string;
}
/** A step's or job's outcome as a stage status. `microvm_gone` is a lost worker: the reconciler's recovered finish carries no steps. */
const result = (outcome?: string): LifecycleStatus => outcome === 'succeeded' || outcome === 'published' ? 'Completed'
  : outcome === 'canceled' ? 'Canceled' : outcome === 'skipped' || outcome === 'superseded' ? 'Skipped'
    : ['failed', 'verify_failure', 'timeout', 'error', 'publish-failed', 'microvm_gone'].includes(outcome ?? '') ? 'Failed' : 'Unknown';
export const lifecycleStage = (stage?: string): number | undefined => {
  if (stage === 'implementing') return 1;
  if (['awaiting-review', 'reviewing', 'reviewing-loop', 'changes-requested'].includes(stage ?? '')) return 3;
  if (['revising', 'fixing-ci', 'needs-human'].includes(stage ?? '')) return 4;
  if (['waiting-for-ci', 'publish-failed'].includes(stage ?? '')) return 2;
  if (['ready-to-merge', 'merging', 'merged', 'closed', 'done'].includes(stage ?? '')) return 5;
  if (stage === 'awaiting-sign-in' || stage === 'queued') return 0;
};
const stepStage = (kind: string) => kind === 'implement' ? 1 : kind === 'review' ? 3 : kind === 'revision' ? 4 : undefined;
/** Pull-request delivery states a job's finish can leave the workflow in. */
const DELIVERY_STATES = ['ready-to-merge', 'merging', 'merged', 'closed'];

/**
 * The terminal state of the reconciler's `finished` event: its stage, or, for one recorded before
 * the stage was kept on it, the fixed prefix of its id (`pr-merged:<n>@<v>`, `pr-closed:<n>@<v>`).
 */
export function terminalOf(e: Pick<WorkflowEvent, 'kind' | 'stage' | 'id'>): 'merged' | 'closed' | undefined {
  if (e.kind !== 'finished') return undefined;
  if (e.stage === 'merged' || e.stage === 'closed') return e.stage;
  return /^pr-(merged|closed):/.exec(e.id)?.[1] as 'merged' | 'closed' | undefined;
}

/** Input is one authorized workflow response. Never join jobs by issue number or timestamp.
 * Edges come only from a job's own ordered steps, from a job to its own trigger, and between jobs
 * of the same run on the same pull request, where the later one started after the earlier one's
 * finish was saved (workflow version order). Event time orders the history, not causality.
 */
export function workflowLifecycle(workflow: WorkflowView, input: readonly WorkflowEvent[], run: number, pause?: WorkflowPause, now = Date.now()) {
  const scoped = input.filter((e) => e.generation === run);
  const versioned = scoped.every((e) => typeof e.seq === 'number');
  const events = [...scoped]
    .sort((a, b) => versioned ? a.seq! - b.seq! || a.id.localeCompare(b.id) : a.at.localeCompare(b.at) || (a.seq ?? 0) - (b.seq ?? 0) || a.id.localeCompare(b.id))
    .filter((e, i, all) => all.findIndex((other) => other.id === e.id) === i);
  const stages = LIFECYCLE_STAGES.map((label) => ({ label, status: 'Not observed' as LifecycleStatus, attempts: [] as LifecycleAttempt[] }));
  /** Events with no recorded stage (a command's pause, a block from before stages were kept): shown on their own, never guessed. */
  const workflowLevel: LifecycleAttempt[] = [];
  const edges = new Map<string, number>();
  const edge = (from: number | undefined, to: number | undefined) => {
    if (from === undefined || to === undefined || from === to) return;
    const key = `${from}-${to}`; edges.set(key, (edges.get(key) ?? 0) + 1);
  };
  // What each stage said before a pause, restored when the workflow is resumed.
  const beforePause = new Map<number, LifecycleStatus>();
  const setStatus = (stage: number, status: LifecycleStatus) => {
    if (status === 'Paused' && stages[stage]!.status !== 'Paused') beforePause.set(stage, stages[stage]!.status);
    stages[stage]!.status = status;
  };
  const attempt = (e: WorkflowEvent, id: string, label: string, status: LifecycleStatus, extra: Partial<LifecycleAttempt> = {}): LifecycleAttempt =>
    ({ id, event: e, label, status, ...(e.waited ? { waitSeconds: e.waited.seconds, waitFor: e.waited.for } : {}), ...extra });
  const add = (stage: number, e: WorkflowEvent, id: string, label: string, status: LifecycleStatus, extra: Partial<LifecycleAttempt> = {}, setsStatus = true) => {
    stages[stage]!.attempts.push(attempt(e, id, label, status, extra));
    if (setsStatus) setStatus(stage, status);
  };

  // Each job's recorded stage (its start's, else its first reported step's) and pull request, from its own events only.
  const jobs = new Map<string, { stage?: number; pr?: number; started?: boolean }>();
  for (const e of events) {
    if (!e.jobId || !['job_started', 'job_finished', 'finish_recovered'].includes(e.kind)) continue;
    const j = jobs.get(e.jobId) ?? {};
    if (e.kind === 'job_started') { j.started = true; j.stage ??= lifecycleStage(e.stage); }
    j.pr ??= e.prNumber;
    jobs.set(e.jobId, j);
  }
  for (const e of events) {
    const j = e.jobId ? jobs.get(e.jobId) : undefined;
    if (j && j.stage === undefined && e.steps?.length) j.stage = e.steps.map((s) => stepStage(s.kind)).find((s) => s !== undefined);
  }
  const stageOf = (e: WorkflowEvent) => lifecycleStage(e.stage) ?? (e.jobId ? jobs.get(e.jobId)?.stage : undefined);

  /** Where each pull request's work last stood, as the latest job's finish (or the reconciler) left it. */
  const lastOnPr = new Map<number, number>();
  /** The stage each job was handed its work from, decided when it started. */
  const from = new Map<string, number>();
  const finishedJobs = new Set<string>();
  for (const e of events) {
    if (e.kind === 'job_started') {
      add(TRIAGE, e, `${e.id}:trigger`, `${e.retry ? 'Retry' : 'Trigger'}: ${e.eventName ?? 'unknown'}`, 'Completed');
      const j = e.jobId ? jobs.get(e.jobId) : undefined;
      // The issue's own trigger starts implementation; a loop job continues its pull request's work.
      const handedFrom = j?.stage === 1 || e.eventName === 'issues' ? TRIAGE : j?.pr !== undefined ? lastOnPr.get(j.pr) : undefined;
      if (handedFrom === DELIVERY && j?.pr !== undefined) {
        // Work went on after the pull request reached delivery (a reopen, a new push): delivery is
        // not current any more, and nothing runs out of delivery, so no arrow leaves it.
        add(DELIVERY, e, `${e.id}:after-delivery`, `Later job on pull request #${j.pr} after ${stages[DELIVERY]!.attempts.at(-1)?.label ?? 'delivery'}`, 'Not observed');
        lastOnPr.delete(j.pr);
      } else if (e.jobId && handedFrom !== undefined) from.set(e.jobId, handedFrom);
      continue;
    }
    if (e.kind === 'job_finished' || e.kind === 'finish_recovered') {
      // Recovery and the original finish describe the same job, not two attempts.
      if (e.jobId && finishedJobs.has(e.jobId)) continue;
      if (e.jobId) finishedJobs.add(e.jobId);
      if (e.routing) add(TRIAGE, e, `${e.id}:routing`, `Routing: ${e.routing.source}${e.routing.hops ? ` · ${e.routing.hops} routing hops` : ''}`, 'Completed', { tier: e.routing.tier });
      // The job's ordered path through the stages, as its runner reported its steps.
      const path: number[] = [];
      for (const [i, s] of (e.steps ?? []).entries()) {
        const stage = stepStage(s.kind);
        if (stage === undefined) continue;
        path.push(stage);
        add(stage, e, `${e.id}:${i}`, `${s.kind}${e.eventName === 'check_suite' && stage === REVISION ? ' (CI repair)' : ''}`, result(s.outcome), {
          agent: s.agent, adapter: s.adapter, model: s.model, modelSource: s.modelSource, tier: e.routing?.tier, durationMs: s.usage?.durationMs,
        });
        if (s.verificationPassed !== undefined || s.publication !== undefined) {
          add(VERIFICATION, e, `${e.id}:${i}:verify`, `Verification: ${s.verificationPassed === undefined ? 'unknown' : s.verificationPassed ? 'passed' : 'failed'}; publication: ${s.publication ?? 'unknown'}`,
            s.verificationPassed === false || s.publication === 'failed' ? 'Failed' : s.publication ? result(s.publication) : 'Completed');
          path.push(VERIFICATION);
        }
      }
      if (e.verificationPassed !== undefined || e.publication) {
        add(VERIFICATION, e, `${e.id}:verification`, `Job verification: ${e.verificationPassed === undefined ? 'unknown' : e.verificationPassed ? 'passed' : 'failed'}; publication: ${e.publication ?? 'unknown'}`, e.verificationPassed === false || e.publication === 'failed' ? 'Failed' : 'Completed');
        // Only the job's summary: it verified the last change a step made, if no step said so itself.
        const changed = Math.max(path.lastIndexOf(1), path.lastIndexOf(REVISION));
        if (!path.includes(VERIFICATION) && changed >= 0) path.splice(changed + 1, 0, VERIFICATION);
      }
      const job = e.jobId ? jobs.get(e.jobId) : undefined;
      if (!path.length && job?.stage !== undefined) path.push(job.stage);
      edge(e.jobId ? from.get(e.jobId) : undefined, path[0]);
      for (let i = 1; i < path.length; i++) edge(path[i - 1], path[i]);
      let last = path.at(-1);
      if (['merged', 'closed', 'ready-to-merge', 'merging', 'done'].includes(e.stage ?? '')) {
        // `done` is an issue run without a review loop (published, or nothing to do): nothing was
        // delivered, so delivery is skipped, and it is not a delivery path.
        add(DELIVERY, e, `${e.id}:delivery`, e.stage === 'done' ? 'done: no review loop, nothing merged' : e.stage!,
          e.stage === 'ready-to-merge' || e.stage === 'merging' ? 'Waiting' : e.stage === 'closed' ? 'Closed' : e.stage === 'done' ? 'Skipped' : 'Completed');
        if (DELIVERY_STATES.includes(e.stage!)) { edge(last, DELIVERY); last = DELIVERY; }
      }
      // A finish with no stage is history (a later job had started): it hands nothing on.
      if (e.stage && job?.pr !== undefined && last !== undefined) lastOnPr.set(job.pr, last);
      if (e.outcome && e.outcome !== 'succeeded' && e.outcome !== 'superseded') {
        add(path.at(-1) ?? job?.stage ?? TRIAGE, e, `${e.id}:outcome`, `Job: ${e.outcome}`, result(e.outcome));
      }
      continue;
    }
    const terminal = terminalOf(e);
    if (terminal) {
      // A person merged or closed the pull request; the reconciler saw it.
      add(DELIVERY, e, e.id, terminal === 'merged' ? 'merged' : 'closed without merge', terminal === 'merged' ? 'Completed' : 'Closed');
      if (e.prNumber !== undefined) { edge(lastOnPr.get(e.prNumber), DELIVERY); lastOnPr.set(e.prNumber, DELIVERY); }
      continue;
    }
    const control = e.control?.action;
    const label = e.control ? `${control}: ${e.control.by}${e.control.reason ? ` · ${e.control.reason}` : ''}` : e.message ?? e.stage ?? e.kind;
    // Queue admission and a missed label are triage by what they are; anything else needs a recorded stage or job.
    const stage = e.kind === 'admitted' || e.kind === 'label_missed' ? TRIAGE : e.kind === 'ci_checked' ? (lifecycleStage(e.stage) ?? VERIFICATION) : stageOf(e);
    const status: LifecycleStatus = control === 'paused' || control === 'stop_requested' ? 'Paused' : control === 'canceled' ? 'Canceled' : control === 'resumed' ? 'Completed'
      : e.kind === 'blocked' && e.reason === 'workflow_paused' ? 'Paused'
        : e.kind === 'blocked' || e.kind === 'label_missed' ? 'Failed' : e.kind === 'waiting' ? 'Waiting' : e.kind === 'finished' || e.kind === 'admitted' ? 'Completed' : 'Unknown';
    // A resume ends the pause: each paused stage says again what it said before. A recovery or an
    // unknown event is recorded in its stage without claiming anything about the stage's state.
    const setsStatus = control !== 'resumed' && status !== 'Unknown';
    if (control === 'resumed') {
      for (const [s, before] of beforePause) if (stages[s]!.status === 'Paused') stages[s]!.status = before;
      beforePause.clear();
    }
    if (stage === undefined) workflowLevel.push(attempt(e, e.id, label, status));
    else add(stage, e, e.id, label, status, {}, setsStatus);
  }
  const current = run === workflow.generation;
  if (current && workflow.status === 'active') {
    for (const e of events.filter((e) => e.kind === 'job_started' && e.jobId && !finishedJobs.has(e.jobId))) {
      const stage = lifecycleStage(e.stage);
      if (stage !== undefined) stages[stage]!.status = 'Running';
    }
  }
  let activeStage = lifecycleStage(workflow.stage);
  if (activeStage === undefined && current) activeStage = lifecycleStage(events.findLast((e) => e.kind === 'job_started')?.stage);
  if (current && workflow.status !== 'finished' && activeStage !== undefined) {
    stages[activeStage]!.status = pause || workflow.paused ? 'Paused' : workflow.reason === 'job_canceled' ? 'Canceled' : workflow.status === 'active' ? 'Running' : workflow.status === 'waiting' ? 'Waiting' : 'Failed';
  }
  // The workflow record itself says the pull request was merged or closed (its event may be past retention).
  if (current && workflow.status === 'finished' && (workflow.stage === 'merged' || workflow.stage === 'closed')) {
    stages[DELIVERY]!.status = workflow.stage === 'merged' ? 'Completed' : 'Closed';
  }
  const attempts = stages.flatMap((s) => s.attempts);
  // Loop counters are cumulative snapshots, never summed across jobs.
  const reviews = Math.max(stages[3]!.attempts.filter((a) => a.label === 'review').length, ...events.map((e) => e.loop?.reviews ?? 0));
  const revisions = Math.max(stages[REVISION]!.attempts.filter((a) => a.label.startsWith('revision')).length, ...events.map((e) => e.loop?.rounds ?? 0));
  const lastLoop = events.findLast((e) => e.loop !== undefined)?.loop;
  // Revision was passed over on the way to delivery, unless a revision (a CI repair after delivery) was seen running or failing.
  if (revisions === 0 && lastLoop?.rounds === 0 && stages[DELIVERY]!.attempts.length > 0 && stages[REVISION]!.status === 'Not observed') stages[REVISION]!.status = 'Skipped';
  const times = events.map((e) => Date.parse(e.occurredAt ?? e.at)).filter(Number.isFinite);
  const elapsedSeconds = times.length ? Math.round(Math.max(0, ((current && workflow.status !== 'finished' ? now : Math.max(...times)) - Math.min(...times)) / 1000)) : undefined;
  // A past run ends where its last recorded state left it: a merge or close the reconciler saw counts.
  const lastState = events.map((e) => terminalOf(e) ?? e.stage).findLast((s) => s !== undefined);
  return { stages, events, attempts, workflowLevel, reviews, revisions, edges: [...edges].map(([key, count]) => { const [a, b] = key.split('-').map(Number); return { from: a!, to: b!, count }; }), elapsedSeconds,
    outcome: current ? pause || workflow.paused ? 'Paused' : workflow.stage === 'ready-to-merge' ? 'Awaiting manual merge' : workflow.reason === 'job_canceled' ? 'Canceled' : `${workflow.status}: ${workflow.stage}` : lastState ?? 'Unknown historical outcome' };
}
