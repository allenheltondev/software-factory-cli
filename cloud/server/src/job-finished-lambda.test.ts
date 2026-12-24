import { describe, expect, it, vi } from 'vitest';
import { EVENT_DETAIL_TYPE, EVENT_SOURCE, enrichFinishedJobs, publishFinishedJobs } from './job-finished-lambda.js';
import { jobFinishedDetail, type Attribute, type SummaryItem } from './jobs/job-finished-event.js';
import { qualityOf, stepsOf } from './jobs/lifecycle.js';
import { finishDetail as brokerFinishDetail } from './broker/broker.js';

const time = '2026-11-24T00:00:00Z';
const row = {
  pk: { S: 'TENANT#42' }, sk: { S: `JOB#${time}#job_example` }, jobId: { S: 'job_example' },
  repository: { S: 'example/repo' }, createdAt: { S: time }, finishedAt: { S: time },
  status: { S: 'finished' }, outcome: { S: 'succeeded' }, issue: { N: '17' },
  detail: { M: { logs: { L: [{ S: 'secret-log-path' }] }, steps: { L: [
    { M: { kind: { S: 'implement' }, model: { S: 'model-1' }, modelSource: { S: 'response' }, usage: { M: { inputTokens: { N: '123' } } } } },
  ] } } },
};
const record = { eventName: 'MODIFY', dynamodb: { NewImage: row, OldImage: { status: { S: 'launched' } } } };

describe('old case validation summaries', () => {
  it('are never Job Finished events', async () => {
    const image = { ...row, benchmarkValidation: { BOOL: true } };
    expect(await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: image } }], 'test', async () => true)).toEqual([]);
    expect(jobFinishedDetail(image, 'test')).toBeUndefined();
  });
});

