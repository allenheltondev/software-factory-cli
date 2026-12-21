import { describe, expect, it, vi } from 'vitest';
import { EVENT_DETAIL_TYPE, EVENT_SOURCE, enrichFinishedJobs, enrichValidatedCases, publishFinishedJobs } from './job-finished-lambda.js';
import { VALIDATED_DETAIL_TYPE } from './benchmarks/validation.js';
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

describe('case validations (#236)', () => {
  const validation = { M: { status: { S: 'valid' }, base: { M: { status: { S: 'failed' } } },
    reference: { M: { status: { S: 'passed' }, passed: { N: '4' }, failed: { N: '0' }, total: { N: '4' } } } } };
  const image = { ...row, jobId: { S: 'job_AAAAAAAAAAAAAAAA' }, sk: { S: `JOB#${time}#job_AAAAAAAAAAAAAAAA` }, benchmarkValidation: { BOOL: true },
    benchmark: { M: { runId: { S: 'validation' }, caseId: { S: 'vAAAAAAAAAAAAAAAA' }, arm: { S: 'reference' } } }, detail: { M: { validation } } };
  const finished = { ...record, dynamodb: { ...record.dynamodb, NewImage: image } };

  it('are never Job Finished events, and are their own', async () => {
    expect(await enrichFinishedJobs([finished], 'test', async () => true)).toEqual([]);
    expect(jobFinishedDetail(image, 'test')).toBeUndefined();
    expect(await enrichValidatedCases([finished, record], 'test', async () => true)).toEqual([{
      schemaVersion: 1, stack: 'test', tenantId: '42', validationId: 'val_AAAAAAAAAAAAAAAA', jobId: 'job_AAAAAAAAAAAAAAAA',
      repository: 'example/repo', issue: 17, createdAt: time, finishedAt: time, outcome: 'succeeded',
      result: { status: 'valid', base: { status: 'failed' }, reference: { status: 'passed', passed: 4, failed: 0, total: 4 } },
    }]);
  });

  it('carry no result when the job reported none, and follow the opt-in and the first finish only', async () => {
    const bare = { ...finished, dynamodb: { ...finished.dynamodb, NewImage: { ...image, outcome: { S: 'runner_error' }, detail: { M: {} } } } };
    const [event] = await enrichValidatedCases([bare], 'test', async () => true);
    expect(event).toMatchObject({ outcome: 'runner_error' });
    expect(event).not.toHaveProperty('result');
    expect(await enrichValidatedCases([finished], 'test', async () => false)).toEqual([]);
    expect(await enrichValidatedCases([{ ...finished, dynamodb: { NewImage: image, OldImage: image } }], 'test', async () => true)).toEqual([]);
  });

  it('are published under their own detail type', async () => {
    const put = vi.fn(async () => ({ FailedEntryCount: 0 }));
    expect(await publishFinishedJobs([{ validationId: 'val_x' }], put, VALIDATED_DETAIL_TYPE)).toBe(1);
    expect(put).toHaveBeenCalledWith([{ Source: EVENT_SOURCE, DetailType: 'Benchmark Case Validated', Detail: '{"validationId":"val_x"}' }]);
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

  it('carries a benchmark job\'s hidden tests as quality.hiddenTests, and no quality without them (#224)', async () => {
    const hiddenTests = { M: { status: { S: 'passed' }, expectedTotal: { N: '10' }, passed: { N: '10' }, failed: { N: '0' }, total: { N: '10' }, durationMs: { N: '41000' }, output: { S: 'never sent' } } };
    const image = { ...row, detail: { M: { ...row.detail.M, hiddenTests } } };
    const [event] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: image } }], 'test', async () => true);
    expect(event?.quality).toEqual({ hiddenTests: { status: 'passed', expectedTotal: 10, passed: 10, failed: 0, total: 10, durationMs: 41000 } });
    expect(JSON.stringify(event)).not.toContain('never sent');
    const [plain] = await enrichFinishedJobs([record], 'test', async () => true);
    expect(JSON.parse(JSON.stringify(plain))).not.toHaveProperty('quality');
  });

  it('includes the benchmark arm from the stored summary even when no runner detail exists', async () => {
    const { detail: _detail, ...summary } = row;
    const benchmark = { M: { runId: { S: 'pilot' }, caseId: { S: 'issue-17' }, arm: { S: 'fast' } } };
    const image = { ...summary, outcome: { S: 'launch_failed' }, benchmark };
    expect(jobFinishedDetail(image, 'test')).toMatchObject({ benchmarkBase: { status: 'legacy_unpinned' } });
    const pinned = { ...image, benchmarkBaseSha: { S: 'a'.repeat(40) }, detail: { M: { quality: { M: {
      startingSha: { S: 'b'.repeat(40) }, caseFingerprint: { S: 'c'.repeat(64) },
    } } } } };
    expect(jobFinishedDetail(pinned, 'test')).toMatchObject({ benchmarkBase: { status: 'incomparable' } });
    expect(jobFinishedDetail(pinned, 'test')).not.toHaveProperty('quality.caseFingerprint');
    pinned.benchmarkBaseSha.S = 'b'.repeat(40);
    expect(jobFinishedDetail(pinned, 'test')).toMatchObject({
      benchmarkBase: { status: 'verified' }, quality: { startingSha: 'b'.repeat(40), caseFingerprint: 'c'.repeat(64) },
    });
    await expect(enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: image } }], 'test', async () => true))
      .resolves.toMatchObject([{ outcome: 'launch_failed', benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' } }]);
  });

  it('reports a judged benchmark arm: the judge\'s review step and the counts of its review (#228)', async () => {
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
      routing: { M: { source: S('fixed'), pool: S('benchmark') } },
    } };
    const benchmark = { M: { runId: S('pilot'), caseId: S('issue-17'), arm: S('fast'), trial: N(2) } };
    const [event] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, detail, benchmark } } }], 'test', async () => true);
    expect(event).toMatchObject({
      kind: 'implement',
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast', trial: 2 },
      loop: { rounds: 0, reviews: 1, verdict: 'changes-requested', merged: false },
      routing: { source: 'fixed', pool: 'benchmark' },
    });
    expect(event?.steps).toEqual([
      { kind: 'implement', agent: 'fast', adapter: 'claude', model: 'fast-1', modelSource: 'configured', outcome: 'succeeded' },
      { kind: 'review', agent: 'deep', adapter: 'codex', model: 'deep-2', modelSource: 'configured', effort: 'high', outcome: 'succeeded', usage: { inputTokens: 9 } },
    ]);
    expect(event?.quality).toEqual({ acceptance, findings: { blocker: 2, suggestion: 1 } });
  });

  it('carries a benchmark trial when the job has one, and none otherwise (#227)', async () => {
    const identity = { runId: { S: 'pilot' }, caseId: { S: 'issue-17' }, arm: { S: 'fast' } };
    const send = (benchmark: object) => enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, benchmark } } }], 'test', async () => true);
    const [third] = await send({ M: { ...identity, trial: { N: '3' } } });
    expect(third?.benchmark).toEqual({ runId: 'pilot', caseId: 'issue-17', arm: 'fast', trial: 3 });
    const [plain] = await send({ M: identity });
    expect(plain?.benchmark).toEqual({ runId: 'pilot', caseId: 'issue-17', arm: 'fast' });
  });

  it('tags a team run with its benchmarkId, taskId, team and trial, and says what it ran with', async () => {
    const S = (s: string) => ({ S: s });
    const benchmark = { M: { runId: S('pilot'), caseId: S('task-1'), arm: S('alpha'), team: S('alpha'), trial: { N: '2' } } };
    const quality = { M: { startingSha: S('a'.repeat(40)), issueFingerprint: S('0123456789abcdef') } };
    const [event] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, benchmark, detail: { M: { quality } } } } }], 'test', async () => true);
    expect(event).toMatchObject({
      tags: { benchmarkId: 'pilot', taskId: 'task-1', team: 'alpha', trial: 2 },
      ran: { baseSha: 'a'.repeat(40), issueFingerprint: '0123456789abcdef' },
      quality: { startingSha: 'a'.repeat(40), issueFingerprint: '0123456789abcdef' },
    });
    // A job of the per-agent dispatch is tagged with its arm; a job that is no benchmark's has no tags.
    const [arm] = await enrichFinishedJobs([{ ...record, dynamodb: { ...record.dynamodb, NewImage: { ...row, benchmark: { M: { runId: S('pilot'), caseId: S('task-1'), arm: S('fast') } } } } }], 'test', async () => true);
    expect(arm).toMatchObject({ tags: { benchmarkId: 'pilot', taskId: 'task-1', arm: 'fast' }, ran: {} });
    expect(jobFinishedDetail(row, 'test')).not.toHaveProperty('tags');
  });
});

