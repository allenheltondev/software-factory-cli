import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import type { LaunchRequest } from '../jobs/launch.js';
import type { ConfigVersion, Job, JobSummary, Tenant } from '../store/store.js';
import type { BenchmarkValidationResult } from './validation.js';
import { BENCHMARK_LABEL } from './config.js';
import {
  MAX_VALIDATION_ATTEMPTS, createBenchmarkValidation, storedValidationOf, validRef, validationJobIds, validationResultOf, validationStatus, validationTargetOf,
} from './validation.js';

const BASE = 'b'.repeat(40);
const REFERENCE = 'c'.repeat(40);
const hiddenTests = { ref: 'refs/updraft/hidden/retry', sha: 'a'.repeat(40), paths: ['tests/hidden/'], command: 'npm test', expectedTotal: 8 };
const body = (extra: Record<string, unknown> = {}) => ({
  repository: 'owner/sandbox', issue: 17, workflow: 'build', actor: 'alice', hiddenTests, base: 'main', reference: 'solution/retry', ...extra,
});

const config = () => configSchema.parse({
  version: 1,
  dispatch: { allowedActors: ['alice'] },
  agents: {
    off: { adapter: 'codex', model: 'gpt', enabled: false },
    fast: { adapter: 'vibe', model: 'mistral-5-0-flash' },
  },
  pools: { builders: { agents: ['off', 'fast'] } },
  actions: { build: { prompt: 'prompts/build.md' } },
  repositories: {
    'owner/sandbox': { id: 1, workflows: [
      { id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } },
      { id: 'normal', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'ready' } },
    ] },
  },
});

function setup(overrides: {
  job?: Partial<Job> | null;
  summary?: Partial<JobSummary> | null;
  /** By job id, in place of `job` and `summary`: what each attempt left. */
  jobs?: Record<string, { job: Partial<Job>; summary: Partial<JobSummary> }>;
} = {}) {
  const github = {
    repositoryIsPrivate: vi.fn(async () => true),
    commitSha: vi.fn(async (_repo: string, ref: string) => (ref === 'main' ? BASE : ref === 'solution/retry' ? REFERENCE : null)),
  };
  const launch = vi.fn(async (req: LaunchRequest) => ({ status: 202, disposition: 'launched', jobId: req.jobId }));
  const getJob = vi.fn(async (jobId: string): Promise<Job | null> => (overrides.jobs ? ((overrides.jobs[jobId]?.job ?? null) as Job | null)
    : overrides.job === undefined ? null : (overrides.job as Job | null)));
  const getJobSummary = vi.fn(async (_i: number, jobId: string): Promise<JobSummary | null> => (overrides.jobs ? ((overrides.jobs[jobId]?.summary ?? null) as JobSummary | null)
    : (overrides.summary ?? null) as JobSummary | null));
  const validation = createBenchmarkValidation({
    installationId: 42,
    repositoryId: 1,
    store: {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 3 }) as unknown as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 3 }) as unknown as ConfigVersion),
      getJob,
      getJobSummary,
    },
    readConfig: vi.fn(async () => stringify(config())),
    github,
    launch,
  });
  return { validation, github, launch, getJob, getJobSummary };
}

