import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkflowEvent, WorkflowView } from '../api/client';
import { workflowLifecycle } from '../lib/workflowLifecycle';
import { WorkflowLifecycle } from './WorkflowLifecycle';

afterEach(cleanup);
const workflow: WorkflowView = { workflowId: '99-i206', repository: 'acme/web', repositoryId: 99, issue: 206, generation: 1, status: 'finished', stage: 'merged', createdAt: '2026-11-27T12:00:00Z', updatedAt: '2026-11-27T12:05:00Z' };
const start: WorkflowEvent = { id: 'j:start', jobId: 'j', kind: 'job_started', generation: 1, at: workflow.createdAt, stage: 'implementing', eventName: 'issues' };
const finish: WorkflowEvent = { id: 'j:finish', jobId: 'j', kind: 'job_finished', generation: 1, at: workflow.updatedAt, stage: 'merged', outcome: 'succeeded', prUrl: 'https://github.com/acme/web/pull/9', steps: [
  { kind: 'implement', outcome: 'succeeded', verificationPassed: true, publication: 'published' },
  { kind: 'review', outcome: 'succeeded' },
  { kind: 'revision', agent: 'coder', adapter: 'codex', model: 'recorded-model', modelSource: 'response', verificationPassed: true, publication: 'published', outcome: 'succeeded', usage: { durationMs: 60000 } },
  { kind: 'review', outcome: 'succeeded' },
], routing: { source: 'tier', tier: 'complex' }, loop: { reviews: 2, rounds: 1 } };

describe('workflow lifecycle read model', () => {
  it('deduplicates and orders shuffled events and recovered finishes without counting attempts twice', () => {
    const model = workflowLifecycle(workflow, [finish, start, start, { ...finish, id: 'recovered', kind: 'finish_recovered' }], 1);
    expect(model.events.map((e) => e.id)).toEqual(['j:start', 'j:finish', 'recovered']);
    expect(model.reviews).toBe(2);
    expect(model.revisions).toBe(1);
    expect(model.elapsedSeconds).toBe(300);
    // One job's ordered steps: implement → verify → review → revision → verify → review → merged.
    expect(model.edges).toEqual([
      { from: 0, to: 1, count: 1 }, { from: 1, to: 2, count: 1 }, { from: 2, to: 3, count: 2 }, { from: 3, to: 4, count: 1 }, { from: 4, to: 2, count: 1 }, { from: 3, to: 5, count: 1 },
    ]);
    expect(model.edges.some((e) => e.from === 5)).toBe(false);
  });
  it('isolates generations and does not invent transitions between independent jobs from time order', () => {
    const model = workflowLifecycle({ ...workflow, generation: 2 }, [start, finish, { ...finish, id: 'new', jobId: 'new', generation: 2, steps: [{ kind: 'review', outcome: 'succeeded' }], loop: { rounds: 0, reviews: 1 } }], 2);
    expect(model.reviews).toBe(1);
    expect(model.revisions).toBe(0);
    expect(model.stages[1]!.status).toBe('Not observed');
    expect(model.edges.some((e) => e.from === 4)).toBe(false);
  });
  it('uses sequence numbers to order simultaneous events and leaves incomplete history unknown', () => {
    const model = workflowLifecycle(workflow, [{ ...start, id: 'b', seq: 2 }, { ...start, id: 'z', seq: 1 }], 1);
    expect(model.events.map((e) => e.id)).toEqual(['z', 'b']);
    expect(model.stages[2]!.status).toBe('Not observed');
    expect(workflowLifecycle(workflow, [], 1).elapsedSeconds).toBeUndefined();
  });
  it('preserves version order across clock skew and represents queue waits and human controls in the job\'s stage', () => {
    // Real shapes (workflow.ts, recorder.ts): the queue's wait has a stage; admission and a stop have the job, not a stage.
    const queued: WorkflowEvent = { id: 'j:queued', jobId: 'j', eventName: 'issues', generation: 1, kind: 'waiting', stage: 'queued', seq: 1, at: '2026-11-27T12:01:00Z' };
    const admitted: WorkflowEvent = { id: 'j:admitted', jobId: 'j', eventName: 'issues', generation: 1, kind: 'admitted', seq: 2, at: '2026-11-27T12:00:00Z', waited: { for: 'capacity', seconds: 60, since: workflow.createdAt } };
    const started: WorkflowEvent = { ...start, seq: 3, at: '2026-11-27T12:00:30Z' };
    const stopped: WorkflowEvent = { id: 'control:stop:j:1', jobId: 'j', generation: 1, kind: 'control', seq: 4, at: '2026-11-27T12:02:00Z', control: { action: 'stop_requested', by: 'owner' }, message: 'Stop requested.' };
    const model = workflowLifecycle(workflow, [stopped, started, admitted, queued], 1);
    expect(model.events.map((e) => e.id)).toEqual(['j:queued', 'j:admitted', 'j:start', 'control:stop:j:1']);
    expect(model.stages[0]!.status).toBe('Completed');
    expect(model.stages[1]!.status).toBe('Paused');
    expect(model.stages[1]!.attempts[0]!.label).toBe('stop_requested: owner');
    expect(model.stages[0]!.attempts[1]).toMatchObject({ status: 'Completed', waitSeconds: 60, waitFor: 'capacity' });
    expect(workflowLifecycle({ ...workflow, status: 'waiting', stage: 'queued' }, [queued], 1).stages[0]!.status).toBe('Waiting');
  });
  it('distinguishes verification failure, CI repair retry, cancellation, pause and manual merge', () => {
    const repair: WorkflowEvent = { ...finish, stage: 'waiting-for-ci', eventName: 'check_suite', outcome: 'failed', steps: [{ kind: 'revision', verificationPassed: false, outcome: 'failed' }] };
    const failed = workflowLifecycle({ ...workflow, status: 'blocked', stage: 'waiting-for-ci' }, [{ ...start, retry: true }, repair], 1);
    expect(failed.stages[2]!.status).toBe('Failed');
    expect(failed.stages[4]!.attempts[0]!.label).toContain('CI repair');
    expect(failed.stages[0]!.attempts[0]!.label).toContain('Retry');
    const canceled = workflowLifecycle({ ...workflow, status: 'blocked', stage: 'failed', reason: 'job_canceled' }, [start], 1);
    expect(canceled.stages[1]!.status).toBe('Canceled');
    const paused = workflowLifecycle({ ...workflow, status: 'waiting', stage: 'reviewing-loop' }, [start], 1, { jobId: 'j', at: 1, by: 'owner', subject: 206, canResume: true });
    expect(paused.stages[3]!.status).toBe('Paused');
    expect(workflowLifecycle({ ...workflow, status: 'waiting', stage: 'ready-to-merge' }, [{ ...finish, stage: 'ready-to-merge' }], 1).outcome).toBe('Awaiting manual merge');
  });
});

