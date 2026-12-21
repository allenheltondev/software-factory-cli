import { createHash } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { configSchema, workflowId } from '../../../../src/config/schema.js';
import type { Launcher, LaunchResult } from '../jobs/launch.js';
import type { Store, JobSummary } from '../store/store.js';
import { BENCHMARK_LABEL, builderPools, pinBenchmarkConfig } from './config.js';
import { hiddenTestsResultOf, hiddenTestsSpecOf, type HiddenTestsResult } from './hidden-tests.js';

/**
 * Validating a benchmark case (#236) before agents are spent on it: its hidden tests, run in the
 * same sandbox and with the same rules as grading (#224), must fail on `base` (the commit an arm
 * starts from) and pass on `reference` (a known-good solution) with exactly `expectedTotal`
 * tests. No agent runs. It is a benchmark job like any other to the launcher, the broker and the
 * runner, marked `benchmarkValidation`: the runner skips `updraft run-event` and runs the hidden
 * tests at both commits instead, and the finish is published as a `Benchmark Case Validated`
 * event, never as a Job Finished one (nothing reading those sees it as an arm's job).
 */

export const VALIDATION_STATUSES = ['valid', 'passes_on_base', 'fails_on_reference', 'count_mismatch', 'error'] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export interface BenchmarkValidationResult {
  status: ValidationStatus;
  base: HiddenTestsResult;
  reference: HiddenTestsResult;
}

/** The two commits a validation runs the hidden tests at, resolved when it is requested. */
export interface ValidationTarget {
  base: string;
  reference: string;
}

/** What the run at `base` and the run at `reference` add up to; the runner and the broker agree on it. */
export function validationStatus(base: HiddenTestsResult, reference: HiddenTestsResult, expectedTotal: number): ValidationStatus {
  // Tests that pass where nothing is implemented grade nothing.
  const baseClean = base.status === 'passed' || (base.status === 'error' && base.failed === 0 && (base.passed ?? 0) > 0);
  if (baseClean) return 'passes_on_base';
  if (base.status !== 'failed') return 'error';
  if (reference.status === 'failed' || (reference.failed ?? 0) > 0) return 'fails_on_reference';
  // The pinned count is checked here, not taken from the runner's word: a pass is every one of
  // exactly `expectedTotal` tests, counted, and none failed.
  const clean = reference.failed === 0 && reference.total !== undefined && reference.passed === reference.total;
  if (!clean) return 'error';
  // A clean pass of a different number of tests: the suite or `expectedTotal` is wrong.
  if (reference.total !== expectedTotal) return 'count_mismatch';
  return reference.status === 'passed' ? 'valid' : 'error';
}

/** The runner's report of a validation, as the broker keeps it: the status is worked out again here. */
export function validationResultOf(raw: unknown, expectedTotal: number | undefined): BenchmarkValidationResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || expectedTotal === undefined) return undefined;
  const r = raw as Record<string, unknown>;
  const base = hiddenTestsResultOf(r.base);
  const reference = hiddenTestsResultOf(r.reference);
  if (!base || !reference) return undefined;
  delete base.expectedTotal;
  delete reference.expectedTotal;
  return { status: validationStatus(base, reference, expectedTotal), base, reference };
}

/** A result as it was stored (a summary's detail, a stream image): read back, never worked out again. */
export function storedValidationOf(raw: unknown): BenchmarkValidationResult | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const base = hiddenTestsResultOf(r.base);
  const reference = hiddenTestsResultOf(r.reference);
  if (typeof r.status !== 'string' || !(VALIDATION_STATUSES as readonly string[]).includes(r.status) || !base || !reference) return undefined;
  return { status: r.status as ValidationStatus, base, reference };
}

const SHA = /^[0-9a-f]{40}$/;
/** A branch, tag or commit as `GET /repos/{owner}/{repo}/commits/{ref}` takes it. */
const REF = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![/.])$/;
export const validRef = (raw: unknown): raw is string => typeof raw === 'string' && REF.test(raw) && !raw.endsWith('.lock');
export const validationTargetOf = (raw: unknown): ValidationTarget | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { base, reference } = raw as Record<string, unknown>;
  return typeof base === 'string' && SHA.test(base) && typeof reference === 'string' && SHA.test(reference) && base !== reference ? { base, reference } : undefined;
};