describe('finished job enrichment', () => {
  it.each(['succeeded', 'superseded', 'launch_failed', 'microvm_gone', 'admin_released'])('emits a stored finish with outcome %s independently of who wrote it', async (outcome) => {
    const image = { ...row, outcome: { S: outcome } };
    await expect(enrichFinishedJobs([
      { ...record, dynamodb: { ...record.dynamodb, NewImage: image } },
      { ...record, dynamodb: { NewImage: { ...image, retriedAs: { S: 'job_retry' } }, OldImage: image } },
    ], 'test', async () => true)).resolves.toMatchObject([{ jobId: 'job_example', outcome }]);
  });

  it('emits an opted-in summary transition and excludes private fields', async () => {
    const optedIn = vi.fn(async () => true);
    const events = await enrichFinishedJobs([record], 'test', optedIn);
    expect(optedIn).toHaveBeenCalledWith('42');
    expect(events).toMatchObject([{ schemaVersion: 1, stack: 'test', tenantId: '42', jobId: 'job_example', issue: 17,
      steps: [{ model: 'model-1', modelSource: 'response', usage: { inputTokens: 123 } }],
    }]);
    expect(JSON.stringify(events)).not.toContain('secret-log-path');
  });

  it('suppresses opted-out tenants, later job updates and non-summary records', async () => {
    await expect(enrichFinishedJobs([record], 'test', async () => false)).resolves.toEqual([]);
    const optedIn = vi.fn(async () => true);
    await expect(enrichFinishedJobs([
      { ...record, dynamodb: { ...record.dynamodb, OldImage: row } },
      { ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, sk: { S: 'META' } } } },
    ], 'test', optedIn)).resolves.toEqual([]);
    expect(optedIn).not.toHaveBeenCalled();
  });

  it('includes a team run\'s tags from the stored summary even when no runner detail exists', async () => {
    const { detail: _detail, ...summary } = row;
    const teamRun = { M: { runKey: { S: 'pilot:issue-17:1' }, team: { S: 'fast' }, tags: { M: { benchmarkId: { S: 'pilot' } } } } };
    const image = { ...summary, outcome: { S: 'launch_failed' }, teamRun };
    await expect(enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: image } }], 'test', async () => true))
      .resolves.toMatchObject([{ outcome: 'launch_failed', tags: { benchmarkId: 'pilot', team: 'fast' }, ran: {} }]);
  });

  it('reports a team run\'s review: the reviewer\'s step and the counts of its review (#228)', async () => {
    const S = (v: string) => ({ S: v });
    const N = (v: number) => ({ N: String(v) });
    const counts = (o: Record<string, number>) => ({ M: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, N(v)])) });
    const acceptance = { total: 4, met: 3, unmet: 1, unverified: 0, needsClarification: 0, optionalTotal: 0, optionalMet: 0 };
    const detail: Attribute = { M: {
      steps: { L: [
        { M: { kind: S('implement'), agent: S('fast'), adapter: S('claude'), model: S('fast-1'), modelSource: S('configured'), outcome: S('succeeded') } },
        { M: { kind: S('review'), agent: S('deep'), adapter: S('codex'), model: S('deep-2'), modelSource: S('configured'), effort: S('high'), outcome: S('succeeded'), usage: { M: { inputTokens: N(9) } } } },
      ] },
      loop: { M: { rounds: N(0), reviews: N(1), verdict: S('changes-requested'), merged: { BOOL: false } } },
      quality: { M: { acceptance: counts(acceptance), findings: counts({ blocker: 2, suggestion: 1 }) } },
      routing: { M: { source: S('fixed'), pool: S('fast-team') } },
    } };
    const teamRun = { M: { runKey: S('pilot:issue-17:2'), team: S('fast-team'), tags: { M: { trial: N(2) } } } };
    const [event] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, detail, teamRun } } }], 'test', async () => true);
    expect(event).toMatchObject({
      kind: 'implement',
      tags: { trial: 2, team: 'fast-team' },
      loop: { rounds: 0, reviews: 1, verdict: 'changes-requested', merged: false },
      routing: { source: 'fixed', pool: 'fast-team' },
    });
    expect(event?.steps).toEqual([
      { kind: 'implement', agent: 'fast', adapter: 'claude', model: 'fast-1', modelSource: 'configured', outcome: 'succeeded' },
      { kind: 'review', agent: 'deep', adapter: 'codex', model: 'deep-2', modelSource: 'configured', effort: 'high', outcome: 'succeeded', usage: { inputTokens: 9 } },
    ]);
    expect(event?.quality).toEqual({ acceptance, findings: { blocker: 2, suggestion: 1 } });
  });

  it('tags a team run with its caller\'s tags and its team, and says what it ran with', async () => {
    const S = (s: string) => ({ S: s });
    const teamRun = { M: { runKey: S('pilot:task-1:2'), team: S('alpha'), tags: { M: { benchmarkId: S('pilot'), taskId: S('task-1'), trial: { N: '2' }, cohort: S('nightly') } } } };
    const quality = { M: { startingSha: S('a'.repeat(40)), issueFingerprint: S('0123456789abcdef') } };
    const [event] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, teamRun, detail: { M: { quality } } } } }], 'test', async () => true);
    expect(event).toMatchObject({
      ran: { baseSha: 'a'.repeat(40), issueFingerprint: '0123456789abcdef' },
      quality: { startingSha: 'a'.repeat(40), issueFingerprint: '0123456789abcdef' },
    });
    expect(event?.tags).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', trial: 2, cohort: 'nightly', team: 'alpha' });
    // A team run without tags still names its team; a job that is no team run's has no tags.
    const [bare] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, teamRun: { M: { runKey: S('r1'), team: S('alpha') } } } } }], 'test', async () => true);
    expect(bare?.tags).toEqual({ team: 'alpha' });
    expect(jobFinishedDetail(row, 'test')).not.toHaveProperty('tags');
    expect(jobFinishedDetail(row, 'test')).not.toHaveProperty('benchmark');
  });

  it('still classifies a job kept from before team runs as the benchmark job it was', () => {
    const S = (s: string) => ({ S: s });
    // A summary written by the benchmark routes: finishing now, or replayed by an admin, it is
    // reported with the tags it had, so the reader never files it as a production job.
    const team = { M: { runId: S('pilot'), caseId: S('task-1'), arm: S('alpha'), team: S('alpha'), trial: { N: '2' } } };
    const event = jobFinishedDetail({ ...row, benchmark: team, benchmarkBaseSha: S('a'.repeat(40)) }, 'test');
    expect(event?.tags).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', team: 'alpha', trial: 2 });
    expect(event?.benchmark).toEqual({ runId: 'pilot', caseId: 'task-1', arm: 'alpha', team: 'alpha', trial: 2 });
    expect(event).toHaveProperty('ran');
    // The per-agent dispatch before teams had an arm and no team.
    const arm = jobFinishedDetail({ ...row, benchmark: { M: { runId: S('pilot'), caseId: S('task-1'), arm: S('fast') } } }, 'test');
    expect(arm?.tags).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', arm: 'fast' });
    // A row with both is a team run's: what it is stored as now wins.
    const both = jobFinishedDetail({ ...row, benchmark: team, teamRun: { M: { runKey: S('r1'), team: S('beta') } } }, 'test');
    expect(both?.tags).toEqual({ team: 'beta' });
    expect(both).not.toHaveProperty('benchmark');
  });
});