/**
 * A run in the shapes the server records (workflows/workflow.ts, recorder.ts, reconcile.ts): an
 * issue job that implements and opens pull request #12, then separate review-loop jobs on it.
 */
const pr = 'https://github.com/acme/web/pull/12';
const separate: WorkflowEvent[] = [
  { id: 'job_issue:started', jobId: 'job_issue', kind: 'job_started', generation: 1, seq: 1, at: '2026-11-27T12:00:00Z', eventName: 'issues', stage: 'implementing' },
  { id: 'job_issue:finished', jobId: 'job_issue', kind: 'job_finished', generation: 1, seq: 2, at: '2026-11-27T12:10:00Z', eventName: 'issues', outcome: 'succeeded', prNumber: 12, prUrl: pr, verificationPassed: true,
    steps: [{ kind: 'implement', outcome: 'succeeded', verificationPassed: true, publication: 'published' }], stage: 'awaiting-review' },
  { id: 'job_rev1:started', jobId: 'job_rev1', kind: 'job_started', generation: 1, seq: 3, at: '2026-11-27T12:11:00Z', eventName: 'pull_request', prNumber: 12, stage: 'reviewing-loop' },
  { id: 'job_rev1:finished', jobId: 'job_rev1', kind: 'job_finished', generation: 1, seq: 4, at: '2026-11-27T12:15:00Z', eventName: 'pull_request', outcome: 'succeeded', prNumber: 12,
    steps: [{ kind: 'review', outcome: 'succeeded' }], loop: { rounds: 0, reviews: 1, verdict: 'changes-requested' }, stage: 'changes-requested' },
  { id: 'job_fix:started', jobId: 'job_fix', kind: 'job_started', generation: 1, seq: 5, at: '2026-11-27T12:16:00Z', eventName: 'pull_request_review', prNumber: 12, stage: 'reviewing-loop' },
  { id: 'job_fix:finished', jobId: 'job_fix', kind: 'job_finished', generation: 1, seq: 6, at: '2026-11-27T12:30:00Z', eventName: 'pull_request_review', outcome: 'succeeded', prNumber: 12,
    steps: [{ kind: 'revision', outcome: 'succeeded' }, { kind: 'review', outcome: 'succeeded' }], loop: { rounds: 1, reviews: 2, verdict: 'ready-to-merge' }, stage: 'ready-to-merge' },
];
/** The reconciler's finish once a person merged (reconcile.ts): a stage now, none on events recorded before. */
const merged: WorkflowEvent = { id: 'pr-merged:12@7', kind: 'finished', generation: 1, seq: 8, at: '2026-11-28T09:00:00Z', prNumber: 12, stage: 'merged', message: 'Pull request #12 was merged.' };
const { stage: _legacyStage, ...legacyMerged } = merged;
const pending: WorkflowView = { ...workflow, status: 'waiting', stage: 'ready-to-merge' };
const nextRun: WorkflowEvent = { id: 'job_new:started', jobId: 'job_new', kind: 'job_started', generation: 2, seq: 9, at: '2026-11-29T09:00:00Z', eventName: 'issues', stage: 'implementing' };
const commandPause: WorkflowEvent = { id: 'control:paused:control-555:1', kind: 'control', generation: 1, seq: 10, at: '2026-11-27T12:17:00Z', jobId: 'control-555', control: { action: 'paused', by: 'pat' } };

