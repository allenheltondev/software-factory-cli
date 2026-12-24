import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { createJobStopper } from '../jobs/stop.js';
import { createStatusService } from '../tenants/status-service.js';
import { createLauncher, type LaunchDeps, type NativeLaunch, type NativeReadiness } from '../jobs/launch.js';
import { createNativeSettingsService } from '../native/settings.js';
import type { NativeMode, NativeModeStore, NativeStore } from '../native/store.js';
import { createMemoryStore } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { nativeBindingOf, subscriptionCheck, teamRunCheck } from '../tenants/readiness-service.js';
import { createTeamRunDispatch, type TeamRunResult } from './team-runs.js';

/**
 * Which credentials admit each cell of a mixed-provider team run: its own team's and its reviewer's,
 * and for Claude the subscription when the workflow is routed to it and no ANTHROPIC_API_KEY is set.
 */
const TEAMS = ['arm-mistral', 'arm-claude', 'arm-kiro'];
const PAGE = 'https://updraft.example/installations/55/subscriptions';
const LABEL = { repositoryId: 9, repository: 'acme/web', label: 'updraft:build' };

describe('team run admission, ANTHROPIC_API_KEY unset', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let started: string[];
  let resolveNative: ReturnType<typeof vi.fn<NonNullable<LaunchDeps['resolveNative']>>>;

  const subscription = (readiness: NativeReadiness, mode: Partial<NativeMode> = { all: true, excluded: [] }): NativeLaunch => ({
    route: { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'gen', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' },
    secret: async () => 'shared-scoped-worker-secret-0123456789',
    mode: async () => ({ enabled: true, revision: 1, routingVersion: 4, ...mode }),
    readiness: async () => readiness,
    retirement: async () => 'idle',
    teamRuns: async () => 'supported',
  });

  const run = async (reviewer: 'vibe' | 'claude' = 'vibe', runKey = 'bench:1'): Promise<TeamRunResult[]> => {
    const published = {
      version: 1, dispatch: { allowedActors: ['pat'] },
      agents: { flash: { adapter: 'vibe' }, sonnet: { adapter: 'claude' }, ergo: { adapter: 'kiro' }, critic: { adapter: reviewer, model: 'critic' } },
      pools: { 'arm-mistral': { agents: ['flash'] }, 'arm-claude': { agents: ['sonnet'] }, 'arm-kiro': { agents: ['ergo'] }, reviewers: { agents: ['critic'] } },
      actions: { build: { prompt: 'prompts/build.md', reviewPrompt: 'prompts/review.md', revisePrompt: 'prompts/revise.md' } },
      repositories: { 'acme/web': { id: 9, review: { pool: 'reviewers' },
        workflows: [{ id: 'build', action: 'build', pool: 'arm-claude', trigger: { event: 'issue.labeled', label: LABEL.label } }] } },
    };
    const version = await store.createConfigVersion(55, { sha256: reviewer, files: ['config.yaml'], publishedAt: '', publishedBy: 's',
      dispatch: dispatchRules(published, { keysFor: () => ['ANTHROPIC_API_KEY'] }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
    const launch = createLauncher({
      store, resolveNative, log: () => {}, retryDelayMs: 1, imageVersion: async () => '3', putEvent: async () => {},
      quotas: { concurrentJobs: 20, jobsPerDay: 1000, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 20 },
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'arn:in', egressConnectorArn: 'arn:out',
        logGroup: 'logs', brokerFunctionName: 'broker', consoleOrigin: 'https://updraft.example', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      runMicrovm: async (input) => { started.push(input.clientToken); return { microvmId: `mvm-${started.length}` }; },
    });
    const out = await createTeamRunDispatch({ installationId: 55, store, launch, readConfig: async () => stringify(published),
      resolveCommit: async () => 'a'.repeat(40), commitAvailable: async () => true, issueOpenWithMarker: async () => true,
    })({ repository: 'acme/web', issue: 12, workflow: 'build', actor: 'pat', teams: TEAMS, runKey });
    if (!('runs' in out)) throw new Error(JSON.stringify(out));
    return out.runs;
  };
  const dispositions = (runs: TeamRunResult[]) => runs.map((r) => r.disposition);

  beforeEach(async () => {
    store = createMemoryStore();
    started = [];
    resolveNative = vi.fn(async () => undefined);
    await store.putTenantWithMember(
      { installationId: 55, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    for (const name of ['CODEX_API_KEY', 'KIRO_API_KEY', 'MISTRAL_API_KEY']) await store.putAgentKeyMeta(55, { name, updatedAt: 't', updatedBy: 'pat' });
  });

  const claudeSubscription = (...args: Parameters<typeof subscription>) => resolveNative.mockResolvedValue(subscription(...args));

  it('stops a subscription trial without blocking the next trial on the same issue and team', async () => {
    claudeSubscription('ready');
    const first = (await run())[1]!;
    expect(first.disposition).toBe('launched');
    const stopper = createJobStopper({
      store, native: { stop: async () => true }, terminateMicrovm: vi.fn(), microvmState: async () => 'TERMINATED', log: () => {},
    });
    expect(await stopper.request(55, first.jobId!, 'pat', 'stalled')).toMatchObject({ state: 'canceled', stop: { paused: [] } });
    expect(await store.getWorkflowPause(55, 9, 12)).toBeNull();
    const second = (await run('vibe', 'bench:2'))[1]!;
    expect(second).toMatchObject({ disposition: 'launched', team: first.team });
    expect(second.jobId).not.toBe(first.jobId);
  });

  it('names a legacy issue pause and admits the same refused trial after an owner resumes it', async () => {
    claudeSubscription('ready');
    await store.pauseWorkflowSubjects(55, 9, { jobId: 'job_oldtrial', at: 1000, by: 'pat', confirmedAt: 2000 }, [12]);
    const refused = (await run('vibe', 'bench:2'))[1]!;
    expect(refused).toMatchObject({ status: 409, reason: 'workflow_paused', workflowId: '9-i12',
      pause: { jobId: 'job_oldtrial', at: 1000, subject: 12 },
      message: expect.stringContaining('resume_workflow with installation_id=55 and workflow_id="9-i12"') });
    expect(refused.jobId).toBeUndefined();
    const service = createStatusService({
      store, agentKeys: { list: vi.fn() },
      github: { installation: vi.fn(), repositories: vi.fn(), member: async () => ({
        tenant: (await store.getTenant(55))!, githubLogin: 'pat',
        summary: { installationId: 55, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' },
      }) },
    });
    const resume = () => service.resumeWorkflow({ sub: 's' }, 55, refused.workflowId!, refused.pause, true);
    expect(await resume()).toMatchObject({ resumed: true, priorState: 'paused' });
    expect(await resume()).toMatchObject({ resumed: false, priorState: 'unpaused' });
    expect(started).toEqual([]);
    expect((await run('vibe', 'bench:2'))[1]).toMatchObject({ disposition: 'launched', team: refused.team });

    // An owner stops again before the caller retries the original lost response.
    const newer = { jobId: 'job_newtrial', at: 3000, by: 'sam', confirmedAt: 4000 };
    await store.pauseWorkflowSubjects(55, 9, newer, [12]);
    await expect(resume()).rejects.toThrow(/newer stop/);
    expect(await store.getWorkflowPause(55, 9, 12)).toMatchObject(newer);
  });

  it('starts the Mistral and Kiro cells and refuses only the Claude one, to reconnect, while its environment is retired', async () => {
    claudeSubscription('environment-retiring');
    const runs = await run();
    expect(dispositions(runs)).toEqual(['launched', 'not_dispatched', 'launched']);
    expect(runs[1]).toMatchObject({ team: 'arm-claude', status: 409, reason: 'reconnect_required', fixUrl: PAGE });
    expect(runs[1]!.message).toBe(`This team runs on the Claude subscription, whose session ended because it was idle for its whole idle limit. Reconnect Claude at ${PAGE}, then send the request again`);
    expect(await store.listRefusals(55, 10)).toEqual([expect.objectContaining({ reason: runs[1]!.message })]);
    // Nothing was kept: once reconnected, the same request starts what was refused.
    claudeSubscription('ready');
    expect(dispositions(await run())).toEqual(['duplicate', 'launched', 'duplicate']);
  });

  it('says to reconnect once the retired session is gone, and to send again while a worker is only starting', async () => {
    claudeSubscription('not-connected');
    expect((await run())[1]).toMatchObject({ status: 409, reason: 'sign_in_required', fixUrl: PAGE, message: expect.stringMatching(/which is not connected\. Reconnect Claude at/) });
    claudeSubscription('worker-starting');
    const starting = (await run())[1]!;
    expect(starting).toMatchObject({ status: 409, reason: 'native_worker_unavailable', message: expect.stringMatching(/not ready yet/) });
    expect(starting).not.toHaveProperty('fixUrl');
  });

  it('says for each state of the session whose move it is, and dispatches again once it is reconnected mid-benchmark', async () => {
    const binding = (readiness: NativeReadiness) => ({ ...subscription(readiness), retirement: async () => 'lifetime', sessionsRemaining: async () => 2 });
    const claudeCell = async (readiness: NativeReadiness, runKey: string): Promise<TeamRunResult> => { resolveNative.mockResolvedValue(binding(readiness)); return (await run('vibe', runKey))[1]!; };
    const started1: TeamRunResult = await claudeCell('ready', 'bench:1');
    expect(started1).toMatchObject({ disposition: 'launched' });
    // One subscription job at a time, whatever the configuration's own limits: the rest are told so.
    const first = started1.jobId;
    expect(await claudeCell('ready', 'bench:2')).toMatchObject({ status: 429, disposition: 'throttled', reason: 'agent_concurrency', message: expect.stringContaining(first!),
      subscription: { provider: 'claude', ownerAction: 'wait', activeJobId: first } });
    // It ends, and then the session reaches its maximum lifetime.
    await store.finishJob(first!, 'succeeded', { at: Date.now() });
    await store.releaseJob((await store.getJob(first!))!);
    expect(await claudeCell('environment-retiring', 'bench:2')).toMatchObject({ status: 409, reason: 'reconnect_required', fixUrl: PAGE,
      subscription: { provider: 'claude', readiness: 'environment-retiring', retirement: 'lifetime', ownerAction: 'reconnect', sessionsRemaining: 2 } });
    // The owner reconnects: the new environment starts, then asks for the sign-in, then is ready.
    expect(await claudeCell('worker-starting', 'bench:2')).toMatchObject({ reason: 'native_worker_unavailable', subscription: { readiness: 'worker-starting', ownerAction: 'wait' } });
    expect(await claudeCell('auth-required', 'bench:2')).toMatchObject({ reason: 'sign_in_required', subscription: { readiness: 'auth-required', ownerAction: 'sign-in' } });
    // The very same request that was refused three times starts now.
    expect(await claudeCell('ready', 'bench:2')).toMatchObject({ disposition: 'launched' });
  });

  it('starts every cell with the subscription connected: the Claude one on it, without the key', async () => {
    claudeSubscription('ready');
    const runs = await run();
    expect(dispositions(runs)).toEqual(['launched', 'launched', 'launched']);
    const [mistral, claude, kiro] = await Promise.all(runs.map((r) => store.getJob(r.jobId!)));
    expect(claude).toMatchObject({ native: { workerId: 'managed-55' }, agentKeys: ['MISTRAL_API_KEY'], pinnedBaseSha: 'a'.repeat(40), teamRun: { team: 'arm-claude' } });
    expect(mistral!.native).toBeUndefined();
    expect(kiro!.native).toBeUndefined();
    expect(started).toEqual([runs[0]!.jobId, runs[2]!.jobId]);
  });

  it('refuses the Claude cell for the key when its workflow is kept on the API key', async () => {
    claudeSubscription('ready', { all: true, excluded: [LABEL] });
    const runs = await run();
    expect(dispositions(runs)).toEqual(['launched', 'missing_key', 'launched']);
    expect(runs[1]).toMatchObject({ status: 409, message: 'ANTHROPIC_API_KEY is not set: add it under Agent keys (this team needs it)' });
  });

  it('refuses the Claude cell for the key with subscription routing off, or none', async () => {
    expect(dispositions(await run())).toEqual(['launched', 'missing_key', 'launched']);
    claudeSubscription('ready', { enabled: false, all: true });
    expect(dispositions(await run('vibe', 'bench:2'))).toEqual(['launched', 'missing_key', 'launched']);
  });

  it('holds every cell when the workflow\'s reviewer is Claude, and says it is the reviewer', async () => {
    const missing = await run('claude');
    expect(dispositions(missing)).toEqual(['missing_key', 'missing_key', 'missing_key']);
    expect(missing.map((r) => /\((.*) needs it\)/.exec(r.message!)![1])).toEqual(["this team's reviewer", 'this team', "this team's reviewer"]);
    claudeSubscription('environment-retiring');
    const retired = await run('claude', 'bench:2');
    expect(retired.map((r) => r.reason)).toEqual(Array(3).fill('reconnect_required'));
    expect(retired[0]!.message).toMatch(/^This team's reviewer runs on the Claude subscription/);
    claudeSubscription('ready');
    const runs = await run('claude', 'bench:3');
    // All three need the one worker, which runs one job at a time: the first has it, with no maxConcurrent set.
    expect(dispositions(runs)).toEqual(['launched', 'throttled', 'throttled']);
    expect(runs.slice(1).map((r) => r.reason)).toEqual(['agent_concurrency', 'agent_concurrency']);
    // Said in the same batch, though no worker has picked the first one up yet.
    expect((await store.getJob(runs[0]!.jobId!))!.microvmId).toBeUndefined();
    for (const r of runs.slice(1)) expect(r.subscription).toEqual({ provider: 'claude', ownerAction: 'wait', activeJobId: runs[0]!.jobId });
    // The coder's own key still goes with the job; Claude's never does.
    expect((await store.getJob(runs[0]!.jobId!))!).toMatchObject({ native: { workerId: 'managed-55' }, agentKeys: ['MISTRAL_API_KEY'] });
  });

  it('runs on the API key when one is set, and never reads the subscription', async () => {
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    claudeSubscription('environment-retiring');
    expect(dispositions(await run())).toEqual(['launched', 'launched', 'launched']);
    expect(started).toHaveLength(3);
    expect(resolveNative).not.toHaveBeenCalled();
  });

  it('refuses the Claude cell on a connected session whose older image cannot run team runs, claiming nothing, and starts it once reconnected', async () => {
    resolveNative.mockResolvedValue({ ...subscription('ready'), teamRuns: async () => 'reconnect' });
    const runs = await run();
    expect(dispositions(runs)).toEqual(['launched', 'not_dispatched', 'launched']);
    expect(runs[1]).toMatchObject({ status: 409, reason: 'reconnect_required', fixUrl: PAGE,
      message: `This team runs on the Claude subscription, whose session is on an older worker image (7) that does not support team runs. Reconnect Claude at ${PAGE}, then send the request again` });
    expect(runs[1]).not.toHaveProperty('jobId');
    claudeSubscription('ready');
    expect(dispositions(await run())).toEqual(['duplicate', 'launched', 'duplicate']);
  });

  // Production, 2026-12-22: reconnected before the first verified image was deployed. Readiness said
  // connected, while every cell, Mistral's and Kiro's too, was refused a bare native_worker_unavailable.
  it('after a reconnect readiness verifies, refuses for the worker image, naming the reviewer that needs it, and readiness says so too', async () => {
    const reconnected = { ...subscription('ready'), teamRuns: async () => 'unsupported' as const };
    resolveNative.mockResolvedValue(reconnected);
    const image = 'which is connected, but its worker image (7) is not verified to run team runs. Neither is the deployed image, so reconnecting now would not help: ' +
      `once a deployment has published a verified one, reconnect Claude at ${PAGE} and send the request again. Or add ANTHROPIC_API_KEY under Agent keys`;
    const all = await run('claude');
    expect(all).toHaveLength(3);
    for (const [i, cell] of all.entries()) {
      expect(cell).toMatchObject({ status: 409, disposition: 'not_dispatched', reason: 'worker_image_unsupported', fixUrl: PAGE,
        message: `${i === 1 ? 'This team' : "This team's reviewer"} runs on the Claude subscription, ${image}` });
      expect(cell).not.toHaveProperty('jobId');
    }
    expect(started).toEqual([]);

    const binding = await nativeBindingOf(reconnected);
    expect(subscriptionCheck(await binding.readiness())).toMatchObject({ state: 'verified' });
    expect(teamRunCheck({ ok: true, value: await binding.teamRuns!() })).toMatchObject({ state: 'failing', required: false, summary: expect.stringMatching(/not verified to run team runs/) });

    // With a reviewer that is not Claude's, the worker holds up its own cell only.
    const own = await run('vibe', 'bench:2');
    expect(dispositions(own)).toEqual(['launched', 'not_dispatched', 'launched']);
    expect(own[1]).toMatchObject({ reason: 'worker_image_unsupported', message: `This team runs on the Claude subscription, ${image}` });

    // The verified image deployed, then reconnected onto: the same run starts.
    resolveNative.mockResolvedValue({ ...reconnected, teamRuns: async () => 'reconnect' });
    expect((await run('claude')).map((r) => r.reason)).toEqual(['reconnect_required', 'reconnect_required', 'reconnect_required']);
    claudeSubscription('ready');
    expect((await run('claude'))[0]).toMatchObject({ disposition: 'launched' });
  });

  it('sends a pinned worker, which no reconnect changes, to Agent keys; a worker that does not say is refused alike', async () => {
    const { teamRuns: _unknown, ...unrecorded } = subscription('ready');
    resolveNative.mockResolvedValue({ ...unrecorded, route: { ...unrecorded.route, workerId: 'pinned' } });
    const keys = 'https://updraft.example/installations/55/keys';
    expect((await run())[1]).toMatchObject({ status: 409, reason: 'worker_image_unsupported', fixUrl: keys, message: expect.stringContaining(`add ANTHROPIC_API_KEY at ${keys}`) });
  });

  it('names the reviewer when the subscription it needs could not be read', async () => {
    resolveNative.mockRejectedValue(new Error('slow down'));
    expect((await run('claude'))[0]).toMatchObject({ reason: 'native_worker_unavailable', message: "This team's reviewer runs on the Claude subscription, which could not be read just now: send the request again shortly" });
  });

  it('keeps a failed read of the subscription to the Claude cell, whichever read it is', async () => {
    const fails = async () => { throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' }); };
    resolveNative.mockImplementation(fails);
    const broken = [undefined, ...(['mode', 'readiness', 'teamRuns', 'secret'] as const).map((read) => ({ ...subscription('ready'), [read]: fails }))];
    for (const [i, binding] of broken.entries()) {
      if (binding) resolveNative.mockResolvedValue(binding);
      const runs = await run('vibe', `bench:${i + 1}`);
      expect(dispositions(runs)).toEqual(['launched', 'not_dispatched', 'launched']);
      expect(runs[1]).toMatchObject({ status: 409, reason: 'native_worker_unavailable', message: expect.stringMatching(/could not be read just now/) });
      expect(runs[1]).not.toHaveProperty('jobId');
    }
    // Nothing was claimed for it: the same run starts it once the read works.
    claudeSubscription('ready');
    expect(dispositions(await run('vibe', `bench:${broken.length}`))).toEqual(['duplicate', 'launched', 'duplicate']);
  });
});

/** Codex on the ChatGPT plan, by the same rule as Claude's: its own routing, once no CODEX_API_KEY is set. */
describe('team run admission, Codex on the ChatGPT plan', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let started: string[];
  let resolveCodex: ReturnType<typeof vi.fn<NonNullable<LaunchDeps['resolveCodex']>>>;
  let resolveNative: ReturnType<typeof vi.fn<NonNullable<LaunchDeps['resolveNative']>>>;
  let notifyRefused: ReturnType<typeof vi.fn<NonNullable<LaunchDeps['notifyRefused']>>>;

  const login = (provider: 'claude' | 'codex', readiness: NativeReadiness = 'ready', over: Partial<NativeLaunch> = {}): NativeLaunch => ({
    route: { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'gen', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' },
    provider,
    secret: async () => 'shared-scoped-worker-secret-0123456789',
    mode: async () => ({ enabled: true, revision: 1, routingVersion: provider === 'codex' ? 9 : 4, ...(provider === 'codex' ? { triggers: [LABEL] } : { all: true, excluded: [] }) }),
    workerMode: async () => ({ enabled: true, revision: 1, routingVersion: 4 }),
    readiness: async () => readiness,
    teamRuns: async () => 'supported',
    ...over,
  });

  /** The asked teams, each reviewed by `reviewer`. */
  const run = async (runKey = 'bench:1', reviewer: 'codex' | 'vibe' = 'codex', teams = ['arm-mistral']): Promise<TeamRunResult[]> => {
    const published = {
      version: 1, dispatch: { allowedActors: ['pat'] },
      agents: { flash: { adapter: 'vibe' }, sonnet: { adapter: 'claude' }, critic: { adapter: reviewer } },
      pools: { 'arm-mistral': { agents: ['flash'] }, 'arm-claude': { agents: ['sonnet'] }, 'bench-reviewers': { agents: ['critic'] } },
      actions: { build: { prompt: 'prompts/build.md', reviewPrompt: 'prompts/review.md', revisePrompt: 'prompts/revise.md' } },
      repositories: { 'acme/web': { id: 9, review: { pool: 'bench-reviewers' },
        workflows: [{ id: 'build', action: 'build', pool: 'arm-claude', trigger: { event: 'issue.labeled', label: LABEL.label } }] } },
    };
    const version = await store.createConfigVersion(55, { sha256: reviewer, files: ['config.yaml'], publishedAt: '', publishedBy: 's',
      dispatch: dispatchRules(published, { keysFor: () => ['ANTHROPIC_API_KEY'] }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
    const launch = createLauncher({
      store, resolveNative, resolveCodex, notifyRefused, log: () => {}, retryDelayMs: 1, imageVersion: async () => '3', putEvent: async () => {},
      quotas: { concurrentJobs: 20, jobsPerDay: 1000, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 20 },
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'arn:in', egressConnectorArn: 'arn:out',
        logGroup: 'logs', brokerFunctionName: 'broker', consoleOrigin: 'https://updraft.example', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      runMicrovm: async (input) => { started.push(input.clientToken); return { microvmId: `mvm-${started.length}` }; },
    });
    const out = await createTeamRunDispatch({ installationId: 55, store, launch, readConfig: async () => stringify(published),
      resolveCommit: async () => 'a'.repeat(40), commitAvailable: async () => true, issueOpenWithMarker: async () => true,
    })({ repository: 'acme/web', issue: 12, workflow: 'build', actor: 'pat', teams, runKey });
    if (!('runs' in out)) throw new Error(JSON.stringify(out));
    return out.runs;
  };

  beforeEach(async () => {
    store = createMemoryStore();
    started = [];
    resolveCodex = vi.fn(async () => login('codex'));
    resolveNative = vi.fn(async () => login('claude'));
    notifyRefused = vi.fn(async () => {});
    await store.putTenantWithMember(
      { installationId: 55, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    await store.putAgentKeyMeta(55, { name: 'MISTRAL_API_KEY', updatedAt: 't', updatedBy: 'pat' });
  });

  it('runs a job reviewed by Codex on the shared worker, on the Codex login only, without CODEX_API_KEY', async () => {
    const [cell] = await run();
    expect(cell).toMatchObject({ disposition: 'launched' });
    expect(await store.getJob(cell!.jobId!)).toMatchObject({ native: { workerId: 'managed-55', logins: ['codex'], codexRoutingVersion: 9 }, agentKeys: ['MISTRAL_API_KEY'] });
    expect(started).toEqual([]);
    expect(resolveNative).not.toHaveBeenCalled();
  });

  it('runs a Claude team reviewed by Codex on both logins', async () => {
    const [cell] = await run('bench:1', 'codex', ['arm-claude']);
    expect(await store.getJob(cell!.jobId!)).toMatchObject({ native: { logins: ['claude', 'codex'] }, agentKeys: [] });
  });

  it('uses a set CODEX_API_KEY instead, and never reads the plan', async () => {
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const [cell] = await run();
    const job = await store.getJob(cell!.jobId!);
    expect(job!.native).toBeUndefined();
    expect([...job!.agentKeys!].sort()).toEqual(['CODEX_API_KEY', 'MISTRAL_API_KEY']);
    expect(resolveCodex).not.toHaveBeenCalled();
  });

  it('never reads the plan for a job that runs no Codex', async () => {
    expect((await run('bench:1', 'vibe'))[0]).toMatchObject({ disposition: 'launched' });
    expect(resolveCodex).not.toHaveBeenCalled();
  });

  it('asks for the sign-in, naming Codex and the reviewer, and starts the same run after it', async () => {
    resolveCodex.mockResolvedValue(login('codex', 'auth-required'));
    expect((await run())[0]).toMatchObject({ status: 409, disposition: 'not_dispatched', reason: 'sign_in_required', fixUrl: PAGE,
      message: `This team's reviewer runs on the Codex subscription, which is signed out. Reconnect Codex at ${PAGE}, then send the request again` });
    // Claude connected does not make up for it, and the message is Codex's.
    expect((await run('bench:2', 'codex', ['arm-claude']))[0]).toMatchObject({ reason: 'sign_in_required', message: expect.stringMatching(/^This team's reviewer runs on the Codex/) });
    resolveCodex.mockResolvedValue(login('codex'));
    expect((await run())[0]).toMatchObject({ disposition: 'launched' });
  });

  it('is refused for the key when its trigger is not chosen for the plan, or Codex routing is off', async () => {
    for (const [i, mode] of [{ enabled: true, triggers: [] }, { enabled: false, triggers: [LABEL] }].entries()) {
      resolveCodex.mockResolvedValue(login('codex', 'ready', { mode: async () => ({ revision: 1, routingVersion: 9, ...mode }) }));
      expect((await run(`bench:${i}`))[0]).toMatchObject({ disposition: 'missing_key', message: "CODEX_API_KEY is not set: add it under Agent keys (this team's reviewer needs it)" });
    }
  });

  // #268 review: the published workflow needs only Claude's key; the team run's reviewer brings Codex.
  it('runs on a trigger chosen on the ChatGPT page though its own workflow runs no Codex', async () => {
    let saved: NativeMode = { enabled: false, revision: 0, routingVersion: 9 };
    resolveCodex.mockImplementation(async () => login('codex', 'ready', { mode: async () => saved }));
    expect((await run())[0]).toMatchObject({ disposition: 'missing_key' });
    const tenant = (await store.getTenant(55))!;
    const settings = createNativeSettingsService({
      provider: 'codex', store,
      github: { member: async () => ({ tenant, summary: { role: 'owner' } }), configContext: async () => ({ tenant, repositories: [{ id: 9 }] }) } as unknown as Parameters<typeof createNativeSettingsService>[0]['github'],
      mode: { snapshot: async () => saved, setEnabled: async (_id: number, _worker: string, enabled: boolean, next: { triggers?: NativeMode['triggers'] }) => {
        saved = { ...saved, enabled, ...(next.triggers ? { triggers: next.triggers } : {}) };
        return true;
      } } as unknown as NativeModeStore,
      workers: { get: async () => null, queued: async () => [] } as unknown as NativeStore,
      managed: { route: async () => login('codex').route, start: async () => {}, sessions: { get: async () => undefined }, grant: () => undefined },
    });
    const caller = { sub: 's' } as Parameters<typeof settings.view>[0];
    const { availableTriggers: offered } = await settings.view(caller, 55) as { availableTriggers: (typeof LABEL)[] };
    expect(offered).toEqual([LABEL]);
    expect(await settings.update(caller, 55, true, offered)).toMatchObject({ enabled: true, triggers: [LABEL], teamRunsOnly: [LABEL] });
    expect(saved.triggers).toEqual([{ ...LABEL, teamRunsOnly: true }]);
    const [cell] = await run();
    expect(await store.getJob(cell!.jobId!)).toMatchObject({ native: { logins: ['codex'] }, agentKeys: ['MISTRAL_API_KEY'] });
  });

  it('names every key when the worker image cannot run team runs', async () => {
    const old = { teamRuns: async () => 'unsupported' as const };
    resolveCodex.mockResolvedValue(login('codex', 'ready', old));
    expect((await run())[0]).toMatchObject({ reason: 'worker_image_unsupported', message: expect.stringMatching(/^This team's reviewer runs on the Codex .*Or add CODEX_API_KEY under Agent keys$/) });
    resolveNative.mockResolvedValue(login('claude', 'ready', old));
    expect((await run('bench:2', 'codex', ['arm-claude']))[0]).toMatchObject({ reason: 'worker_image_unsupported', message: expect.stringMatching(/^This team runs .*Or add ANTHROPIC_API_KEY and CODEX_API_KEY under Agent keys$/) });
  });

  it('is refused, with no comment on the issue, on an image that cannot run Codex', async () => {
    resolveCodex.mockResolvedValue(login('codex', 'ready', { unavailable: 'No Codex on this image.' }));
    expect((await run())[0]).toMatchObject({ status: 409, reason: 'worker_image_unsupported', message: 'No Codex on this image.' });
    expect(notifyRefused).not.toHaveBeenCalled();
    expect(await store.listRefusals(55, 10)).toEqual([expect.objectContaining({ reason: 'No Codex on this image.' })]);
  });

  it('is refused, never moved to a key, when any read of the plan fails', async () => {
    const fails = async () => { throw new Error('slow down'); };
    resolveCodex.mockImplementation(fails);
    for (const [i, read] of ([undefined, 'mode', 'workerMode', 'readiness', 'teamRuns', 'secret'] as const).entries()) {
      if (read) resolveCodex.mockResolvedValue(login('codex', 'ready', { [read]: fails }));
      const [cell] = await run(`bench:${i}`);
      expect(cell, read).toMatchObject({ reason: 'native_worker_unavailable', message: "This team's reviewer runs on the Codex subscription, which could not be read just now: send the request again shortly" });
      expect(cell).not.toHaveProperty('jobId');
    }
    expect(started).toEqual([]);
  });
});