describe('quality signals', () => {
  it('keeps only bounded rubric scores', () => {
    const rubric = { implementation: 4, tests: 2, security: 3, conventions: 0 };
    expect(qualityOf({ rubric: { ...rubric, evidence: 'private' } })).toEqual({ rubric });
    expect(qualityOf({ caseFingerprint: 'b'.repeat(64), rubric: { ...rubric, security: 5 } })).toBeUndefined();
  });
  const n = (v: number) => ({ N: String(v) });
  const counts = (o: Record<string, number>): Attribute => ({ M: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, n(v)])) });
  const acceptance = { total: 5, met: 4, unmet: 0, unverified: 1, needsClarification: 0, optionalTotal: 2, optionalMet: 1 };
  const findings = { blocker: 0, suggestion: 2 };
  const tests = { passed: 120, failed: 0, skipped: 3, total: 123 };
  const checks = { errors: 0, warnings: 4 };
  const withQuality = (quality: Record<string, Attribute>): SummaryItem => ({ ...row, detail: { M: { ...row.detail.M, quality: { M: quality } } } });

  it('publishes null timings and no quality data for an old job', () => {
    expect(JSON.stringify(jobFinishedDetail(row, 'test'))).toBe(
      '{"schemaVersion":1,"stack":"test","tenantId":"42","jobId":"job_example","kind":"implement","repository":"example/repo","issue":17,'
      + `"createdAt":"${time}","finishedAt":"${time}","queueWaitSeconds":null,"runSeconds":null,"reviewAttempts":0,"status":"finished","outcome":"succeeded",`
      + '"steps":[{"kind":"implement","model":"model-1","modelSource":"response","usage":{"inputTokens":123}}],"retriedAs":null}',
    );
    expect(jobFinishedDetail(row, 'test')).not.toHaveProperty('quality');
  });

  it('emits every part the job produced, as counts', () => {
    const detail = jobFinishedDetail(withQuality({ acceptance: counts(acceptance), findings: counts(findings), tests: counts(tests), checks: counts(checks) }), 'test');
    expect(detail?.schemaVersion).toBe(1);
    expect(detail?.quality).toEqual({ acceptance, findings, tests, checks });
  });

  it.each([
    ['acceptance', { acceptance: counts(acceptance) }, { acceptance }],
    ['findings', { findings: counts(findings) }, { findings }],
    ['tests', { tests: counts(tests) }, { tests }],
    ['checks', { checks: counts(checks) }, { checks }],
  ])('emits %s alone and leaves out the parts the job did not produce', (_name, stored, expected) => {
    expect(jobFinishedDetail(withQuality(stored), 'test')?.quality).toEqual(expected);
  });

  it('drops a part that is not all counts, and anything that is not a count', () => {
    const detail = jobFinishedDetail(withQuality({
      tests: counts({ passed: 1, failed: -1, skipped: 0, total: 0 }),
      checks: { M: { errors: n(1) } },
      findings: { M: { blocker: n(1), suggestion: n(0), title: { S: 'secret finding text' } } },
      hidden: counts({ passed: 1 }),
    }), 'test');
    expect(detail?.quality).toEqual({ findings: { blocker: 1, suggestion: 0 } });
    expect(JSON.stringify(detail)).not.toContain('secret finding text');
    expect(jobFinishedDetail(withQuality({ tests: counts({ passed: 1.5, failed: 0, skipped: 0, total: 1 }) }), 'test')).not.toHaveProperty('quality');
  });

  describe('the runner\'s finish through the broker to the event: #226\'s parts', () => {
    /** A finish detail as DynamoDB holds it on the summary (and the stream image carries it). */
    const toAttribute = (v: unknown): Attribute => typeof v === 'string' ? { S: v } : typeof v === 'number' ? { N: String(v) } : typeof v === 'boolean' ? { BOOL: v }
      : Array.isArray(v) ? { L: v.map(toAttribute) } : { M: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, toAttribute(x)])) };
    const published = (reported: Record<string, unknown>) => {
      const kept = brokerFinishDetail({ repository: 'example/repo' }, { updraftOutcome: 'succeeded', ...reported });
      return jobFinishedDetail({ ...row, detail: toAttribute(kept) }, 'test');
    };

    it('publishes Nimbus timing and PR metrics and separates attempts from verdicts', async () => {
      const kept = brokerFinishDetail({ repository: 'example/repo' }, {
        prUrl: 'https://github.com/example/repo/pull/9',
        loop: { rounds: 1, reviews: 1 },
        steps: [
          { kind: 'implement', change: { files: 9 } },
          { kind: 'review', outcome: 'succeeded' },
          { kind: 'revision', change: { files: 2, insertions: 12, deletions: 4, commits: 3 } },
          { kind: 'review', outcome: 'failed', failureReason: 'billing', error: 'private' },
        ],
      });
      const image = { ...row, startedAt: { S: '2026-11-24T00:01:00Z' }, finishedAt: { S: '2026-11-24T00:01:42.500Z' }, detail: toAttribute(kept) };
      const jobs = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: image } }], 'test', async () => true);
      expect(jobs).toHaveLength(1);
      await publishFinishedJobs(jobs, async ([entry]) => {
        const event = JSON.parse(entry!.Detail);
        expect(event).toMatchObject({
          queueWaitSeconds: 60, runSeconds: 42.5, reviewAttempts: 2, loop: { reviews: 1, rounds: 1 },
          pr: { filesChanged: 2, additions: 12, deletions: 4, commits: 3 },
        });
        expect(event.steps[3].failureReason).toBe('billing');
        expect(entry!.Detail).not.toContain('private');
        return {};
      });
      expect(jobFinishedDetail(row, 'test')).toMatchObject({ queueWaitSeconds: null, runSeconds: null });
    });

    it('carries all four parts, and nothing the runner sent beside them (an old hiddenTests)', () => {
      expect(published({ quality: { acceptance, findings, tests, checks }, hiddenTests: { status: 'passed', total: 1 } })?.quality)
        .toEqual({ acceptance, findings, tests, checks });
    });

    it('carries cached input tokens, per step and for the job, and none on a job that did not count them', () => {
      const traceId = 'a'.repeat(32);
      const totals = { runs: 1, inputTokens: 4000, outputTokens: 680, cachedInputTokens: 1600, toolCalls: 1, toolErrors: 0, thrashing: false, durationMs: 9 };
      const event = published({
        telemetry: { traceId, spans: 1, exported: 1, failed: 0, totals },
        steps: [{ kind: 'implement', outcome: 'succeeded', usage: { inputTokens: 4000, cachedInputTokens: 1600 } }],
      });
      expect(event?.telemetry).toMatchObject({ inputTokens: 4000, cachedInputTokens: 1600 });
      expect(event?.steps?.[0]?.usage).toEqual({ inputTokens: 4000, cachedInputTokens: 1600 });
      const { cachedInputTokens: _, ...older } = totals;
      expect(published({ telemetry: { traceId, spans: 1, exported: 1, failed: 0, totals: older } })?.telemetry).not.toHaveProperty('cachedInputTokens');
    });

    it("carries the issue's assessed difficulty tier on a team run job's fixed routing", () => {
      const routing = { source: 'fixed', pool: 'alpha', assessedTier: 'complex', assessedBy: 'heuristic', risk: 'medium' };
      expect(published({ routing })?.routing).toEqual(routing);
      expect(published({ routing: { ...routing, assessedTier: 'impossible', assessedBy: 'guess' } })?.routing).toEqual({ source: 'fixed', pool: 'alpha', risk: 'medium' });
    });

  });

});