describe('workflow lifecycle lost worker', () => {
  it('shows a recovered finish of a lost worker (microvm_gone, no steps) as a failed stage', () => {
    const lost: WorkflowEvent = { id: 'job_issue:recovered', jobId: 'job_issue', kind: 'finish_recovered', generation: 1, seq: 2, at: '2026-11-27T12:10:00Z', eventName: 'issues', outcome: 'microvm_gone', stage: 'failed',
      message: 'The job had finished without its result reaching this workflow; recorded from the job\'s own record.' };
    // The current run, blocked on the lost job, and the same run viewed as a past one.
    for (const view of [{ ...workflow, status: 'blocked', stage: 'failed', reason: 'job_lost' } as WorkflowView, { ...workflow, generation: 2, status: 'active', stage: 'implementing' } as WorkflowView]) {
      const model = workflowLifecycle(view, [separate[0]!, lost], 1);
      expect(model.stages[1]!.status).toBe('Failed');
      expect(model.stages[1]!.attempts.map((a) => [a.label, a.status])).toEqual([['Job: microvm_gone', 'Failed']]);
    }
  });
});

describe('workflow lifecycle delivery (manual merge or close)', () => {
  it('completes delivery from the reconciler\'s finish, with or without the stage on the event', () => {
    for (const finished of [merged, legacyMerged]) {
      const model = workflowLifecycle(workflow, [...separate, finished], 1);
      expect(model.stages[5]!.status).toBe('Completed');
      expect(model.stages[5]!.attempts.map((a) => [a.label, a.status])).toEqual([['ready-to-merge', 'Waiting'], ['merged', 'Completed']]);
      expect(model.stages[0]!.attempts.some((a) => a.event.kind === 'finished')).toBe(false);
      expect(model.workflowLevel).toEqual([]);
    }
    expect(workflowLifecycle(pending, separate, 1).stages[5]!.status).toBe('Waiting');
  });
  it('marks a pull request closed without a merge as closed, not delivered', () => {
    const closed: WorkflowEvent = { ...legacyMerged, id: 'pr-closed:12@7', message: 'Pull request #12 was closed.' };
    const model = workflowLifecycle({ ...workflow, stage: 'closed' }, [...separate, closed], 1);
    expect(model.stages[5]!.status).toBe('Closed');
    expect(model.stages[5]!.attempts.at(-1)!.label).toBe('closed without merge');
  });
  it('skips delivery for an issue run that ended done, with nothing merged', () => {
    const done: WorkflowEvent = { ...separate[1]!, stage: 'done' };
    const model = workflowLifecycle({ ...workflow, stage: 'done' }, [separate[0]!, done], 1);
    expect(model.stages[5]!.status).toBe('Skipped');
    expect(model.stages[5]!.attempts.map((a) => [a.label, a.status])).toEqual([['done: no review loop, nothing merged', 'Skipped']]);
    expect(model.edges.some((e) => e.to === 5)).toBe(false);
  });
  it('treats work on a pull request after it was closed as current, with no arrow out of delivery', () => {
    const closed: WorkflowEvent = { ...legacyMerged, id: 'pr-closed:12@7', stage: 'closed', message: 'Pull request #12 was closed.' };
    // Reopened on GitHub: the next review event starts a job on the same pull request, in the same run.
    const again: WorkflowEvent = { id: 'job_again:started', jobId: 'job_again', kind: 'job_started', generation: 1, seq: 9, at: '2026-11-28T10:00:00Z', eventName: 'pull_request', prNumber: 12, stage: 'reviewing-loop' };
    const active: WorkflowView = { ...workflow, status: 'active', stage: 'reviewing-loop' };
    const model = workflowLifecycle(active, [...separate, closed, again], 1);
    expect(model.stages[5]!.status).toBe('Not observed');
    expect(model.stages[5]!.attempts.map((a) => a.status)).toEqual(['Waiting', 'Closed', 'Not observed']);
    expect(model.stages[5]!.attempts.at(-1)!.label).toBe('Later job on pull request #12 after closed without merge');
    expect(model.stages[3]!.status).toBe('Running');
    expect(model.edges.some((e) => e.from === 5)).toBe(false);
    // Its finish reaching ready-to-merge again draws delivery once more, from where the work stood.
    const back: WorkflowEvent = { id: 'job_again:finished', jobId: 'job_again', kind: 'job_finished', generation: 1, seq: 10, at: '2026-11-28T10:10:00Z', eventName: 'pull_request', outcome: 'succeeded', prNumber: 12,
      steps: [{ kind: 'review', outcome: 'succeeded' }], loop: { rounds: 1, reviews: 3, verdict: 'ready-to-merge' }, stage: 'ready-to-merge' };
    const after = workflowLifecycle({ ...active, status: 'waiting', stage: 'ready-to-merge' }, [...separate, closed, again, back], 1);
    expect(after.stages[5]!.status).toBe('Waiting');
    expect(after.edges).toContainEqual({ from: 3, to: 5, count: 2 });
    expect(after.edges.some((e) => e.from === 5)).toBe(false);
  });
  it('trusts the finished workflow record when the merge event is not retained', () => {
    expect(workflowLifecycle(workflow, separate, 1).stages[5]!.status).toBe('Completed');
  });
  it('gives a past run its terminal outcome, not the ready-to-merge wait before it', () => {
    const current: WorkflowView = { ...workflow, generation: 2, status: 'active', stage: 'implementing' };
    const past = workflowLifecycle(current, [...separate, legacyMerged, nextRun], 1);
    expect(past.outcome).toBe('merged');
    expect(past.stages[5]!.status).toBe('Completed');
    expect(workflowLifecycle(current, [...separate, nextRun], 1).outcome).toBe('ready-to-merge');
  });
});

