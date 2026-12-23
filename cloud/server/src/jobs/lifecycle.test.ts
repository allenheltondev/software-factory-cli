import { describe, expect, it } from 'vitest';
import { jobFinishedDetail, type SummaryItem } from './job-finished-event.js';
import { MAX_STEP_ERROR, routingOf, stepsOf } from './lifecycle.js';

describe('a step error', () => {
  it('is one bounded, redacted line, only for a step that did not succeed', () => {
    const key = `sk-proj-${'a1B2'.repeat(10)}`;
    const steps = stepsOf([
      { kind: 'implement', outcome: 'succeeded', error: 'stale' },
      { kind: 'review', agent: 'codex', outcome: 'deferred', error: `codex turn failed:\n\u001b Quota exceeded for ${key}` },
      { kind: 'review', outcome: 'failed', error: 'x'.repeat(5000) },
      { kind: 'review', outcome: 'failed', error: { not: 'text' } },
    ])!;
    expect(steps[0]).not.toHaveProperty('error');
    expect(steps[1]!.error).toBe('codex turn failed: Quota exceeded for [redacted]');
    expect(steps[2]!.error).toHaveLength(MAX_STEP_ERROR);
    expect(steps[3]).not.toHaveProperty('error');
  });

  it('stays off the Job Finished event, whose steps are otherwise the same', () => {
    const S = (v: string) => ({ S: v });
    const at = '2026-12-23T14:44:00.000Z';
    const row: SummaryItem = { pk: S('TENANT#55'), sk: S(`JOB#${at}#job_a0000001`), jobId: S('job_a0000001'), createdAt: S(at), finishedAt: S(at), repository: S('acme/web'), status: S('finished'),
      detail: { M: { steps: { L: [{ M: { kind: S('review'), agent: S('codex'), outcome: S('failed'), error: S('Quota exceeded') } }] } } } };
    expect(jobFinishedDetail(row, 'updraft')!.steps).toEqual([{ kind: 'review', agent: 'codex', outcome: 'failed' }]);
  });
});

describe('routingOf', () => {
  it('keeps the tier that ran, the tier the router chose and the reason code (#140)', () => {
    expect(routingOf({ source: 'tier', pool: 'deep', tier: 'complex', requestedTier: 'routine', reason: 'confident', risk: 'low', confidence: 0.75, hops: 1 })).toEqual({
      source: 'tier',
      pool: 'deep',
      tier: 'complex',
      requestedTier: 'routine',
      reason: 'confident',
      risk: 'low',
      confidence: 0.75,
      hops: 1,
    });
  });

  it('drops anything that is not one of the fixed codes', () => {
    expect(routingOf({ source: 'tier', tier: 'opus', requestedTier: 'claude-opus', reason: 'the issue said so' })).toEqual({ source: 'tier' });
    expect(routingOf({ source: 'pool', reason: 'default' })).toEqual({ source: 'pool', reason: 'default' });
    expect(routingOf({ source: 'other' })).toBeUndefined();
  });
});
