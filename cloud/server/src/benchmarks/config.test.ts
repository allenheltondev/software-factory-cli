import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import { BENCHMARK_LABEL, benchmarkIdentityOf, benchmarkJobIds, pinBenchmarkConfig } from './config.js';
import { createBenchmarkDispatch } from './dispatch.js';
import type { Launcher } from '../jobs/launch.js';
import type { ConfigVersion, Job, Tenant } from '../store/store.js';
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
        benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow, agentKeys: [benchmark!.agentKey],
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 8 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const readConfig = vi.fn(async () => stringify(published()));
    const issueOpenWithMarker = vi.fn(async () => true);
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, store, readConfig, issueOpenWithMarker, launch });
    const fast = { repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice', configVersion: 7,
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' } };
    const deep = { ...fast, agent: 'deep', benchmark: { ...fast.benchmark, arm: 'deep' } };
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
        benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow,
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 7 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, launch });
    const plain = { repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice',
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
        benchmarkAgent: benchmark!.agent, benchmarkWorkflow: benchmark!.workflow,
        ...(benchmark!.hiddenTests ? { benchmarkHiddenTests: benchmark!.hiddenTests } : {}),
      } as Job);
      return { status: 202, disposition: 'launched', jobId: jobId! };
    });
    const store = {
      getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 7 }) as Tenant),
      getConfigVersion: vi.fn(async () => ({ version: 7 }) as ConfigVersion),
      getJob: async (jobId: string) => jobs.get(jobId) ?? null,
    };
    const visibility = { private: true as boolean | Error };
    const repositoryIsPrivate = vi.fn(async (installationId: number, repository: string, repositoryId: number) => {
      expect([installationId, repository, repositoryId]).toEqual([42, 'owner/sandbox', 1]);
      if (visibility.private instanceof Error) throw visibility.private;
      return visibility.private;
    });
    const dispatch = createBenchmarkDispatch({ installationId: 42, repositoryId: 1, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, repositoryIsPrivate, launch });
    const hiddenTests = { ref: 'refs/updraft/hidden/issue-17', sha: '0123456789abcdef0123456789abcdef01234567', paths: ['tests/hidden/'], command: 'npm test -- tests/hidden' };
    const arm = { repository: 'owner/sandbox', issue: 17, workflow: 'build', agent: 'fast', actor: 'alice',
      benchmark: { runId: 'pilot', caseId: 'issue-17', arm: 'fast' }, hiddenTests };
    for (const bad of [
      { ...hiddenTests, paths: ['../src'] }, { ...hiddenTests, paths: ['/tmp/x'] }, { ...hiddenTests, paths: [] },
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
    const { repositoryIsPrivate: _omitted, ...noLookup } = { installationId: 42, repositoryId: 1, store, readConfig: async () => stringify(published()),
      issueOpenWithMarker: async () => true, repositoryIsPrivate, launch };
    expect(await createBenchmarkDispatch(noLookup)(arm)).toMatchObject({ status: 409, disposition: 'hidden_tests_need_private_repo' });
    expect(launch).not.toHaveBeenCalled();
    visibility.private = true;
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