describe('workflow lifecycle forward path', () => {
  const complete = [{ from: 0, to: 1, count: 1 }, { from: 1, to: 2, count: 1 }, { from: 2, to: 3, count: 1 }, { from: 3, to: 4, count: 1 }, { from: 4, to: 3, count: 1 }, { from: 3, to: 5, count: 1 }];
  it('draws every forward edge of separate jobs linked by their run and pull request', () => {
    // trigger → implementation → verification → review → revision → review → delivery
    expect(workflowLifecycle(workflow, [...separate, merged], 1).edges).toEqual(complete);
  });
  it('draws the same path from one job\'s ordered steps', () => {
    const one: WorkflowEvent = { ...finish, steps: [
      { kind: 'implement', outcome: 'succeeded', verificationPassed: true, publication: 'published' },
      { kind: 'review', outcome: 'succeeded' }, { kind: 'revision', outcome: 'succeeded' }, { kind: 'review', outcome: 'succeeded' },
    ] };
    expect(workflowLifecycle(workflow, [start, one], 1).edges).toEqual(complete);
  });
  it('draws a manual delivery from where the pull request\'s work last stood', () => {
    const stopped: WorkflowEvent = { ...separate[5]!, steps: [{ kind: 'revision', outcome: 'succeeded' }], loop: { rounds: 3, reviews: 3, maxRevisions: 3 }, stage: 'needs-human' };
    const model = workflowLifecycle(workflow, [...separate.slice(0, 5), stopped, merged], 1);
    expect(model.edges).toContainEqual({ from: 4, to: 5, count: 1 });
    expect(model.stages[5]!.attempts.map((a) => a.label)).toEqual(['merged']);
  });
  it('draws a direct delivery and skips the unused revision stage', () => {
    const direct: WorkflowEvent = { ...separate[1]!, steps: [{ kind: 'implement', outcome: 'succeeded', verificationPassed: true, publication: 'published' }, { kind: 'review', outcome: 'succeeded' }], loop: { rounds: 0, reviews: 1, verdict: 'ready-to-merge' }, stage: 'ready-to-merge' };
    const model = workflowLifecycle(workflow, [separate[0]!, direct, merged], 1);
    expect(model.edges).toEqual([{ from: 0, to: 1, count: 1 }, { from: 1, to: 2, count: 1 }, { from: 2, to: 3, count: 1 }, { from: 3, to: 5, count: 1 }]);
    expect(model.stages[4]!.status).toBe('Skipped');
    // Only the job's own verification summary: placed after the change it verified, not after the review.
    const summary: WorkflowEvent = { ...direct, steps: [{ kind: 'implement', outcome: 'succeeded' }, { kind: 'review', outcome: 'succeeded' }] };
    expect(workflowLifecycle(workflow, [separate[0]!, summary], 1).edges).toEqual([{ from: 0, to: 1, count: 1 }, { from: 1, to: 2, count: 1 }, { from: 2, to: 3, count: 1 }, { from: 3, to: 5, count: 1 }]);
  });
  it('shows a CI repair started after a direct delivery as running or failed, not skipped', () => {
    const direct: WorkflowEvent = { ...separate[1]!, steps: [{ kind: 'implement', outcome: 'succeeded', verificationPassed: true, publication: 'published' }, { kind: 'review', outcome: 'succeeded' }], loop: { rounds: 0, reviews: 1, verdict: 'ready-to-merge' }, stage: 'ready-to-merge' };
    const repair: WorkflowEvent = { id: 'job_ci:started', jobId: 'job_ci', kind: 'job_started', generation: 1, seq: 7, at: '2026-11-27T13:00:00Z', eventName: 'check_suite', prNumber: 12, stage: 'fixing-ci' };
    const running = workflowLifecycle({ ...workflow, status: 'active', stage: 'fixing-ci' }, [separate[0]!, direct, repair], 1);
    expect(running.revisions).toBe(0);
    expect(running.stages[4]!.status).toBe('Running');
    expect(running.stages[5]!.status).toBe('Not observed');
    for (const outcome of ['failed', 'microvm_gone']) {
      const ended: WorkflowEvent = { id: 'job_ci:finished', jobId: 'job_ci', kind: 'job_finished', generation: 1, seq: 8, at: '2026-11-27T13:10:00Z', eventName: 'check_suite', prNumber: 12, outcome, stage: 'failed' };
      const failed = workflowLifecycle({ ...workflow, status: 'blocked', stage: 'failed', reason: 'job_failed' }, [separate[0]!, direct, repair, ended], 1);
      expect(failed.stages[4]!.status).toBe('Failed');
      expect(failed.stages[4]!.attempts.map((a) => [a.label, a.status])).toEqual([[`Job: ${outcome}`, 'Failed']]);
    }
  });
  it('never links jobs without a recorded pull request, a job that started before the other finished, or another run\'s', () => {
    const { prNumber: _a, ...noPrStart } = separate[2]!;
    const { prNumber: _b, ...noPrFinish } = separate[3]!;
    expect(workflowLifecycle(pending, [...separate.slice(0, 2), noPrStart, noPrFinish], 1).edges).not.toContainEqual(expect.objectContaining({ from: 2, to: 3 }));
    // Started before the issue job's finish was saved: nothing was handed to it.
    const early = workflowLifecycle(pending, [separate[0]!, { ...separate[2]!, seq: 1.5 }, separate[1]!, separate[3]!], 1);
    expect(early.edges).not.toContainEqual(expect.objectContaining({ from: 2, to: 3 }));
    expect(workflowLifecycle(pending, [...separate.slice(0, 2), { ...separate[2]!, generation: 2 }, { ...separate[3]!, generation: 2 }], 1).edges)
      .toEqual([{ from: 0, to: 1, count: 1 }, { from: 1, to: 2, count: 1 }]);
  });
});