/**
 * The job of a validation: one per repository issue, case spec and pair of commits, so asking again answers the
 * same job, and changing the tests (a new pinned sha), the base or the reference starts another.
 */
export function validationJobIds(installationId: number, repositoryId: number, issue: number, spec: object, target: ValidationTarget, attempt = 1) {
  // Attempt 1 hashes without it; a retry after an error (#238 review) is attempt 2 and on.
  const identity = ['validation', installationId, repositoryId, issue, spec, target.base, target.reference, ...(attempt > 1 ? [attempt] : [])];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest();
  return { jobId: `job_${hash.subarray(0, 12).toString('base64url')}`, deliveryId: `bench-validate-${hash.toString('hex').slice(0, 40)}`, validationId: `val_${hash.subarray(0, 12).toString('base64url')}` };
}

/** How many times one spec and pair of commits may be run again after an error. */
export const MAX_VALIDATION_ATTEMPTS = 10;

export const JOB_OF_VALIDATION = (validationId: string) => `job_${validationId.slice('val_'.length)}`;
export const VALIDATION_ID = /^val_[A-Za-z0-9_-]{16}$/;

export interface BenchmarkValidationDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getJob' | 'getConfigVersion' | 'getJobSummary'>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  /** GitHub, read with a token scoped to the benchmark repository. */
  github: {
    repositoryIsPrivate(repository: string): Promise<boolean>;
    /** The commit a branch, tag or sha names; null when it names none. */
    commitSha(repository: string, ref: string): Promise<string | null>;
  };
  launch: Launcher;
}

export interface ValidationView {
  status: number;
  validationId: string;
  /** `pending` until the job finishes; then its result, or `error` when the job reported none. */
  state: 'pending' | 'finished';
  repository?: string;
  issue?: number;
  base?: string;
  reference?: string;
  result?: BenchmarkValidationResult | { status: 'error'; reason: string };
}