describe('validation status', () => {
  const run = (status: 'passed' | 'failed' | 'error' | 'not-run', counts: { passed?: number; failed?: number; total?: number } = {}) => ({ status, ...counts });

  it('is valid only when the tests fail at the base and pass every expected test at the reference', () => {
    expect(validationStatus(run('failed', { passed: 1, failed: 7, total: 8 }), run('passed', { passed: 8, failed: 0, total: 8 }), 8)).toBe('valid');
    // A base that does not build fails with no counts at all: still a fail.
    expect(validationStatus(run('failed'), run('passed', { passed: 8, failed: 0, total: 8 }), 8)).toBe('valid');
  });

  it('names what is wrong otherwise', () => {
    const good = run('passed', { passed: 8, failed: 0, total: 8 });
    expect(validationStatus(run('passed', { passed: 8, failed: 0, total: 8 }), good, 8)).toBe('passes_on_base');
    // A clean run of another count at the base passes there too.
    expect(validationStatus(run('error', { passed: 3, failed: 0, total: 3 }), good, 8)).toBe('passes_on_base');
    expect(validationStatus(run('failed'), run('failed', { passed: 6, failed: 2, total: 8 }), 8)).toBe('fails_on_reference');
    expect(validationStatus(run('failed'), run('error', { passed: 7, failed: 0, total: 7 }), 8)).toBe('count_mismatch');
    expect(validationStatus(run('error'), good, 8)).toBe('error');
    expect(validationStatus(run('not-run'), good, 8)).toBe('error');
    expect(validationStatus(run('failed'), run('error'), 8)).toBe('error');
  });

  it('enforces the pinned count itself: a "passed" report proves nothing without it', () => {
    const base = run('failed');
    // No counts, or counts that do not add up: not valid, whatever the status says.
    expect(validationStatus(base, run('passed'), 8)).toBe('error');
    expect(validationStatus(base, run('passed', { passed: 8, total: 8 }), 8)).toBe('error');
    expect(validationStatus(base, run('passed', { passed: 7, failed: 0, total: 8 }), 8)).toBe('error');
    expect(validationStatus(base, run('passed', { passed: 8, failed: 0 }), 8)).toBe('error');
    // A failing count is a failure, whatever the status says.
    expect(validationStatus(base, run('passed', { passed: 7, failed: 1, total: 8 }), 8)).toBe('fails_on_reference');
    // A clean pass of another count, even one reported as "passed".
    expect(validationStatus(base, run('passed', { passed: 9, failed: 0, total: 9 }), 8)).toBe('count_mismatch');
    // Every expected test passing with a non-zero exit is not a pass.
    expect(validationStatus(base, run('error', { passed: 8, failed: 0, total: 8 }), 8)).toBe('error');
  });

  it('is worked out again from what the runner sent, never taken from it', () => {
    const raw = { status: 'valid', base: { status: 'passed', passed: 8, failed: 0, total: 8, expectedTotal: 99 }, reference: { status: 'passed', passed: 8, failed: 0, total: 8 } };
    expect(validationResultOf(raw, 8)).toEqual({ status: 'passes_on_base', base: { status: 'passed', passed: 8, failed: 0, total: 8 }, reference: { status: 'passed', passed: 8, failed: 0, total: 8 } });
    expect(validationResultOf(raw, undefined)).toBeUndefined();
    expect(validationResultOf({ base: { status: 'nope' }, reference: { status: 'passed' } }, 8)).toBeUndefined();
    expect(validationResultOf('x', 8)).toBeUndefined();
  });

  it('is read back as stored', () => {
    const stored = { status: 'valid', base: { status: 'failed' }, reference: { status: 'passed', passed: 8, failed: 0, total: 8 } };
    expect(storedValidationOf(stored)).toEqual(stored);
    expect(storedValidationOf({ ...stored, status: 'maybe' })).toBeUndefined();
    expect(storedValidationOf({ ...stored, base: undefined })).toBeUndefined();
    expect(storedValidationOf(null)).toBeUndefined();
  });
});

describe('validation inputs', () => {
  it('takes a branch, tag or sha as a ref, and two different shas as a target', () => {
    for (const ok of ['main', 'solution/retry', 'v1.2.0', BASE]) expect(validRef(ok)).toBe(true);
    for (const bad of ['', '-x', 'a..b', 'a//b', 'trailing/', 'x.lock', 'sp ace', 'a'.repeat(201), 3]) expect(validRef(bad)).toBe(false);
    expect(validationTargetOf({ base: BASE, reference: REFERENCE })).toEqual({ base: BASE, reference: REFERENCE });
    expect(validationTargetOf({ base: BASE, reference: BASE })).toBeUndefined();
    expect(validationTargetOf({ base: 'main', reference: REFERENCE })).toBeUndefined();
    expect(validationTargetOf(undefined)).toBeUndefined();
  });

  it('gives one job per repository issue, spec and pair of commits', () => {
    const a = validationJobIds(42, 1, 17, hiddenTests, { base: BASE, reference: REFERENCE });
    expect(validationJobIds(42, 2, 17, hiddenTests, { base: BASE, reference: REFERENCE }).jobId).not.toBe(a.jobId);
    expect(a.jobId).toMatch(/^job_[A-Za-z0-9_-]{16}$/);
    expect(a.validationId).toBe(`val_${a.jobId.slice(4)}`);
    expect(a.deliveryId).toMatch(/^bench-validate-[0-9a-f]{40}$/);
    expect(validationJobIds(42, 1, 17, hiddenTests, { base: BASE, reference: REFERENCE })).toEqual(a);
    expect(validationJobIds(42, 1, 17, { ...hiddenTests, sha: 'd'.repeat(40) }, { base: BASE, reference: REFERENCE }).jobId).not.toBe(a.jobId);
    expect(validationJobIds(42, 1, 17, hiddenTests, { base: REFERENCE, reference: BASE }).jobId).not.toBe(a.jobId);
  });
});