describe('workflow lifecycle controls and blocks without a stage', () => {
  const review = separate.slice(0, 4);
  it('attaches a stop and resume to the job\'s stage and restores it, never touching triage', () => {
    const stop: WorkflowEvent = { id: 'control:stop:job_rev1:1', kind: 'control', generation: 1, seq: 10, at: '2026-11-27T12:12:00Z', jobId: 'job_rev1', control: { action: 'stop_requested', by: 'owner' }, message: 'Stop requested.' };
    const resume: WorkflowEvent = { id: 'control:resume:job_rev1:1', kind: 'control', generation: 1, seq: 11, at: '2026-11-27T12:20:00Z', jobId: 'job_rev1', control: { action: 'resumed', by: 'owner' }, waited: { for: 'pause', since: '2026-11-27T12:12:00Z', seconds: 480 }, message: 'Automation resumed.' };
    const paused = workflowLifecycle(pending, [...review, stop], 1);
    expect(paused.stages[3]!.status).toBe('Paused');
    expect(paused.stages[0]!.status).toBe('Completed');
    const resumed = workflowLifecycle(pending, [...review, stop, resume], 1);
    expect(resumed.stages[3]!.status).toBe('Completed');
    expect(resumed.stages[0]!.status).toBe('Completed');
    expect(resumed.stages[0]!.attempts.every((a) => a.event.kind === 'job_started')).toBe(true);
    expect(resumed.stages[3]!.attempts.at(-1)).toMatchObject({ label: 'resumed: owner', waitSeconds: 480 });
  });
  it('pauses an implementation job\'s stage, not triage', () => {
    const stop: WorkflowEvent = { id: 'control:stop:job_issue:1', kind: 'control', generation: 1, seq: 1.5, at: '2026-11-27T12:05:00Z', jobId: 'job_issue', control: { action: 'stop_requested', by: 'owner' } };
    const model = workflowLifecycle({ ...workflow, status: 'finished', stage: 'done' }, [separate[0]!, stop], 1);
    expect(model.stages[1]!.status).toBe('Paused');
    expect(model.stages[0]!.status).toBe('Completed');
  });
  it('shows a command\'s pause (a synthetic job id) and a legacy block as workflow-level events', () => {
    const block: WorkflowEvent = { id: 'job-gone:job_fix@9', kind: 'blocked', generation: 1, seq: 11, at: '2026-11-27T14:00:00Z', reason: 'job_lost', message: 'The last job is gone without a recorded end.' };
    const model = workflowLifecycle({ ...workflow, status: 'finished', stage: 'done' }, [...review, separate[4]!, commandPause, block], 1);
    expect(model.workflowLevel.map((a) => [a.id, a.status])).toEqual([[commandPause.id, 'Paused'], [block.id, 'Failed']]);
    expect(model.stages[0]!.status).toBe('Completed');
    expect(model.stages[0]!.attempts.some((a) => a.event.kind === 'control' || a.event.kind === 'blocked')).toBe(false);
  });
  it('places a block in the stage the reconciler recorded, and a noticed pause as paused', () => {
    const stalled: WorkflowEvent = { id: 'stalled:x@5', kind: 'blocked', generation: 1, seq: 10, at: '2026-11-27T20:00:00Z', stage: 'changes-requested', reason: 'stalled', message: 'Nothing happened.' };
    const noticed: WorkflowEvent = { id: 'control-pause:job_rev1:1@4', kind: 'blocked', generation: 1, seq: 10, at: '2026-11-27T12:12:00Z', stage: 'reviewing-loop', reason: 'workflow_paused', message: 'Automation was paused.' };
    const ended: WorkflowView = { ...workflow, status: 'finished', stage: 'done' };
    expect(workflowLifecycle(ended, [...review, stalled], 1).stages[3]!.status).toBe('Failed');
    expect(workflowLifecycle(ended, [...review, stalled], 1).workflowLevel).toEqual([]);
    expect(workflowLifecycle(ended, [...review, noticed], 1).stages[3]!.status).toBe('Paused');
  });
});