describe('pr.headSha (#244)', () => {
  const head = '0123456789abcdef0123456789abcdef01234567';
  const prUrl = 'https://github.com/example/repo/pull/9';
  const withPr = (d: Record<string, Attribute>): SummaryItem => ({ ...row, detail: { M: { ...row.detail.M, prUrl: { S: prUrl }, prNumber: { N: '9' }, ...d } } });

  it.each(['implement', 'revision', 'review'])('carries the head a %s job recorded', (kind) => {
    const image = withPr({ prHeadSha: { S: head }, steps: { L: [{ M: { kind: { S: kind } } }] } });
    expect(jobFinishedDetail(image, 'test')).toMatchObject({ kind, pr: { url: prUrl, number: 9, headSha: head } });
  });

  it('omits it when the job recorded no head', () => {
    expect(jobFinishedDetail(withPr({}), 'test')?.pr).toEqual({ url: prUrl, number: 9, filesChanged: null, additions: null, deletions: null, commits: null });
  });

  it('is kept by the broker only as 40 lowercase hex, and only with the pull request', () => {
    const job = { repository: 'example/repo' };
    expect(brokerFinishDetail(job, { prUrl, prHeadSha: head })).toEqual({ prUrl, prNumber: 9, prHeadSha: head });
    for (const bad of [head.toUpperCase(), head.slice(1), 'main', 42]) expect(brokerFinishDetail(job, { prUrl, prHeadSha: bad })).not.toHaveProperty('prHeadSha');
    expect(brokerFinishDetail(job, { updraftOutcome: 'succeeded', prHeadSha: head })).not.toHaveProperty('prHeadSha');
    expect(brokerFinishDetail(job, { prUrl: 'https://github.com/other/repo/pull/9', prHeadSha: head })).toBeUndefined();
  });
});