describe('requesting a validation', () => {
  it('launches a benchmark job with no agent key, pinned to the resolved commits', async () => {
    const { validation, launch, github } = setup();
    const result = await validation.request(body());
    const ids = validationJobIds(42, 1, 17, hiddenTests, { base: BASE, reference: REFERENCE });
    expect(result).toEqual({ status: 202, disposition: 'launched', jobId: ids.jobId, validationId: ids.validationId });
    expect(github.commitSha).toHaveBeenCalledWith('owner/sandbox', 'main');
    const [req] = launch.mock.calls[0]!;
    expect(req).toMatchObject({ jobId: ids.jobId, deliveryId: ids.deliveryId, installationId: 42,
      payload: { action: 'labeled', issue: { number: 17 }, label: { name: BENCHMARK_LABEL }, sender: { login: 'alice' } } });
    expect(req.benchmark).toMatchObject({ configVersion: 3, agent: 'fast', workflow: 'build', hiddenTests, validation: { base: BASE, reference: REFERENCE } });
    expect(req.benchmark).not.toHaveProperty('agentKey');
    expect(req.benchmark!.identity).toEqual({ runId: 'validation', caseId: `v${ids.validationId.slice(4)}`, arm: 'reference' });
    // The pinned config holds the one enabled builder, so the runner can prove the sandbox around it.
    expect(Object.keys(parse(req.benchmark!.configYaml).agents)).toEqual(['fast']);
  });

  it('reuses a successful validation only for the issue that requested it', async () => {
    const target = { base: BASE, reference: REFERENCE };
    const first = validationJobIds(42, 1, 17, hiddenTests, target);
    const second = validationJobIds(42, 1, 18, hiddenTests, target);
    const { validation, launch } = setup({ jobs: {
      [first.jobId]: {
        job: { installationId: 42, repositoryId: 1, jobId: first.jobId, repository: 'owner/sandbox', issue: 17,
          status: 'finished', benchmarkValidation: target, benchmarkHiddenTests: hiddenTests },
        summary: { status: 'finished', detail: { validation: { status: 'valid', base: { status: 'failed' }, reference: { status: 'passed' } } } },
      },
    } });

    expect(await validation.request(body())).toMatchObject({ status: 200, validationId: first.validationId, result: { status: 'valid' } });
    expect(await validation.request(body({ issue: 18, retry: true }))).toMatchObject({ status: 202, validationId: second.validationId });
    expect(second.validationId).not.toBe(first.validationId);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jobId: second.jobId, deliveryId: second.deliveryId }));
  });

  it('answers the job already there for the same spec and commits', async () => {
    const { validation, launch } = setup({ job: { installationId: 42, repositoryId: 1, jobId: 'job_x', repository: 'owner/sandbox', issue: 17, status: 'launched', benchmarkValidation: { base: BASE, reference: REFERENCE } } });
    const result = await validation.request(body());
    expect(result).toMatchObject({ status: 200, state: 'pending', base: BASE, reference: REFERENCE });
    expect(launch).not.toHaveBeenCalled();
  });

  describe('after an error', () => {
    const target = { base: BASE, reference: REFERENCE };
    const attempt = (n: number) => validationJobIds(42, 1, 17, hiddenTests, target, n);
    const finished = (n: number, result: unknown, outcome = 'succeeded') => ({
      [attempt(n).jobId]: {
        job: { installationId: 42, repositoryId: 1, jobId: attempt(n).jobId, repository: 'owner/sandbox', issue: 17, status: 'finished' as const, outcome, benchmarkValidation: target },
        summary: { status: 'finished' as const, outcome, ...(result ? { detail: { validation: result as BenchmarkValidationResult } } : {}) },
      },
    });
    const errored = { status: 'error', base: { status: 'error' }, reference: { status: 'error' } };

    it('keeps the first attempt\'s id, and gives each retry its own', () => {
      expect(attempt(1)).toEqual(validationJobIds(42, 1, 17, hiddenTests, target));
      expect(new Set([1, 2, 3].map((n) => attempt(n).jobId)).size).toBe(3);
    });

    it('answers the error unless asked to retry, then runs a fresh attempt', async () => {
      const { validation, launch } = setup({ jobs: finished(1, errored) });
      expect(await validation.request(body())).toMatchObject({ status: 200, validationId: attempt(1).validationId, result: errored });
      expect(launch).not.toHaveBeenCalled();
      expect(await validation.request(body({ retry: true }))).toMatchObject({ status: 202, validationId: attempt(2).validationId });
      expect(launch.mock.calls[0]![0]).toMatchObject({ jobId: attempt(2).jobId, deliveryId: attempt(2).deliveryId });
    });

    it('counts a job that reported nothing as an error too, and skips past earlier failed attempts', async () => {
      const { validation, launch } = setup({ jobs: { ...finished(1, undefined, 'runner_error'), ...finished(2, errored) } });
      expect(await validation.request(body({ retry: true }))).toMatchObject({ status: 202, validationId: attempt(3).validationId });
      expect(launch).toHaveBeenCalledTimes(1);
    });

    it('never runs again a validation pending or with a real result, retry or not', async () => {
      const valid = { status: 'passes_on_base', base: { status: 'passed', passed: 8, failed: 0, total: 8 }, reference: { status: 'passed', passed: 8, failed: 0, total: 8 } };
      for (const jobs of [finished(1, valid), { ...finished(1, errored), ...finished(2, valid) }]) {
        const { validation, launch } = setup({ jobs });
        expect(await validation.request(body({ retry: true }))).toMatchObject({ status: 200, result: { status: 'passes_on_base' } });
        expect(launch).not.toHaveBeenCalled();
      }
      const running = finished(1, undefined);
      running[attempt(1).jobId]!.summary = { status: 'launched' } as never;
      const { validation, launch } = setup({ jobs: running });
      expect(await validation.request(body({ retry: true }))).toMatchObject({ status: 200, state: 'pending' });
      expect(launch).not.toHaveBeenCalled();
    });

    it('stops after the last attempt', async () => {
      const jobs = Object.assign({}, ...Array.from({ length: MAX_VALIDATION_ATTEMPTS }, (_, i) => finished(i + 1, errored)));
      const { validation, launch } = setup({ jobs });
      expect(await validation.request(body({ retry: true }))).toEqual({ status: 409, disposition: 'validation_retries_exhausted' });
      expect(launch).not.toHaveBeenCalled();
    });
  });

  it('refuses what is not a validation it can run', async () => {
    const { validation, launch } = setup();
    const refusals: [unknown, number, string][] = [
      ['x', 400, 'invalid_validation'],
      [body({ extra: 1 }), 400, 'invalid_validation'],
      [body({ hiddenTests: { ...hiddenTests, expectedTotal: undefined } }), 400, 'invalid_validation'],
      [body({ base: '../x' }), 400, 'invalid_validation'],
      [body({ issue: 0 }), 400, 'invalid_validation'],
      [body({ actor: '-x' }), 400, 'invalid_validation'],
      [body({ retry: 'yes' }), 400, 'invalid_validation'],
      [body({ workflow: 'normal' }), 404, 'benchmark_workflow_not_found'],
      [body({ repository: 'owner/other' }), 404, 'benchmark_workflow_not_found'],
      [body({ base: 'gone' }), 404, 'commit_not_found'],
      [body({ base: 'solution/retry' }), 400, 'base_is_reference'],
    ];
    for (const [raw, status, disposition] of refusals) {
      expect(await validation.request(raw), JSON.stringify(raw)).toEqual({ status, disposition });
    }
    expect(launch).not.toHaveBeenCalled();
  });

  it('refuses a public repository, and an inactive tenant', async () => {
    const pub = setup();
    pub.github.repositoryIsPrivate.mockResolvedValueOnce(false);
    expect(await pub.validation.request(body())).toEqual({ status: 409, disposition: 'hidden_tests_need_private_repo' });
    pub.github.repositoryIsPrivate.mockRejectedValueOnce(new Error('down'));
    expect(await pub.validation.request(body())).toEqual({ status: 409, disposition: 'hidden_tests_need_private_repo' });

    const inactive = createBenchmarkValidation({
      installationId: 42, repositoryId: 1,
      store: { getTenant: async () => ({ status: 'suspended' }) as unknown as Tenant, getConfigVersion: async () => null, getJob: async () => null, getJobSummary: async () => null },
      readConfig: async () => null, github: pub.github, launch: vi.fn(),
    });
    expect(await inactive.request(body())).toEqual({ status: 404, disposition: 'benchmark_unavailable' });
  });

  it('passes on a throttle as 429', async () => {
    const { validation, launch } = setup();
    launch.mockResolvedValueOnce({ status: 200, disposition: 'throttled' } as never);
    expect(await validation.request(body())).toMatchObject({ status: 429, disposition: 'throttled' });
  });
});

