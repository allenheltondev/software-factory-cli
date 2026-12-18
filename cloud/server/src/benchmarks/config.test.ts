import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { validateConfig } from '../../../../src/config/public.js';
import { configSchema } from '../../../../src/config/schema.js';
import { BENCHMARK_LABEL, BenchmarkJudgeError, benchmarkIdentityOf, benchmarkJobIds, pinBenchmarkConfig } from './config.js';
import { createBenchmarkDispatch } from './dispatch.js';
import type { Launcher } from '../jobs/launch.js';
import type { ConfigVersion, Job, JobSummary, Tenant } from '../store/store.js';
import { jobPaths, jobSessionPolicy } from '../broker/broker.js';

const published = () => configSchema.parse({
  version: 1,
  dispatch: { allowedActors: ['alice'] },
  agents: { fast: { adapter: 'claude', model: 'fast-1' }, deep: { adapter: 'codex', model: 'deep-2', effort: 'high' } },
  pools: { builders: { agents: ['fast', 'deep'] } },
  actions: { build: { prompt: 'prompts/build.md' } },
  repositories: {
    'owner/sandbox': {
      id: 1, publish: 'pr', review: true, revise: true, autoMerge: 'squash',
      workflows: [{ id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } }],
    },
  },
});

describe('benchmark dispatch preparation', () => {
  it('pins one builder and model from a round-robin pool without changing the published config', () => {
    const config = published();
    const isolated = pinBenchmarkConfig(config, { repository: 'owner/sandbox', workflowId: 'build', agent: 'deep' });
    expect(configSchema.parse(isolated)).toMatchObject({
      agents: { deep: { model: 'deep-2', effort: 'high' } },
      pools: { benchmark: { agents: ['deep'] } },
      repositories: { 'owner/sandbox': { publish: 'draft-pr', review: false, revise: false, workflows: [{ pool: 'benchmark' }] } },
    });
    expect(Object.keys(isolated.agents)).toEqual(['deep']);
    expect(isolated.repositories['owner/sandbox']).not.toHaveProperty('autoMerge');
    expect(config).toEqual(published());
  });

  it('rejects an agent without a pinned model and an unknown workflow', () => {
    const config = published();
    delete config.agents.deep!.model;
    expect(() => pinBenchmarkConfig(config, { repository: 'owner/sandbox', workflowId: 'build', agent: 'deep' })).toThrow('explicit model');
    expect(() => pinBenchmarkConfig(config, { repository: 'owner/sandbox', workflowId: 'other', agent: 'fast' })).toThrow('not published');
  });

  it('only keeps bounded run, case, and arm identifiers', () => {
    expect(benchmarkIdentityOf({ runId: 'run.1', caseId: 'case_2', arm: 'deep', extra: 'ignored' })).toEqual({ runId: 'run.1', caseId: 'case_2', arm: 'deep' });
    expect(benchmarkIdentityOf({ runId: 'run/1', caseId: 'case_2', arm: 'deep' })).toBeUndefined();
  });

  it('dispatches two independent arms from a published round-robin workflow', async () => {
    const jobs = new Map<string, Job>();
    const launch = vi.fn<Launcher>(async ({ jobId, deliveryId, benchmark, payload }) => {
      jobs.set(jobId!, {
        jobId, deliveryId, installationId: 42, repositoryId: 1, repository: 'owner/sandbox', issue: 17,
        sender: payload.sender?.login, configVersion: benchmark!.configVersion, benchmark: benchmark!.identity,
        benchmarkBaseSha: benchmark!.baseSha, benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow, agentKeys: [benchmark!.agentKey],
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 8 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      pinBenchmarkCase: async () => true, getJobSummary: async () => null,
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const readConfig = vi.fn(async () => stringify(published()));
    const issueOpenWithMarker = vi.fn(async () => true);
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, commitAvailable: async () => true, store, readConfig, issueOpenWithMarker, launch });
    const fast = { baseSha: 'a'.repeat(40), repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice', configVersion: 7,
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' } };
    const deep = { ...fast, agent: 'deep', benchmark: { ...fast.benchmark, arm: 'deep' } };
    expect(await dispatch({ ...fast, baseSha: undefined })).toMatchObject({ disposition: 'invalid_base_sha' });
    expect(await dispatch({ ...fast, baseSha: 'main' })).toMatchObject({ disposition: 'invalid_base_sha' });
    const results = await Promise.all([dispatch(fast), dispatch(deep)]);
    expect(readConfig.mock.calls).toEqual([[42, 7], [42, 7]]);
    expect(results).toMatchObject([{ status: 202 }, { status: 202 }]);
    expect(results[0]?.jobId).not.toBe(results[1]?.jobId);
    const [first, second] = launch.mock.calls.map(([request]) => parse(request.benchmark!.configYaml));
    expect(first.agents).toEqual({ fast: expect.objectContaining({ model: 'fast-1' }) });
    expect(second.agents).toEqual({ deep: expect.objectContaining({ model: 'deep-2' }) });
    expect(first.repositories['owner/sandbox'].workflows[0].id).not.toBe(second.repositories['owner/sandbox'].workflows[0].id);
    const [firstJob, secondJob] = [...jobs.values()];
    expect(jobPaths(firstJob!).stateKey).not.toBe(jobPaths(secondJob!).stateKey);
    expect(jobPaths(firstJob!).stateKey).toContain('/state/benchmark/');
    const policy = JSON.stringify(jobSessionPolicy(firstJob!, { bucket: 'jobs', partition: 'aws', region: 'us-east-1', accountId: '123' }));
    expect(policy).toContain(firstJob!.deliveryId);
    expect(policy).toContain('ANTHROPIC_API_KEY');
    expect(policy).not.toContain(secondJob!.deliveryId);
    expect(policy).not.toContain('CODEX_API_KEY');
    expect(await dispatch(fast)).toMatchObject({ disposition: 'duplicate', jobId: results[0]?.jobId });
    expect(await dispatch({ ...fast, agent: 'deep' })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    expect(await dispatch({ ...fast, actor: 'mallory', benchmark: { ...fast.benchmark, arm: 'other' } })).toMatchObject({ status: 403 });
    issueOpenWithMarker.mockResolvedValueOnce(false);
    expect(await dispatch({ ...fast, benchmark: { ...fast.benchmark, arm: 'no-marker' } })).toMatchObject({ disposition: 'issue_needs_benchmark_label' });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('launches each trial of a case and arm as its own job, and leaves a request without one as it was (#227)', async () => {
    const jobs = new Map<string, Job>();
    const launch = vi.fn<Launcher>(async ({ jobId, deliveryId, benchmark, payload }) => {
      jobs.set(jobId!, {
        jobId, deliveryId, installationId: 42, repositoryId: 1, repository: 'owner/sandbox', issue: 17,
        sender: payload.sender?.login, configVersion: benchmark!.configVersion, benchmark: benchmark!.identity,
        benchmarkBaseSha: benchmark!.baseSha, benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow,
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 7 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      pinBenchmarkCase: async () => true, getJobSummary: async () => null,
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, commitAvailable: async () => true, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, launch });
    const plain = { baseSha: 'a'.repeat(40), repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice',
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' } };
    const trial = (n: unknown) => ({ ...plain, benchmark: { ...plain.benchmark, trial: n } });

    // The ids of a request without `trial` are the ones it had before trials existed.
    const before = { jobId: 'job_Q3aZVvLoemeoK9Ok', deliveryId: 'bench-43769956f2e87a67a82bd3a48be2a673f6d537b3' };
    expect(benchmarkJobIds(42, plain.benchmark)).toEqual(before);
    expect(benchmarkIdentityOf(plain.benchmark)).toEqual(plain.benchmark);
    expect(benchmarkIdentityOf(plain.benchmark)).not.toHaveProperty('trial');

    for (const bad of [0, 21, 1.5, -1, '1', null, true, NaN, [1]]) {
      expect(await dispatch(trial(bad))).toMatchObject({ status: 400, disposition: 'invalid_benchmark' });
    }
    expect(launch).not.toHaveBeenCalled();

    const [none, one, two] = [await dispatch(plain), await dispatch(trial(1)), await dispatch(trial(2))];
    expect([none, one, two]).toMatchObject([{ status: 202 }, { status: 202 }, { status: 202 }]);
    expect(none.jobId).toBe(before.jobId);
    expect(new Set([none.jobId, one.jobId, two.jobId]).size).toBe(3);
    expect(await dispatch(trial(20))).toMatchObject({ status: 202 });
    expect(launch).toHaveBeenCalledTimes(4);
    expect(launch.mock.calls[0]![0]).toMatchObject(before);
    expect(launch.mock.calls[0]![0].benchmark!.identity).toEqual(plain.benchmark);
    expect(launch.mock.calls[1]![0].benchmark!.identity).toEqual({ ...plain.benchmark, trial: 1 });

    // A repeat of the same trial is the same job; nothing more launches.
    expect(await dispatch(trial(1))).toMatchObject({ status: 200, disposition: 'duplicate', jobId: one.jobId });
    expect(await dispatch(plain)).toMatchObject({ status: 200, disposition: 'duplicate', jobId: none.jobId });
    expect(await dispatch({ ...trial(2), agent: 'deep' })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    expect(launch).toHaveBeenCalledTimes(4);

    // Each trial has its own state database and branch identity (the pinned workflow id), as each arm does.
    const stateKeys = [...jobs.values()].map((job) => jobPaths(job).stateKey);
    expect(new Set(stateKeys).size).toBe(4);
    const workflowIds = launch.mock.calls.map(([request]) => parse(request.benchmark!.configYaml).repositories['owner/sandbox'].workflows[0].id);
    expect(new Set(workflowIds).size).toBe(4);
    expect(workflowIds[0]).toBe(before.deliveryId);
  });

  it('takes hidden tests with the dispatch, refuses unsafe ones and counts them in the identity (#224)', async () => {
    const jobs = new Map<string, Job>();
    const launch = vi.fn<Launcher>(async ({ jobId, deliveryId, benchmark, payload }) => {
      jobs.set(jobId!, {
        jobId, deliveryId, installationId: 42, repositoryId: 1, repository: 'owner/sandbox', issue: 17,
        sender: payload.sender?.login, configVersion: benchmark!.configVersion, benchmark: benchmark!.identity,
        benchmarkBaseSha: benchmark!.baseSha, benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow,
        ...(benchmark!.hiddenTests ? { benchmarkHiddenTests: benchmark!.hiddenTests } : {}),
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 7 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      pinBenchmarkCase: async () => true, getJobSummary: async () => null,
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const visibility = { private: true as boolean | Error };
    const repositoryIsPrivate = vi.fn(async (installationId: number, repository: string, repositoryId: number) => {
      expect([installationId, repository, repositoryId]).toEqual([42, 'owner/sandbox', 1]);
      if (visibility.private instanceof Error) throw visibility.private;
      return visibility.private;
    });
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, commitAvailable: async () => true, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, repositoryIsPrivate, launch });
    const hiddenTests = { ref: 'refs/updraft/hidden/issue-17', sha: '0123456789abcdef0123456789abcdef01234567', paths: ['tests/hidden/'], command: 'npm test -- tests/hidden' };
    const arm = { baseSha: 'a'.repeat(40), repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice',
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' }, hiddenTests };
    for (const bad of [
      { ...hiddenTests, expectedTotal: 0 }, { ...hiddenTests, paths: ['../src'] }, { ...hiddenTests, paths: ['/tmp/x'] }, { ...hiddenTests, paths: [] },
      { ...hiddenTests, ref: 'refs/heads/main' }, { ...hiddenTests, ref: 'other/repo:refs/x' }, { ...hiddenTests, command: '' },
      { ...hiddenTests, sha: undefined }, { ...hiddenTests, sha: 'main' }, { ...hiddenTests, sha: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01' },
      { ...hiddenTests, repository: 'other/repo' }, 'npm test',
    ]) expect(await dispatch({ ...arm, hiddenTests: bad })).toMatchObject({ status: 400, disposition: 'invalid_benchmark' });
    expect(launch).not.toHaveBeenCalled();
    // Hidden by the sandbox boundary, not GitHub permissions: a public repository, or one whose
    // visibility cannot be read, launches nothing (fail closed).
    visibility.private = false;
    expect(await dispatch(arm)).toMatchObject({ status: 409, disposition: 'hidden_tests_need_private_repo' });
    visibility.private = new Error('GitHub 502');
    expect(await dispatch(arm)).toMatchObject({ status: 409, disposition: 'hidden_tests_need_private_repo' });
    const { repositoryIsPrivate: _omitted, ...noLookup } = { installationId: 42, repositoryId: 1, commitAvailable: async () => true, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, repositoryIsPrivate, launch };
    expect(await createBenchmarkDispatch(noLookup)(arm)).toMatchObject({ status: 409, disposition: 'hidden_tests_need_private_repo' });
    expect(launch).not.toHaveBeenCalled();
    visibility.private = true;
    const validationId = 'val_AAAAAAAAAAAAAAAA';
    jobs.set('job_AAAAAAAAAAAAAAAA', { installationId: 42, repositoryId: 1, repository: arm.repository, issue: arm.issue,
      benchmarkHiddenTests: hiddenTests, benchmarkValidation: { base: 'b'.repeat(40) } } as Job);
    const checked = createBenchmarkDispatch({ ...noLookup, repositoryIsPrivate, store: {
      ...store, getJobSummary: async () => ({ detail: { validation: { status: 'valid' } } } as JobSummary),
    } });
    expect(await checked({ ...arm, validationId, baseSha: 'a'.repeat(40) })).toMatchObject({ disposition: 'validation_mismatch' });
    expect(await checked({ ...arm, validationId, baseSha: 'b'.repeat(40) })).toMatchObject({ status: 202 });
    jobs.clear();
    launch.mockClear();
    const first = await dispatch(arm);
    expect(first).toMatchObject({ status: 202 });
    expect(launch.mock.calls[0]![0].benchmark!.hiddenTests).toEqual(hiddenTests);
    // A duplicate of the launched arm answers from the job record, without asking GitHub again.
    repositoryIsPrivate.mockClear();
    visibility.private = false;
    expect(await dispatch(arm)).toMatchObject({ disposition: 'duplicate', jobId: first.jobId });
    expect(repositoryIsPrivate).not.toHaveBeenCalled();
    expect(await dispatch({ ...arm, hiddenTests: { ...hiddenTests, command: 'npm test' } })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    // Another grader revision is another identity: paired arms are graded by the same tests.
    expect(await dispatch({ ...arm, hiddenTests: { ...hiddenTests, sha: 'f'.repeat(40) } })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    const { hiddenTests: _, ...without } = arm;
    expect(await dispatch(without)).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    // An arm dispatched without hidden tests launches as before, public repository or not, with no visibility lookup.
    expect(await dispatch({ ...without, benchmark: { ...arm.benchmark, arm: 'plain' } })).toMatchObject({ status: 202 });
    expect(repositoryIsPrivate).not.toHaveBeenCalled();
    expect(launch.mock.calls[1]![0].benchmark).not.toHaveProperty('hiddenTests');
  });
});

/**
 * A published config as Updraft Cloud compiles it (tenants/config.ts): live mode, every agent in
 * the sandbox with only its own key's variable passed in, and a review prompt on the action.
 */
const sandbox = (key: string) => ({ image: 'microvm', runtime: '/opt/updraft/bin/updraft-sandbox', env: [key] });
interface Raw {
  agents: Record<'fast' | 'deep', { container?: { env: string[] }; env?: Record<string, string> }>;
  actions: { build: { reviewPrompt?: string } };
  repositories: { 'owner/sandbox': { review: unknown } };
}
const compiled = (edit: (raw: Raw) => void = () => {}) => {
  const raw = {
    version: 1,
    execution: { mode: 'live' },
    dispatch: { allowedActors: ['alice'] },
    agents: {
      fast: { adapter: 'claude', model: 'fast-1', container: sandbox('ANTHROPIC_API_KEY') },
      deep: { adapter: 'codex', model: 'deep-2', effort: 'high', container: sandbox('CODEX_API_KEY') },
      opus: { adapter: 'claude', model: 'opus-9', container: sandbox('ANTHROPIC_API_KEY') },
      off: { adapter: 'codex', model: 'deep-2', enabled: false, container: sandbox('CODEX_API_KEY') },
      unpinned: { adapter: 'codex', container: sandbox('CODEX_API_KEY') },
    },
    pools: { builders: { agents: ['fast', 'deep'] }, reviewers: { agents: ['opus'] } },
    actions: { build: { prompt: 'prompts/build.md', revisePrompt: 'prompts/revise.md', reviewPrompt: 'prompts/review.md' } },
    repositories: {
      'owner/sandbox': {
        id: 1, checkoutPath: './clones/sandbox', publish: 'pr', revise: true, maxRevisions: 5, autoMerge: 'squash', ciFix: true,
        review: { pool: 'reviewers', acceptance: 'off', suggestions: 'address' },
        workflows: [{ id: 'build', action: 'build', pool: 'builders', reviewPool: 'reviewers', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } }],
      },
    },
  };
  edit(raw);
  return configSchema.parse(raw);
};

describe('a benchmark judge (#228)', () => {
  const request = { repository: 'owner/sandbox', workflowId: 'build', agent: 'fast' };

  it('pins exactly one review by the judge, with acceptance criteria on, and nothing that acts on its verdict', () => {
    const config = compiled();
    const pinned = pinBenchmarkConfig(config, { ...request, judge: 'deep' });
    expect(config).toEqual(compiled());
    expect(Object.keys(pinned.agents)).toEqual(['fast', 'deep']);
    expect(pinned.pools).toEqual({
      benchmark: { agents: ['fast'], strategy: 'round-robin' },
      'benchmark-judge': { agents: ['deep'], strategy: 'round-robin' },
    });
    const repository = pinned.repositories['owner/sandbox']!;
    expect(repository.review).toEqual({ pool: 'benchmark-judge', allowSameAgent: false, acceptance: 'enforce', suggestions: 'ignore' });
    expect(repository).toMatchObject({ revise: false, publish: 'draft-pr', commentOnFailure: false, workflows: [{ pool: 'benchmark' }] });
    for (const gone of ['autoMerge', 'autoMergeRequiredChecks', 'autoMergeWaitMinutes', 'ciFix', 'maxRevisions', 'dependencies']) expect(repository).not.toHaveProperty(gone);
    expect(repository.workflows[0]).not.toHaveProperty('reviewPool');
    // Each agent keeps its own sandbox, which passes it its own key's variable and no other.
    expect(pinned.agents.fast!.container!.env).toEqual(['ANTHROPIC_API_KEY']);
    expect(pinned.agents.deep!.container!.env).toEqual(['CODEX_API_KEY']);
    // The worker accepts it: the config the job runs is the one checked here.
    expect(validateConfig(parse(stringify(pinned)), { platform: 'linux' })).toMatchObject({ ok: true });
  });

  it('refuses a judge that is the arm\'s agent, unknown, disabled or without a model, and an action without a review prompt', () => {
    const pin = (judge: string, config = compiled()) => () => pinBenchmarkConfig(config, { ...request, judge });
    expect(pin('fast')).toThrow(BenchmarkJudgeError);
    expect(pin('fast')).toThrow('must not be the arm');
    for (const judge of ['nobody', 'off', 'unpinned', 'constructor']) expect(pin(judge)).toThrow(BenchmarkJudgeError);
    expect(pin('deep', compiled((raw) => { delete raw.actions.build.reviewPrompt; raw.repositories['owner/sandbox'].review = false; }))).toThrow('reviewPrompt');
    // A bad arm is still the arm's error.
    expect(() => pinBenchmarkConfig(compiled(), { ...request, agent: 'opus', judge: 'deep' })).not.toThrow(BenchmarkJudgeError);
    expect(() => pinBenchmarkConfig(compiled(), { ...request, agent: 'opus', judge: 'deep' })).toThrow('explicit model');
  });

  it('without a judge, pins the very bytes it did before judges existed', () => {
    const yaml = stringify(pinBenchmarkConfig(published(), { repository: 'owner/sandbox', workflowId: 'build', agent: 'deep', executionId: 'bench-x' }));
    // sha256 of the same call's output on the commit before this change.
    expect(createHash('sha256').update(yaml).digest('hex')).toBe('2a63f63d830d0f6e61bbcd3e14a7cd7b93e857fe429d8cd843791b69b48c454b');
    const pinned = pinBenchmarkConfig(compiled(), request);
    expect(pinned.repositories['owner/sandbox']).toMatchObject({ review: false, revise: false, ciFix: true });
    expect(Object.keys(pinned.pools)).toEqual(['benchmark']);
    expect(Object.keys(pinned.agents)).toEqual(['fast']);
  });

  const setup = (config = compiled()) => {
    const jobs = new Map<string, Job>();
    const launch = vi.fn<Launcher>(async ({ jobId, deliveryId, benchmark, payload }) => {
      jobs.set(jobId!, {
        jobId, deliveryId, installationId: 42, repositoryId: 1, repository: 'owner/sandbox', issue: 17,
        sender: payload.sender?.login, configVersion: benchmark!.configVersion, benchmark: benchmark!.identity,
        benchmarkBaseSha: benchmark!.baseSha, benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow,
        ...(benchmark!.judge ? { benchmarkJudge: benchmark!.judge.agent } : {}),
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 7 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      pinBenchmarkCase: async () => true, getJobSummary: async () => null,
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, commitAvailable: async () => true, store, readConfig: async () => stringify(config),
      issueOpenWithMarker: async () => true, launch });
    return { dispatch, launch, jobs };
  };
  const arm = { baseSha: 'a'.repeat(40), repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice',
    benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' } };

  it('dispatches the arm with its judge and the judge\'s key, and counts the judge in the identity', async () => {
    const { dispatch, launch } = setup();
    for (const bad of [null, 'deep', [], {}, { agent: 7 }, { agent: '' }, { agent: 'de ep' }, { agent: 'deep', model: 'other' }]) {
      expect(await dispatch({ ...arm, judge: bad })).toMatchObject({ status: 400, disposition: 'invalid_benchmark' });
    }
    for (const judge of ['fast', 'nobody', 'off', 'unpinned']) {
      expect(await dispatch({ ...arm, judge: { agent: judge } })).toMatchObject({ status: 400, disposition: 'invalid_benchmark_judge' });
    }
    expect(await dispatch({ ...arm, agent: 'opus', judge: { agent: 'deep' } })).toMatchObject({ status: 400, disposition: 'invalid_benchmark_agent' });
    expect(launch).not.toHaveBeenCalled();

    const first = await dispatch({ ...arm, judge: { agent: 'deep' } });
    expect(first).toMatchObject({ status: 202 });
    const sent = launch.mock.calls[0]![0].benchmark!;
    expect(sent).toMatchObject({ agent: 'fast', agentKey: 'ANTHROPIC_API_KEY', judge: { agent: 'deep', agentKey: 'CODEX_API_KEY' } });
    const config = parse(sent.configYaml);
    expect(Object.keys(config.agents)).toEqual(['fast', 'deep']);
    expect(config.repositories['owner/sandbox']).toMatchObject({ revise: false, review: { pool: 'benchmark-judge', acceptance: 'enforce', suggestions: 'ignore' } });

    expect(await dispatch({ ...arm, judge: { agent: 'deep' } })).toMatchObject({ status: 200, disposition: 'duplicate', jobId: first.jobId });
    // Another judge, or none, for an arm already submitted is another experiment: refused.
    expect(await dispatch({ ...arm, judge: { agent: 'opus' } })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    expect(await dispatch(arm)).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });
    expect(launch).toHaveBeenCalledTimes(1);

    // An arm submitted without a judge: launched as before, and a judge cannot be added to it.
    const plain = { ...arm, benchmark: { ...arm.benchmark, arm: 'plain' } };
    expect(await dispatch(plain)).toMatchObject({ status: 202 });
    expect(launch.mock.calls[1]![0].benchmark).not.toHaveProperty('judge');
    expect(parse(launch.mock.calls[1]![0].benchmark!.configYaml).repositories['owner/sandbox'].review).toBe(false);
    expect(await dispatch({ ...plain, judge: { agent: 'deep' } })).toMatchObject({ status: 409, disposition: 'benchmark_identity_conflict' });

    // A judge of the arm's own provider shares the tenant's one key for it: one key, named once.
    expect(await dispatch({ ...arm, benchmark: { ...arm.benchmark, arm: 'same-provider' }, judge: { agent: 'opus' } })).toMatchObject({ status: 202 });
    expect(launch.mock.calls[2]![0].benchmark).toMatchObject({ agentKey: 'ANTHROPIC_API_KEY', judge: { agent: 'opus', agentKey: 'ANTHROPIC_API_KEY' } });
  });

  it('launches nothing when the sandbox would not keep each key to its own step', async () => {
    const judged = { ...arm, judge: { agent: 'deep' } };
    for (const edit of [
      (raw: Raw) => { delete raw.agents.fast.container; },
      (raw: Raw) => { delete raw.agents.deep.container; },
      (raw: Raw) => { raw.agents.fast.container!.env.push('CODEX_API_KEY'); },
      (raw: Raw) => { raw.agents.deep.container!.env.push('ANTHROPIC_API_KEY'); },
      (raw: Raw) => { raw.agents.fast.env = { CODEX_API_KEY: 'x' }; },
    ]) {
      const { dispatch, launch } = setup(compiled(edit));
      expect(await dispatch(judged)).toMatchObject({ status: 400, disposition: 'invalid_benchmark_judge' });
      expect(launch).not.toHaveBeenCalled();
      // Without a judge the same config dispatches as it always did.
      expect(await dispatch(arm)).toMatchObject({ status: 202 });
    }
  });
});