/** `POST /api/benchmark/validations` and `GET /api/benchmark/validations/{id}` (#236). */
export function createBenchmarkValidation(deps: BenchmarkValidationDeps) {
  const deny = (status: number, disposition: string): LaunchResult & { validationId?: string } => ({ status, disposition });

  async function view(validationId: string): Promise<ValidationView | LaunchResult> {
    if (!VALIDATION_ID.test(validationId)) return deny(404, 'validation_not_found');
    const job = await deps.store.getJob(JOB_OF_VALIDATION(validationId));
    // Bound to the installation and its current benchmark repository: a validation run in a
    // repository it has since moved away from is not this configuration's to report.
    if (!job || job.installationId !== deps.installationId || job.repositoryId !== deps.repositoryId || !job.benchmarkValidation) return deny(404, 'validation_not_found');
    const base = { status: 200, validationId, repository: job.repository, ...(job.issue !== undefined ? { issue: job.issue } : {}), base: job.benchmarkValidation.base, reference: job.benchmarkValidation.reference };
    const summary: JobSummary | null = await deps.store.getJobSummary(deps.installationId, job.jobId);
    if ((summary?.status ?? job.status) !== 'finished') return { ...base, state: 'pending' };
    const result = summary?.detail?.validation;
    return { ...base, state: 'finished', result: result ?? { status: 'error', reason: summary?.outcome ?? job.outcome ?? 'no_result' } };
  }

  async function request(raw: unknown): Promise<(LaunchResult & { validationId?: string }) | ValidationView> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny(400, 'invalid_validation');
    const { repository, issue, workflow, actor, hiddenTests: hidden, base, reference, retry, ...rest } = raw as Record<string, unknown>;
    const hiddenTests = hiddenTestsSpecOf(hidden);
    if (Object.keys(rest).length || !hiddenTests || hiddenTests.expectedTotal === undefined ||
      typeof repository !== 'string' || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repository) ||
      typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1 ||
      typeof workflow !== 'string' || workflow.length < 1 || workflow.length > 160 ||
      typeof actor !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(actor) ||
      !validRef(base) || !validRef(reference) || (retry !== undefined && typeof retry !== 'boolean')) return deny(400, 'invalid_validation');
    const tenant = await deps.store.getTenant(deps.installationId, { consistent: true });
    if (tenant?.status !== 'active') return deny(404, 'benchmark_unavailable');
    const version = tenant.activeConfigVersion;
    if (!version || !(await deps.store.getConfigVersion(deps.installationId, version, { consistent: true }))) return deny(404, 'no_config');
    const yaml = await deps.readConfig(deps.installationId, version);
    if (!yaml) return deny(404, 'no_config');
    const config = configSchema.parse(parse(yaml));
    const name = Object.keys(config.repositories).find((entry) => entry.toLowerCase() === repository.toLowerCase());
    const repo = name ? config.repositories[name] : undefined;
    const picked = repo?.workflows.find((entry) => workflowId(entry) === workflow);
    if (!name || repo?.id !== deps.repositoryId || picked?.trigger.label !== BENCHMARK_LABEL) return deny(404, 'benchmark_workflow_not_found');
    // Hidden by the sandbox boundary, as in grading: a repository anyone can read hides nothing.
    if ((await deps.github.repositoryIsPrivate(name).catch(() => false)) !== true) return deny(409, 'hidden_tests_need_private_repo');
    const [baseSha, referenceSha] = await Promise.all([deps.github.commitSha(name, base), deps.github.commitSha(name, reference)]);
    if (!baseSha || !referenceSha) return deny(404, 'commit_not_found');
    if (baseSha === referenceSha) return deny(400, 'base_is_reference');
    const target = { base: baseSha, reference: referenceSha };
    // Within one repository issue, the same spec and commits answer the same validation. A result is a
    // fact about them. Only one that ended in `error` (it could not run: infrastructure, a
    // timeout) is run again, and only when asked to (`retry`), as a fresh attempt.
    let ids: ReturnType<typeof validationJobIds>;
    for (let attempt = 1; ; attempt++) {
      ids = validationJobIds(deps.installationId, repo.id, issue, hiddenTests, target, attempt);
      if (!(await deps.store.getJob(ids.jobId))) break;
      const seen = await view(ids.validationId);
      const failed = 'state' in seen && seen.state === 'finished' && seen.result?.status === 'error';
      if (!failed || retry !== true) return { ...seen, status: 200 };
      if (attempt === MAX_VALIDATION_ATTEMPTS) return deny(409, 'validation_retries_exhausted');
    }
    // The runner proves the sandbox around agents before it runs anything, so the job carries a
    // config with one: the workflow's first builder, never started and handed no key.
    const agent = builderPools(picked).flatMap((pool) => config.pools[pool]?.agents ?? []).find((profile) => config.agents[profile]?.enabled && config.agents[profile]?.model);
    if (!agent) return deny(404, 'benchmark_workflow_not_found');
    const pinned = pinBenchmarkConfig(config, { repository: name, workflowId: workflow, agent, executionId: ids.deliveryId });
    const payload = { action: 'labeled', repository: { id: repo.id, full_name: name }, issue: { number: issue },
      label: { name: BENCHMARK_LABEL }, sender: { login: actor } };
    const result = await deps.launch({
      jobId: ids.jobId, deliveryId: ids.deliveryId, installationId: deps.installationId, body: JSON.stringify(payload), payload,
      benchmark: { identity: { runId: 'validation', caseId: ids.validationId.replace(/^val_/, 'v'), arm: 'reference' }, configVersion: version,
        configYaml: stringify(pinned), agent, workflow, hiddenTests, validation: target },
    });
    if (result.disposition === 'duplicate') return { ...(await view(ids.validationId)), status: 200 };
    if (result.disposition === 'throttled') return { ...result, status: 429 };
    if (result.status === 200 && !result.jobId) return { ...result, status: 409 };
    return result.jobId && result.status < 300 ? { ...result, validationId: ids.validationId } : result;
  }

  return { request, view };
}

/** The `Benchmark Case Validated` event's detail type (cloud/README.md). */
export const VALIDATED_DETAIL_TYPE = 'Benchmark Case Validated';
