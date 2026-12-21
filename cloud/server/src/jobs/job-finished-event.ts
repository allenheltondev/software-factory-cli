import { loopOf, qualityOf, routingOf, stepsOf, telemetryOf } from './lifecycle.js';
import { benchmarkIdentityOf, benchmarkTagsOf } from '../benchmarks/config.js';
import { hiddenTestsResultOf } from '../benchmarks/hidden-tests.js';
import { storedValidationOf } from '../benchmarks/validation.js';

/**
 * Job Finished events (v1, cloud/README.md): what a finished tenant job summary is sent as.
 * Pure, and free of AWS clients, so the stream publisher (job-finished-lambda.ts) and the admin
 * replay (admin/job-finished-replay.ts) build the very same detail from the same summary.
 */

export const EVENT_SOURCE = 'updraft.cloud';
export const EVENT_DETAIL_TYPE = 'Job Finished';
/** PutEvents takes at most 10 entries per call. */
export const PUT_BATCH = 10;

/** A summary item in DynamoDB's own format: a stream image, or an item a low-level Query returns. */
export interface Attribute {
  S?: string;
  N?: string;
  BOOL?: boolean;
  M?: Record<string, Attribute>;
  L?: Attribute[];
}
export type SummaryItem = Record<string, Attribute>;

export function value(raw: Attribute | undefined): unknown {
  if (!raw) return undefined;
  if (raw.S !== undefined) return raw.S;
  if (raw.N !== undefined) return Number(raw.N);
  if (raw.BOOL !== undefined) return raw.BOOL;
  if (raw.M) return Object.fromEntries(Object.entries(raw.M).map(([key, field]) => [key, value(field)]));
  if (raw.L) return raw.L.map(value);
}

/**
 * The event detail of one finished `TENANT#<id>` / `JOB#<createdAt>#<jobId>` summary, or
 * undefined for anything else (not finished, not a job summary, or missing what the event needs).
 * Who has opted in is not decided here.
 */
export function jobFinishedDetail(row: SummaryItem, stack: string) {
  // A case validation (#236) is no job of a benchmark arm: it has its own event (caseValidatedDetail).
  if (row.status?.S !== 'finished' || row.benchmarkValidation?.BOOL === true) return undefined;
  const tenant = /^TENANT#([1-9]\d*)$/.exec(row.pk?.S ?? '')?.[1];
  const jobId = row.jobId?.S;
  const createdAt = row.createdAt?.S;
  const finishedAt = row.finishedAt?.S;
  const repository = row.repository?.S;
  if (!tenant || !jobId || !createdAt || !finishedAt || !repository || row.sk?.S !== `JOB#${createdAt}#${jobId}`) return undefined;
  const detail = row.detail?.M ?? {};
  const steps = stepsOf(value(detail.steps));
  const telemetry = telemetryOf(value(detail.telemetry))?.totals;
  // #224's benchmark hidden tests are kept beside the rest (detail.hiddenTests) and reported in `quality`.
  const benchmark = benchmarkIdentityOf(value(row.benchmark));
  const pin = row.benchmarkBaseSha?.S;
  const quality = qualityOf(value(detail.quality), { hiddenTests: hiddenTestsResultOf(value(detail.hiddenTests)) });
  const baseStatus = !pin ? 'legacy_unpinned' : quality?.startingSha === pin ? 'verified' : 'incomparable';
  if (benchmark && baseStatus === 'incomparable' && quality) delete quality.caseFingerprint;
  return {
    schemaVersion: 1,
    stack,
    tenantId: tenant,
    jobId,
    kind: steps?.[0]?.kind ?? (row.issue?.N && !row.pullRequest?.N ? 'implement' : undefined),
    repository,
    issue: value(row.issue),
    pullRequest: value(row.pullRequest),
    createdAt,
    finishedAt,
    durationSeconds: value(row.durationSeconds),
    configVersion: value(row.configVersion),
    status: 'finished',
    outcome: row.outcome?.S,
    updraftOutcome: detail.updraftOutcome?.S,
    verificationPassed: detail.verificationPassed?.BOOL,
    pr: detail.prUrl?.S || detail.prNumber?.N ? { url: detail.prUrl?.S, number: value(detail.prNumber), ...(detail.prHeadSha?.S ? { headSha: detail.prHeadSha.S } : {}) } : undefined,
    loop: loopOf(value(detail.loop)),
    steps,
    routing: routingOf(value(detail.routing)),
    telemetry: telemetry && {
      inputTokens: telemetry.inputTokens, outputTokens: telemetry.outputTokens,
      ...(telemetry.cachedInputTokens !== undefined ? { cachedInputTokens: telemetry.cachedInputTokens } : {}),
      costUsd: telemetry.costUsd,
      toolCalls: telemetry.toolCalls, toolErrors: telemetry.toolErrors, durationMs: telemetry.durationMs,
    },
    retriedAs: row.retriedAs?.S ?? null,
    benchmark: benchmark ?? null,
    ...(benchmark ? { benchmarkBase: { status: baseStatus, ...(pin ? { sha: pin } : {}) } } : {}),
    // A benchmark job's tags (a team run's benchmarkId, taskId, team and trial), and what it ran
    // with: the commit it started from and the issue as its agent was given it. Which agents and
    // models wrote and reviewed the code is in `steps`.
    ...(benchmark ? { tags: benchmarkTagsOf(benchmark), ran: {
      ...(quality?.startingSha ? { baseSha: quality.startingSha } : {}),
      ...(quality?.issueFingerprint ? { issueFingerprint: quality.issueFingerprint } : {}),
    } } : {}),
    // Counts only; a job with none of them (an older one) has no `quality` key at all.
    ...(quality ? { quality } : {}),
  };
}

export type JobFinishedDetail = NonNullable<ReturnType<typeof jobFinishedDetail>>;

/**
 * The `Benchmark Case Validated` event (#236) of a finished validation's summary, or undefined for
 * anything else. `validationId` is the one `POST /api/benchmark/validations` answered; `result`
 * is absent when the job reported none (it never ran, or the runner failed: `outcome` says).
 */
export function caseValidatedDetail(row: SummaryItem, stack: string) {
  if (row.status?.S !== 'finished' || row.benchmarkValidation?.BOOL !== true) return undefined;
  const tenant = /^TENANT#([1-9]\d*)$/.exec(row.pk?.S ?? '')?.[1];
  const jobId = row.jobId?.S;
  const createdAt = row.createdAt?.S;
  const finishedAt = row.finishedAt?.S;
  const repository = row.repository?.S;
  if (!tenant || !jobId?.startsWith('job_') || !createdAt || !finishedAt || !repository || row.sk?.S !== `JOB#${createdAt}#${jobId}`) return undefined;
  const result = storedValidationOf(value(row.detail?.M?.validation));
  return {
    schemaVersion: 1,
    stack,
    tenantId: tenant,
    validationId: `val_${jobId.slice('job_'.length)}`,
    jobId,
    repository,
    issue: value(row.issue),
    createdAt,
    finishedAt,
    outcome: row.outcome?.S,
    ...(result ? { result } : {}),
  };
}

export type CaseValidatedDetail = NonNullable<ReturnType<typeof caseValidatedDetail>>;