describe("a review step's own verdict (#244)", () => {
  const head = '0123456789abcdef0123456789abcdef01234567';
  const prUrl = 'https://github.com/example/repo/pull/9';
  const own = (pullRequest: number, headSha: string, verdict: string) => ({ pullRequest, headSha, verdict });

  it('is kept whole on review steps only, each with its own pull request', () => {
    expect(stepsOf([
      { kind: 'implement', review: own(9, head, 'ready-to-merge') },
      { kind: 'review', review: own(9, head, 'changes-requested') },
      { kind: 'review', review: own(12, 'f'.repeat(40), 'ready-to-merge') },
      { kind: 'review' },
    ])).toEqual([
      { kind: 'implement' },
      { kind: 'review', review: own(9, head, 'changes-requested') },
      { kind: 'review', review: own(12, 'f'.repeat(40), 'ready-to-merge') },
      { kind: 'review' },
    ]);
    const rubric = { implementation: 4, tests: 2, security: 3, conventions: 0 };
    expect(stepsOf([{ kind: 'review', review: { ...own(9, head, 'ready-to-merge'), rubric } }])).toEqual([{ kind: 'review', review: { ...own(9, head, 'ready-to-merge'), rubric } }]);
    expect(stepsOf([{ kind: 'review', review: { ...own(9, head, 'ready-to-merge'), rubric: { ...rubric, tests: 5 } } }])).toEqual([{ kind: 'review', review: own(9, head, 'ready-to-merge') }]);
    for (const bad of [own(9, head.toUpperCase(), 'ready-to-merge'), own(9, head, 'approved'), own(0, head, 'ready-to-merge'), own(1.5, head, 'ready-to-merge'), { headSha: head, verdict: 'ready-to-merge' }, 'x']) {
      expect(stepsOf([{ kind: 'review', review: bad }])).toEqual([{ kind: 'review' }]);
    }
  });

  it("is kept by the broker only beside the job's accepted pull request, and published on its step", () => {
    const job = { repository: 'example/repo' };
    const steps = [{ kind: 'review', review: own(9, head, 'ready-to-merge') }];
    expect(brokerFinishDetail(job, { prUrl, steps })?.steps).toEqual(steps);
    expect(brokerFinishDetail(job, { steps })?.steps).toEqual([{ kind: 'review' }]);
    expect(brokerFinishDetail(job, { prUrl: 'https://github.com/other/repo/pull/9', steps })?.steps).toEqual([{ kind: 'review' }]);
    const S = (v: string) => ({ S: v });
    const image: SummaryItem = { ...row, detail: { M: { prUrl: S(prUrl), prNumber: { N: '9' }, steps: { L: [
      { M: { kind: S('implement') } },
      { M: { kind: S('review'), review: { M: { pullRequest: { N: '9' }, headSha: S(head), verdict: S('changes-requested') } } } },
    ] } } } };
    expect(jobFinishedDetail(image, 'test')?.steps).toEqual([{ kind: 'implement' }, { kind: 'review', review: own(9, head, 'changes-requested') }]);
  });
});