describe('workflow lifecycle illustration', () => {
  it('renders the fixed ring, accessible equivalent, causal loops and selectable model details', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WorkflowLifecycle workflow={workflow} events={[start, finish]} base="/installations/55" /></MemoryRouter>);
    expect(screen.getByTestId('lifecycle-outcome')).toHaveTextContent('finished: merged');
    expect(within(screen.getByRole('list', { name: 'Lifecycle stages' })).getAllByRole('button')).toHaveLength(6);
    expect(screen.getByLabelText('Recorded transitions')).toHaveTextContent('Revision / remediation → Verification / publication: 1 (loop back)');
    await user.click(screen.getByRole('button', { name: /5\. Revision/ }));
    expect(screen.getByText(/Model: recorded-model/)).toHaveTextContent('Tier: complex');
    expect(screen.getByRole('link', { name: 'Job details' })).toHaveAttribute('href', '/installations/55/jobs/j');
    expect(screen.getByText(/Reported at .*1 min/)).toBeInTheDocument();
  });
  it('keeps positions for a direct path and switches runs without mixing attempts', async () => {
    const user = userEvent.setup();
    const direct = { ...finish, id: 'new:finish', jobId: 'new', generation: 2, steps: [{ kind: 'review', outcome: 'succeeded' }], loop: { rounds: 0, reviews: 1 } };
    render(<MemoryRouter><WorkflowLifecycle workflow={{ ...workflow, generation: 2 }} events={[start, finish, direct]} base="/installations/55" /></MemoryRouter>);
    expect(screen.getByRole('button', { name: /5\. Revision/ })).toHaveTextContent('Skipped');
    expect(screen.getByLabelText('Recorded transitions')).toHaveTextContent('Review → Delivery: 1');
    await user.selectOptions(screen.getByLabelText('Execution run'), '1');
    expect(screen.getByRole('button', { name: /5\. Revision/ })).toHaveTextContent('Completed');
    expect(screen.getByTestId('lifecycle-outcome')).toHaveTextContent('merged');
  });
  it('switches to a past run that a person merged and shows its forward path', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WorkflowLifecycle workflow={{ ...workflow, generation: 2, status: 'active', stage: 'implementing' }} events={[...separate, legacyMerged, nextRun, { ...commandPause, generation: 2, seq: 11 }]} base="/installations/55" /></MemoryRouter>);
    expect(within(screen.getByRole('list', { name: 'Workflow-level events' })).getByText(/paused: pat/)).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Execution run'), '1');
    expect(screen.getByTestId('lifecycle-outcome')).toHaveTextContent('merged');
    expect(screen.getByRole('button', { name: /6\. Delivery/ })).toHaveTextContent('Completed');
    expect(screen.getByLabelText('Recorded transitions')).toHaveTextContent('Triage / routing → Implementation: 1 · Implementation → Verification / publication: 1 · Verification / publication → Review: 1 · Review → Revision / remediation: 1 · Revision / remediation → Review: 1 (loop back) · Review → Delivery: 1');
    expect(screen.getByTestId('lifecycle-edge-4-3')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Workflow-level events' })).toBeNull();
  });
  it('renders a running retry with failed verification and unknown metadata explicitly', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WorkflowLifecycle workflow={{ ...workflow, status: 'active', stage: 'fixing-ci' }} events={[{ ...start, retry: true }, { ...finish, stage: 'waiting-for-ci', steps: [{ kind: 'revision', outcome: 'failed', verificationPassed: false }] }]} base="/installations/55" /></MemoryRouter>);
    expect(screen.getByRole('button', { name: /5\. Revision/ })).toHaveTextContent('Running');
    await user.click(screen.getByRole('button', { name: /3\. Verification/ }));
    expect(screen.getByText(/Verification: failed/)).toHaveTextContent('Failed');
    expect(screen.getByText(/Agent: unknown/)).toHaveTextContent('Model: unknown');
  });
});