describe('reading a validation', () => {
  const job = { installationId: 42, repositoryId: 1, jobId: 'job_AAAAAAAAAAAAAAAA', repository: 'owner/sandbox', issue: 17, status: 'finished', outcome: 'succeeded', benchmarkValidation: { base: BASE, reference: REFERENCE } } as const;
  const result = { status: 'valid', base: { status: 'failed' }, reference: { status: 'passed', passed: 8, failed: 0, total: 8 } } as const;

  it('is pending until the job finishes, then its result', async () => {
    const pending = setup({ job: { ...job, status: 'launched' }, summary: { status: 'launched' } });
    expect(await pending.validation.view('val_AAAAAAAAAAAAAAAA')).toEqual({ status: 200, validationId: 'val_AAAAAAAAAAAAAAAA', state: 'pending', repository: 'owner/sandbox', issue: 17, base: BASE, reference: REFERENCE });
    expect(pending.getJob).toHaveBeenCalledWith('job_AAAAAAAAAAAAAAAA');

    const done = setup({ job, summary: { status: 'finished', outcome: 'succeeded', detail: { validation: result } } });
    expect(await done.validation.view('val_AAAAAAAAAAAAAAAA')).toMatchObject({ state: 'finished', result });
  });

  it('is an error, saying why, when the job finished with no result', async () => {
    const { validation } = setup({ job: { ...job, outcome: 'runner_error' }, summary: { status: 'finished', outcome: 'runner_error' } });
    expect(await validation.view('val_AAAAAAAAAAAAAAAA')).toMatchObject({ state: 'finished', result: { status: 'error', reason: 'runner_error' } });
  });

  it('is not found for another id, another installation or repository, or a job that is no validation', async () => {
    expect(await setup().validation.view('nope')).toEqual({ status: 404, disposition: 'validation_not_found' });
    expect(await setup().validation.view('val_AAAAAAAAAAAAAAAA')).toEqual({ status: 404, disposition: 'validation_not_found' });
    expect(await setup({ job: { ...job, installationId: 7 } }).validation.view('val_AAAAAAAAAAAAAAAA')).toEqual({ status: 404, disposition: 'validation_not_found' });
    // Run in a repository that is no longer the installation's benchmark repository.
    expect(await setup({ job: { ...job, repositoryId: job.repositoryId + 1 } }).validation.view('val_AAAAAAAAAAAAAAAA')).toEqual({ status: 404, disposition: 'validation_not_found' });
    const { benchmarkValidation: _, ...arm } = job;
    expect(await setup({ job: arm }).validation.view('val_AAAAAAAAAAAAAAAA')).toEqual({ status: 404, disposition: 'validation_not_found' });
  });
});
