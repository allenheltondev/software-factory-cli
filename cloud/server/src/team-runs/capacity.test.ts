import { beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { createLauncher, type NativeLaunch } from '../jobs/launch.js';
import { createMemoryStore } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { createTeamRunDispatch, type TeamRunResult } from './team-runs.js';

/**
 * A benchmark wave under a global 9 with one job already running (production, 2026-12-23): two
 * Claude arms and two Mistral arms at 2 each, Kiro at 3. What it may start depends on what the
 * reviewer runs on: a Claude reviewer with no ANTHROPIC_API_KEY puts every cell on the
 * installation's one subscription worker.
 */
const CAPS = { sonnet: 2, opus: 2, 'flash-max': 2, 'flash-lite': 2, 'kiro-ergo': 3 } as const;
const ADAPTERS = { sonnet: 'claude', opus: 'claude', 'flash-max': 'vibe', 'flash-lite': 'vibe', 'kiro-ergo': 'kiro' } as const;
const ARMS = Object.keys(CAPS) as (keyof typeof CAPS)[];
const team = (arm: string) => `arm-${arm}`;

describe('a benchmark wave with one job running, under a global 9', () => {
  let store: ReturnType<typeof createMemoryStore>;

  const subscription: NativeLaunch = {
    route: { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'gen', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' },
    secret: async () => 'shared-scoped-worker-secret-0123456789',
    mode: async () => ({ enabled: true, revision: 1, routingVersion: 4, all: true, excluded: [] }),
    readiness: async () => 'ready',
    teamRuns: async () => 'supported',
  };

  /** Publishes the arms with a reviewer, and gives what one request of the harness does. */
  const yamls = new Map<number, string>();
  const publish = async (reviewer: 'claude' | 'vibe', reviewerCap?: number) => {
    const published = {
      version: 1, dispatch: { allowedActors: ['pat'] }, maxConcurrent: 9,
      agents: { ...Object.fromEntries(ARMS.map((a) => [a, { adapter: ADAPTERS[a], maxConcurrent: CAPS[a] }])), critic: { adapter: reviewer, model: 'critic' } },
      pools: { ...Object.fromEntries(ARMS.map((a) => [team(a), { agents: [a] }])), reviewers: { agents: ['critic'] } },
      actions: { build: { prompt: 'prompts/build.md', reviewPrompt: 'prompts/review.md', revisePrompt: 'prompts/revise.md' } },
      repositories: { 'acme/web': { id: 9, review: { pool: 'reviewers' },
        workflows: [{ id: 'build', action: 'build', pool: team('sonnet'), trigger: { event: 'issue.labeled', label: 'updraft:build' } }] } },
    };
    const version = await store.createConfigVersion(55, { sha256: reviewer, files: ['config.yaml'], publishedAt: '', publishedBy: 's',
      dispatch: { ...dispatchRules(published, { keysFor: () => ['ANTHROPIC_API_KEY'] }), concurrency: { jobs: 9, agents: { ...CAPS, ...(reviewerCap ? { critic: reviewerCap } : {}) } } } });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
    yamls.set(version as number, stringify(published));
    let vms = 0;
    const launch = createLauncher({
      store, resolveNative: async () => subscription, log: () => {}, retryDelayMs: 1, imageVersion: async () => '3', putEvent: async () => {},
      quotas: { concurrentJobs: 9, jobsPerDay: 1000, microvmMinutesPerMonth: 40_000, platformConcurrentJobs: 20 },
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'arn:in', egressConnectorArn: 'arn:out',
        logGroup: 'logs', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      runMicrovm: async () => ({ microvmId: `mvm-${++vms}` }),
    });
    const dispatch = createTeamRunDispatch({ installationId: 55, store, launch, readConfig: async (_id, v) => yamls.get(v) ?? null,
      resolveCommit: async () => 'a'.repeat(40), commitAvailable: async () => true, issueOpenWithMarker: async () => true });
    return async (issue: number, arms: readonly string[]): Promise<TeamRunResult[]> => {
      const out = await dispatch({ repository: 'acme/web', issue, workflow: 'build', actor: 'pat', teams: arms.map(team), runKey: `bench:${issue}` });
      if (!('runs' in out)) throw new Error(JSON.stringify(out));
      return out.runs;
    };
  };
  const launched = (runs: TeamRunResult[]) => runs.filter((r) => r.disposition === 'launched').map((r) => r.team);
  const count = (names: string[]) => names.reduce<Record<string, number>>((n, t) => ({ ...n, [t]: (n[t] ?? 0) + 1 }), {});

  beforeEach(async () => {
    store = createMemoryStore();
    await store.putTenantWithMember(
      { installationId: 55, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    for (const name of ['KIRO_API_KEY', 'MISTRAL_API_KEY']) await store.putAgentKeyMeta(55, { name, updatedAt: 't', updatedBy: 'pat' });
  });
  const claudeKey = () => store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'pat' });

  it('fills every arm to its own cap and the installation to 9, on API keys', async () => {
    await claudeKey();
    const run = await publish('claude');
    const all = launched(await run(1, ['flash-max']));
    expect(all).toEqual(['arm-flash-max']);
    for (const issue of [2, 3, 4, 5]) all.push(...launched(await run(issue, ['kiro-ergo', 'flash-max', 'flash-lite', 'sonnet', 'opus'])));
    expect(count(all)).toEqual({ 'arm-flash-max': 2, 'arm-kiro-ergo': 2, 'arm-flash-lite': 2, 'arm-sonnet': 2, 'arm-opus': 1 });
    expect(await store.heldSlots(55)).toHaveLength(9);
  });

  it('fills an arm to its cap over a wave of its own, and names the agent that is full, with its jobs', async () => {
    const run = await publish('vibe');
    const probe = (await run(1, ['flash-max']))[0]!;
    const waves = [await run(2, ['kiro-ergo', 'flash-max']), await run(3, ['kiro-ergo', 'flash-max']), await run(4, ['kiro-ergo', 'flash-max']), await run(5, ['kiro-ergo', 'flash-max'])];
    expect(count(launched(waves.flat()))).toEqual({ 'arm-kiro-ergo': 3, 'arm-flash-max': 1 });
    expect(waves[1]![1]).toEqual({ team: 'arm-flash-max', status: 429, disposition: 'throttled', reason: 'agent_concurrency',
      message: 'agent flash-max, which this team runs, is at its limit (2 of 2 running). This run is on config version 1. 4 of 9 concurrent jobs are running for this installation. Send the request again once one of the jobs named finishes',
      capacity: { configVersion: 1, running: 4, max: 9, saturated: [{ kind: 'agent', name: 'flash-max', neededBy: 'team', running: 2, max: 2, jobIds: [probe.jobId, waves[0]![1]!.jobId] }] } });
    expect(waves[3]![0]!.capacity).toMatchObject({ running: 5, max: 9, saturated: [{ name: 'kiro-ergo', running: 3, max: 3 }] });
  });

  // The incident: one Mistral probe, then nothing. Its Claude reviewer holds the one worker.
  it('says that the subscription worker is what is full when every cell has a Claude reviewer on it', async () => {
    const run = await publish('claude');
    const probe = (await run(1, ['flash-max']))[0]!;
    expect(probe.disposition).toBe('launched');
    const wave = await run(2, ARMS);
    expect(launched(wave)).toEqual([]);
    const worker = { kind: 'subscription', name: 'managed-55', running: 1, max: 1, jobIds: [probe.jobId] };
    expect(wave.map((r) => [r.reason, r.capacity])).toEqual(ARMS.map((arm) => ['agent_concurrency',
      { configVersion: 1, running: 1, max: 9, saturated: [{ ...worker, neededBy: ADAPTERS[arm] === 'claude' ? 'team' : 'reviewer' }] }]));
    expect(wave.at(-1)!.message).toBe("this team's reviewer runs on the Claude subscription, whose one worker runs one job at a time (1 of 1 running); " +
      'jobs that need Claude run side by side only on an API key (ANTHROPIC_API_KEY). This run is on config version 1. 1 of 9 concurrent jobs are running for this installation. Send the request again once one of the jobs named finishes');
  });

  it('holds only the Claude arms to the worker when the reviewer is not Claude', async () => {
    const run = await publish('vibe');
    await run(1, ['flash-max']);
    const wave = await run(2, ARMS);
    expect(launched(wave)).toEqual(['arm-sonnet', 'arm-flash-max', 'arm-flash-lite', 'arm-kiro-ergo']);
    expect(wave[1]!.capacity!.saturated).toMatchObject([{ kind: 'subscription', neededBy: 'team' }]);
  });

  it("names a reviewer's own limit, which holds every arm it reviews, and every full limit at once", async () => {
    const run = await publish('vibe', 2);
    await run(1, ['flash-max', 'flash-lite']);
    const refused = (await run(2, ['kiro-ergo']))[0]!;
    expect(refused.capacity).toMatchObject({ running: 2, max: 9, saturated: [{ kind: 'agent', name: 'critic', neededBy: 'reviewer', running: 2, max: 2 }] });
    await claudeKey();
    const both = await publish('claude', 1);
    expect((await both(3, ['flash-max']))[0]!.capacity!.saturated).toMatchObject([{ name: 'critic', running: 2, max: 1 }]);
  });

  // Publishing another reviewer reaches new runs only: one refused before it keeps the version its first request pinned.
  it('still refuses a run first sent under a Claude reviewer once another is published, saying its version, and starts a new one', async () => {
    const before = await publish('claude');
    await before(1, ['flash-max']);
    expect(launched(await before(2, ['kiro-ergo']))).toEqual([]);
    const after = await publish('vibe');
    expect((await after(2, ['kiro-ergo']))[0]).toMatchObject({ status: 429, capacity: { configVersion: 1, saturated: [{ kind: 'subscription', neededBy: 'reviewer' }] } });
    expect(launched(await after(3, ['kiro-ergo']))).toEqual(['arm-kiro-ergo']);
  });

  it('frees the worker with its job: the next cell starts, and one more is refused again', async () => {
    const run = await publish('claude');
    const job = (await store.getJob((await run(1, ['flash-max']))[0]!.jobId!))!;
    await store.finishJob(job.jobId, 'succeeded', { at: Date.now() });
    await store.releaseJob(job);
    expect(launched(await run(2, ARMS))).toHaveLength(1);
  });

  it('says how many run when the installation itself is full, naming no limit', async () => {
    await claudeKey();
    const run = await publish('vibe');
    for (const issue of [1, 2, 3]) await run(issue, ARMS);
    expect((await run(4, ['kiro-ergo']))[0]).toMatchObject({ status: 429, reason: 'concurrent_jobs', capacity: { running: 9, max: 9, saturated: [] },
      message: '9 of 9 concurrent jobs are running for this installation: send the request again once one finishes' });
  });
});