describe('quality signals', () => {
  it('keeps only a digest and bounded rubric scores', () => {
    const rubric = { implementation: 4, tests: 2, security: 3, conventions: 0 };
    const caseFingerprint = 'b'.repeat(64);
    expect(qualityOf({ caseFingerprint, rubric: { ...rubric, evidence: 'private' } })).toEqual({ caseFingerprint, rubric });
    expect(qualityOf({ caseFingerprint: 'bad', rubric: { ...rubric, security: 5 } })).toBeUndefined();
  });
  const n = (v: number) => ({ N: String(v) });
  const counts = (o: Record<string, number>): Attribute => ({ M: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, n(v)])) });
  const acceptance = { total: 5, met: 4, unmet: 0, unverified: 1, needsClarification: 0, optionalTotal: 2, optionalMet: 1 };
  const findings = { blocker: 0, suggestion: 2 };
  const tests = { passed: 120, failed: 0, skipped: 3, total: 123 };
  const checks = { errors: 0, warnings: 4 };
  const withQuality = (quality: Record<string, Attribute>): SummaryItem => ({ ...row, detail: { M: { ...row.detail.M, quality: { M: quality } } } });

  it('publishes an old job with no quality data exactly as before', () => {
    expect(JSON.stringify(jobFinishedDetail(row, 'test'))).toBe(
      '{"schemaVersion":1,"stack":"test","tenantId":"42","jobId":"job_example","kind":"implement","repository":"example/repo","issue":17,'
      + `"createdAt":"${time}","finishedAt":"${time}","status":"finished","outcome":"succeeded",`
      + '"steps":[{"kind":"implement","model":"model-1","modelSource":"response","usage":{"inputTokens":123}}],"retriedAs":null,"benchmark":null}',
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

  describe('the runner\'s finish through the broker to the event: #226\'s parts and #225\'s hidden tests together', () => {
    /** A finish detail as DynamoDB holds it on the summary (and the stream image carries it). */
    const toAttribute = (v: unknown): Attribute => typeof v === 'string' ? { S: v } : typeof v === 'number' ? { N: String(v) } : typeof v === 'boolean' ? { BOOL: v }
      : Array.isArray(v) ? { L: v.map(toAttribute) } : { M: Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, toAttribute(x)])) };
    const hiddenTests = { status: 'failed', passed: 8, failed: 2, total: 10, durationMs: 41000 };
    const published = (reported: Record<string, unknown>) => {
      const kept = brokerFinishDetail({ repository: 'example/repo' }, { updraftOutcome: 'succeeded', ...reported });
      return jobFinishedDetail({ ...row, detail: toAttribute(kept) }, 'test');
    };

    it('carries all five parts', () => {
      expect(published({ quality: { acceptance, findings, tests, checks }, hiddenTests: { ...hiddenTests, output: 'never kept' } })?.quality)
        .toEqual({ acceptance, findings, tests, checks, hiddenTests });
    });

    it('carries the hidden tests alone', () => {
      expect(published({ hiddenTests })?.quality).toEqual({ hiddenTests });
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

    it("carries the issue's assessed difficulty tier on a benchmark job's fixed routing", () => {
      const routing = { source: 'fixed', pool: 'benchmark', assessedTier: 'complex', assessedBy: 'heuristic', risk: 'medium' };
      expect(published({ routing })?.routing).toEqual(routing);
      expect(published({ routing: { ...routing, assessedTier: 'impossible', assessedBy: 'guess' } })?.routing).toEqual({ source: 'fixed', pool: 'benchmark', risk: 'medium' });
    });

    it('carries #226\'s parts alone, with no hiddenTests key', () => {
      const quality = published({ quality: { acceptance, findings, tests, checks } })?.quality;
      expect(quality).toEqual({ acceptance, findings, tests, checks });
      expect(quality).not.toHaveProperty('hiddenTests');
    });
  });

  it('takes a part recorded elsewhere on the job (a benchmark\'s hiddenTests) only when it is defined', () => {
    const hiddenTests = { status: 'passed', passed: 3, total: 3 };
    expect(qualityOf(undefined, { hiddenTests })).toEqual({ hiddenTests });
    expect(qualityOf({ tests }, { hiddenTests })).toEqual({ tests, hiddenTests });
    expect(qualityOf({ tests }, { hiddenTests: undefined })).toEqual({ tests });
    expect(qualityOf(undefined, { hiddenTests: undefined })).toBeUndefined();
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
    expect(jobFinishedDetail(withPr({}), 'test')?.pr).toEqual({ url: prUrl, number: 9 });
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
