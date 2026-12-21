import { beforeEach, describe, expect, it } from 'vitest';
import { createLauncher, type LaunchDeps, type RunMicrovmInput } from '../jobs/launch.js';
import { createMemoryStore } from '../store/store.js';
import { defaultConsoleConfig, parseConsoleConfig, toTenantSubmission } from '../tenants/console.js';
import { configPrefix } from '../tenants/paths.js';
import { publishTenantConfig } from '../tenants/publish.js';
import { createTeamRunDispatch, type TeamRunResult } from './team-runs.js';

/**
 * Team runs against the concurrency a tenant sets, from console settings to microVMs: the real
 * settings parser, compiler, publish, team run dispatch, launcher and slot reservation, over the
 * memory store (store/dynamo.test.ts has the same reservation over DynamoDB's writes). Only the
 * microVM is stood in for: `running` is what would be running at once.
 */
const ARMS = ['arm-a', 'arm-b', 'arm-c'];

describe('team run concurrency', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let objects: Map<string, string>;
  let quotas: LaunchDeps['quotas'];
  let running: Set<string>;
  let started: RunMicrovmInput[];

  const settings = (over: { maxConcurrent?: number; agents?: Record<string, number> } = {}) => {
    const base = defaultConsoleConfig({ offered: ['claude', 'codex'], login: 'pat' });
    const arms = Object.fromEntries(ARMS.map((a) => [`${a}-agent`, { adapter: 'claude', model: `model-${a}`, enabled: true, ...(over.agents?.[a] ? { maxConcurrent: over.agents[a] } : {}) }]));
    return {
      ...base,
      ...(over.maxConcurrent !== undefined ? { maxConcurrent: over.maxConcurrent } : {}),
      agents: { ...base.agents, ...arms },
      // No workflow uses the arm pools: only team runs do.
      pools: { ...base.pools, ...Object.fromEntries(ARMS.map((a) => [a, { agents: [`${a}-agent`] }])) },
      repositories: { 'acme/web': { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] } },
    };
  };
  const publish = async (raw: unknown) => {
    const parsed = parseConsoleConfig(raw);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    const out = await publishTenantConfig(
      { installationId: 55, submission: toTenantSubmission(parsed.config), platform: { appId: 1 }, repositoryIds: new Map([['acme/web', 9]]), publishedBy: 'pat' },
      { store, putObject: async (key, body) => void objects.set(key, body) },
    );
    if (!out.ok) throw new Error(JSON.stringify(out));
  };
  /** One issue of the benchmark, on these arms. */
  const run = async (runKey: string, teams = ARMS): Promise<TeamRunResult[]> => {
    const launch = createLauncher({
      store, quotas, log: () => {}, retryDelayMs: 1, imageVersion: async () => '3', putEvent: async () => {},
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'arn:in', egressConnectorArn: 'arn:out',
        logGroup: 'logs', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      runMicrovm: async (input) => { started.push(input); running.add(input.clientToken); return { microvmId: `mvm-${started.length}` }; },
    });
    const out = await createTeamRunDispatch({ installationId: 55, store, launch, readConfig: async (id, v) => objects.get(`${configPrefix(id, v)}config.yaml`) ?? null,
      resolveCommit: async () => 'a'.repeat(40), commitAvailable: async () => true, issueOpenWithMarker: async () => true,
    })({ repository: 'acme/web', issue: Number(/\d+/.exec(runKey)![0]), workflow: 'implement', actor: 'pat', teams, runKey });
    if (!('runs' in out)) throw new Error(JSON.stringify(out));
    return out.runs;
  };
  const finish = async (jobId: string) => {
    const job = (await store.getJob(jobId))!;
    await store.finishJob(jobId, 'succeeded', { at: Date.now() });
    await store.releaseJob(job);
    running.delete(jobId);
  };
  const outcomes = (runs: TeamRunResult[]) => runs.map((r) => (r.disposition === 'throttled' ? `${r.status} ${r.reason}` : r.disposition));

  beforeEach(async () => {
    store = createMemoryStore();
    objects = new Map();
    running = new Set();
    started = [];
    quotas = { concurrentJobs: 20, jobsPerDay: 1000, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 20 };
    await store.putTenantWithMember(
      { installationId: 55, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    for (const name of ['ANTHROPIC_API_KEY', 'CODEX_API_KEY']) await store.putAgentKeyMeta(55, { name, updatedAt: 't', updatedBy: 'pat' });
  });

  it('runs three jobs on each of three pools at once under a global 9, refuses the tenth, and starts it when a slot frees', async () => {
    await publish(settings({ maxConcurrent: 9 }));
    const first = [await run('issue-1'), await run('issue-2'), await run('issue-3')];
    expect(first.flat().map((r) => r.disposition)).toEqual(Array(9).fill('launched'));
    expect(running.size).toBe(9);
    expect(outcomes(await run('issue-4'))).toEqual(Array(3).fill('429 concurrent_jobs'));
    expect(running.size).toBe(9);
    // A slot freed on one pool goes to whichever job asks next, on any pool.
    await finish(first[1]![2]!.jobId!);
    expect(outcomes(await run('issue-4'))).toEqual(['launched', '429 concurrent_jobs', '429 concurrent_jobs']);
    expect(running.size).toBe(9);
  });

  it('holds the global limit when requests race', async () => {
    await publish(settings({ maxConcurrent: 9 }));
    const all = (await Promise.all([1, 2, 3, 4, 5].map((n) => run(`issue-${n}`)))).flat();
    expect(all.filter((r) => r.disposition === 'launched')).toHaveLength(9);
    expect(running.size).toBe(9);
  });

  it('drains a whole batch by sending the same requests again, never past the limit and each job once', async () => {
    await publish(settings({ maxConcurrent: 9 }));
    const keys = Array.from({ length: 8 }, (_, i) => `issue-${i + 1}`);
    let rounds = 0;
    for (let done = false; !done; rounds++) {
      expect(rounds).toBeLessThan(20);
      done = true;
      for (const key of keys) {
        const runs = await run(key);
        expect(running.size).toBeLessThanOrEqual(9);
        if (runs.some((r) => r.disposition === 'throttled')) done = false;
      }
      for (const jobId of [...running].slice(0, 5)) await finish(jobId);
    }
    expect(started).toHaveLength(24);
    expect(new Set(started.map((s) => s.clientToken)).size).toBe(24);
  });

  it('holds an agent to its own limit, while other pools go on', async () => {
    await publish(settings({ maxConcurrent: 9, agents: { 'arm-a': 1 } }));
    expect(outcomes(await run('issue-1'))).toEqual(['launched', 'launched', 'launched']);
    const second = await run('issue-2');
    expect(outcomes(second)).toEqual(['429 agent_concurrency', 'launched', 'launched']);
    await finish((await run('issue-1'))[0]!.jobId!);
    expect(outcomes(await run('issue-2'))).toEqual(['launched', 'duplicate', 'duplicate']);
  });

  it('with neither set, runs as many as the quota says, as before: one by default', async () => {
    quotas = { ...quotas, concurrentJobs: 1 };
    await publish(settings());
    const first = await run('issue-1');
    expect(outcomes(first)).toEqual(['launched', '429 concurrent_jobs', '429 concurrent_jobs']);
    await finish(first[0]!.jobId!);
    expect(outcomes(await run('issue-1'))).toEqual(['duplicate', 'launched', '429 concurrent_jobs']);
    expect((await store.getConfigVersion(55, 1))!.dispatch).not.toHaveProperty('concurrency');
    quotas = { ...quotas, concurrentJobs: 3 };
    expect(outcomes(await run('issue-2'))).toEqual(['launched', 'launched', '429 concurrent_jobs']);
  });

  it("never passes the quota an admin gave, whatever the settings say", async () => {
    quotas = { ...quotas, concurrentJobs: 2 };
    await publish(settings({ maxConcurrent: 9 }));
    expect(outcomes(await run('issue-1'))).toEqual(['launched', 'launched', '429 concurrent_jobs']);
  });

  it('follows the active version\'s limits, though the run stays pinned to the version it began on', async () => {
    await publish(settings({ maxConcurrent: 1 }));
    expect(outcomes(await run('issue-1'))).toEqual(['launched', '429 concurrent_jobs', '429 concurrent_jobs']);
    await publish(settings({ maxConcurrent: 9 }));
    const again = await run('issue-1');
    expect(outcomes(again)).toEqual(['duplicate', 'launched', 'launched']);
    expect(await store.getJob(again[1]!.jobId!)).toMatchObject({ configVersion: 1 });
  });
});