it('bounds step metadata while keeping old step shapes', () => {
  expect(stepsOf([{ kind: 'implement' }, {
    kind: 'review', adapter: 'claude', model: 'invalid model', modelSource: 'response',
    effort: 'high', usage: { inputTokens: -1, outputTokens: 0, durationMs: Infinity, costUsd: 100_001, toolCalls: 8 },
  }])).toEqual([
    { kind: 'implement' },
    { kind: 'review', adapter: 'claude', effort: 'high', usage: { outputTokens: 0, toolCalls: 8 } },
  ]);
});

describe('publishing to the default bus', () => {
  const detail = (jobId: string) => ({ schemaVersion: 1, stack: 'test', tenantId: '42', jobId }) as unknown as Parameters<typeof publishFinishedJobs>[0][number];

  it('puts each finished job as one Job Finished event, at most 10 per call', async () => {
    type Entry = { Source: string; DetailType: string; Detail: string };
    const calls: Entry[][] = [];
    const put = vi.fn(async (entries: Entry[]) => { calls.push(entries); return { FailedEntryCount: 0 }; });
    const details = Array.from({ length: 12 }, (_, i) => detail(`job_${i}`));
    await expect(publishFinishedJobs(details, put)).resolves.toBe(12);
    expect(put).toHaveBeenCalledTimes(2);
    const first = calls[0]!;
    expect(first).toHaveLength(10);
    expect(first[0]).toEqual({ Source: EVENT_SOURCE, DetailType: EVENT_DETAIL_TYPE, Detail: JSON.stringify(details[0]) });
    // No EventBusName: the account's default bus.
    expect(first[0]).not.toHaveProperty('EventBusName');
  });

  it('throws on a rejected entry, so the stream trigger retries the batch', async () => {
    await expect(publishFinishedJobs([detail('job_1')], async () => ({ FailedEntryCount: 1 }))).rejects.toThrow(/rejected 1 of 1/);
  });

  it('puts nothing when no record is a first finish', async () => {
    const put = vi.fn(async () => ({}));
    await expect(publishFinishedJobs([], put)).resolves.toBe(0);
    expect(put).not.toHaveBeenCalled();
  });
});
