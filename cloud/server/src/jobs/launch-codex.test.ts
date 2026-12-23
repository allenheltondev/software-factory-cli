import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jobAgentKeys } from '../broker/broker.js';
import { waitingId } from '../native/sessions.js';
import { createMemoryStore, type Tenant } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { createMemoryWorkflowStore } from '../workflows/store.js';
import { createWorkflowRecorder } from '../workflows/recorder.js';
import { deliveryFromLaunch } from './deliveries.js';
import { refusalComment, refusalMarker } from './notices.js';
import { createLauncher, signInWait, waitingComment, type LaunchDeps, type LaunchRequest, type NativeLaunch, type NativeReadiness } from './launch.js';

// Codex on a ChatGPT plan is a login of the installation's shared session
// (docs/shared-subscription-worker.md): decided on its own, beside Claude's; a job either takes runs
// on the shared worker, on the logins that took it, and is never handed those providers' keys.

const NOW = Date.now();
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root';
const trigger = { repositoryId: 9, repository: 'acme/web', label: 'updraft' };
const tenant: Tenant = { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '2026-11-19T00:00:00.000Z', createdBy: 's' };

/** One login of the shared session: the same route, its own routing (Codex's routing version 9) and its own readiness. */
function binding(provider: 'claude' | 'codex', opts: { enabled?: boolean; triggers?: typeof trigger[]; readiness?: NativeReadiness } = {}): NativeLaunch {
  return {
    route: { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'shared-gen', controlSecretArn: SECRET_ARN },
    provider,
    secret: async () => 'shared-scoped-worker-secret-0123456789',
    mode: async () => ({ enabled: opts.enabled ?? true, revision: 1, routingVersion: provider === 'codex' ? 9 : 4, triggers: opts.triggers ?? [trigger] }),
    // The worker's own row, which fences the enqueue: Claude's routing row on `managed-55`.
    workerMode: async () => ({ enabled: true, revision: 1, routingVersion: 4 }),
    readiness: vi.fn(async () => opts.readiness ?? 'ready'),
  };
}

describe('Codex subscription routing', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let deps: LaunchDeps;
  const request = (deliveryId = 'delivery-1', overrides: Partial<LaunchRequest> = {}): LaunchRequest => {
    const payload = { action: 'labeled', issue: { number: 12 }, label: { name: 'updraft' }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } };
    return { installationId: 55, deliveryId, body: JSON.stringify(payload), payload, ...overrides };
  };
  async function publish(keys: string[]) {
    const version = await store.createConfigVersion(55, { sha256: keys.join(), files: [], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, { keysFor: () => keys }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
  }
  const runs: unknown[] = [];

  beforeEach(async () => {
    store = createMemoryStore();
    runs.length = 0;
    await store.putTenantWithMember(tenant, { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
    deps = {
      store,
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'in', egressConnectorArn: 'out',
        logGroup: 'lg', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      imageVersion: async () => '3',
      putEvent: async () => {},
      runMicrovm: async (input) => { runs.push(input); return { microvmId: 'mvm-api' }; },
      quotas: { concurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 10 },
      now: () => NOW,
      log: () => {},
      retryDelayMs: 1,
    };
  });

  it('ignores a pick for team runs only in ordinary work: its issues, and pull requests whose job is no longer kept (#268)', async () => {
    const version = await store.createConfigVersion(55, { sha256: 'loop', files: [], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, review: true, revise: true, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, { keysFor: () => ['CODEX_API_KEY'] }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const payload = { action: 'submitted', review: { state: 'changes_requested' }, pull_request: { number: 40, head: { ref: 'updraft/issue-12-job_abc' } }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } };
    const orphan = (deliveryId: string) => ({ installationId: 55, deliveryId, eventName: 'pull_request_review', body: JSON.stringify(payload), payload }) as LaunchRequest;
    // An ordinary pick may have started it on the plan: refused, never moved to the key.
    deps.resolveCodex = async () => binding('codex');
    expect(await createLauncher(deps)(orphan('pr-1'))).toMatchObject({ disposition: 'not_dispatched', reason: 'native_workflow_unknown' });
    deps.resolveCodex = async () => binding('codex', { triggers: [{ ...trigger, teamRunsOnly: true as const }] as never });
    expect(await createLauncher(deps)(orphan('pr-2'))).toMatchObject({ disposition: 'launched' });
    const issue = await createLauncher(deps)(request());
    expect(issue).toMatchObject({ disposition: 'launched' });
    expect((await store.getJob(issue.jobId!))!).toMatchObject({ agentKeys: ['CODEX_API_KEY'] });
    expect((await store.getJob(issue.jobId!))!.native).toBeUndefined();
  });

  it('runs a Codex workflow on the shared session with no Codex key set, and hands the job no CODEX_API_KEY', async () => {
    await publish(['CODEX_API_KEY', 'KIRO_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'KIRO_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => binding('codex');
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ status: 202, disposition: 'launched', jobId: waitingId(55, 'delivery-1') });
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native).toEqual({ workerId: 'managed-55', generation: 'shared-gen', routingVersion: 4, logins: ['codex'], codexRoutingVersion: 9 });
    expect(job.agentKeys).toEqual(['KIRO_API_KEY']);
    expect(jobAgentKeys(job)).toEqual(['KIRO_API_KEY']);
    expect(runs).toEqual([]);
  });

  it('runs a workflow both subscriptions take as one job on both logins, with neither key set', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    const codex = binding('codex');
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => codex;
    const launch = createLauncher(deps);
    const result = await launch(request());
    expect(result).toMatchObject({ disposition: 'launched', jobId: waitingId(55, 'delivery-1') });
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native).toMatchObject({ workerId: 'managed-55', logins: ['claude', 'codex'], routingVersion: 4, codexRoutingVersion: 9 });
    // Implement on one subscription, review on the other: neither key is handed to the job.
    expect(jobAgentKeys(job)).toEqual([]);
    expect(codex.readiness).toHaveBeenCalled();
    // A redelivery of the same label event starts nothing more.
    expect(await launch(request())).toMatchObject({ disposition: 'duplicate' });
    expect((await store.listActiveJobs()).map((j) => j.jobId)).toEqual([result.jobId]);
    expect(runs).toEqual([]);
  });

  it('routes a Codex-only workflow to the Codex login even where Claude\'s routing lists the same trigger', async () => {
    await publish(['CODEX_API_KEY']);
    const claude = binding('claude');
    deps.resolveNative = async () => claude;
    deps.resolveCodex = async () => binding('codex');
    const result = await createLauncher(deps)(request());
    expect((await store.getJob(result.jobId!))!.native).toMatchObject({ workerId: 'managed-55', logins: ['codex'] });
    expect(claude.readiness).not.toHaveBeenCalled();
  });

  it('runs a Claude job on the shared session while its Codex login is signed out, and keeps the Codex reviewer BYOK where Codex is not chosen', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const codex = binding('codex', { triggers: [{ ...trigger, label: 'other' }], readiness: 'auth-required' });
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => codex;
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ disposition: 'launched' });
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native?.workerId).toBe('managed-55');
    expect(job.native).not.toHaveProperty('logins');
    expect(jobAgentKeys(job)).toEqual(['CODEX_API_KEY']);
    expect(codex.readiness).not.toHaveBeenCalled();
  });

  it('waits only for the login missing, and says so: Codex signed out on a job that needs both', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    const claude = binding('claude');
    deps.resolveNative = async () => claude;
    deps.resolveCodex = async () => binding('codex', { readiness: 'auth-required' });
    deps.waitForClaude = vi.fn(async () => waitingId(55, 'delivery-1'));
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ reason: 'native_waiting_for_sign_in', provider: 'codex', jobId: waitingId(55, 'delivery-1') });
    expect(deps.waitForClaude).toHaveBeenCalledWith(expect.anything(), 'acme/web', 9, 12, 'auth-required', undefined, 'codex', ['claude', 'codex']);
    expect(claude.readiness).toHaveBeenCalled();
    expect(await store.listActiveJobs()).toEqual([]);
  });

  it('keeps the API-key path when Codex routing is off or the trigger is not chosen, and never falls to Claude', async () => {
    await publish(['CODEX_API_KEY']);
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => binding('codex', { enabled: false });
    expect(await createLauncher(deps)(request('off-1'))).toMatchObject({ reason: 'missing_key' });
    deps.resolveCodex = async () => binding('codex', { triggers: [{ ...trigger, label: 'other' }] });
    expect(await createLauncher(deps)(request('off-2'))).toMatchObject({ reason: 'missing_key' });
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const result = await createLauncher(deps)(request('off-3'));
    expect(result).toMatchObject({ disposition: 'launched' });
    expect((await store.getJob(result.jobId!))!.native).toBeUndefined();
    expect((await store.getJob(result.jobId!))!.agentKeys).toEqual(['CODEX_API_KEY']);
    expect(runs).toHaveLength(1);
  });

  it('never moves work pinned to the Claude login onto Codex, nor Codex work onto Claude', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    deps.resolveNative = async () => binding('claude', { enabled: false });
    deps.resolveCodex = async () => binding('codex');
    expect(await createLauncher(deps)(request('retry-claude', { retryRuntime: { workerId: 'managed-55' } })))
      .toMatchObject({ reason: 'native_mode_disabled' });
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => binding('codex', { enabled: false });
    expect(await createLauncher(deps)(request('retry-codex', { retryRuntime: { workerId: 'managed-codex-55' } })))
      .toMatchObject({ reason: 'native_mode_disabled' });
    expect(await createLauncher(deps)(request('retry-both', { retryRuntime: { workerId: 'managed-55', logins: ['claude', 'codex'] } })))
      .toMatchObject({ reason: 'native_mode_disabled' });
    expect(await store.listActiveJobs()).toEqual([]);
  });

  it('moves work pinned to a Codex-only session from before onto the shared session, on Codex\'s login only', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    deps.resolveNative = async () => binding('claude', { enabled: false });
    deps.resolveCodex = async () => binding('codex');
    const result = await createLauncher(deps)(request('retry-old', { retryRuntime: { workerId: 'managed-codex-55' } }));
    expect(result).toMatchObject({ disposition: 'launched' });
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native).toMatchObject({ workerId: 'managed-55', logins: ['codex'] });
    // Its Claude implementer (on the API key: it never ran on Claude's subscription) keeps its key.
    expect(job.agentKeys).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('parks a Codex job for a ChatGPT sign-in with Codex\'s words, and a redelivery finds that wait', async () => {
    await publish(['CODEX_API_KEY']);
    const id = waitingId(55, 'delivery-1');
    let parked = false;
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => binding('codex', { readiness: 'not-connected' });
    deps.waitForClaude = vi.fn(async () => { parked = true; return id; });
    // Parked on the shared session's waits (Claude's keys).
    deps.parkedClaude = vi.fn(async (_req: LaunchRequest, provider?: string) => (parked && provider === undefined ? id : undefined));
    const workflows = createMemoryWorkflowStore();
    deps.workflows = createWorkflowRecorder({ store: workflows, log: () => {} });
    const launch = createLauncher(deps);
    expect(await launch(request())).toMatchObject({ reason: 'native_waiting_for_sign_in', message: 'Waiting for Codex to be signed in with ChatGPT', jobId: id });
    expect(deps.waitForClaude).toHaveBeenCalledWith(expect.anything(), 'acme/web', 9, 12, 'not-connected', undefined, 'codex', ['codex']);
    expect(await workflows.getWorkflow(55, '9-i12')).toMatchObject({ stage: 'awaiting-sign-in', message: 'The job waits for Codex to be signed in with ChatGPT before it can start.' });
    // The shared wait is looked up exactly as Claude's was (no provider argument), and keeps Codex's words.
    expect(await launch(request())).toMatchObject({ reason: 'native_waiting_for_sign_in', jobId: id, provider: 'codex', message: 'Open the Codex sign-in request for this delivery' });
    expect(deps.parkedClaude).toHaveBeenCalledWith(expect.anything());
    expect(deps.waitForClaude).toHaveBeenCalledOnce();
  });

  it('leaves Claude\'s dispatch unchanged when a Codex session is deployed but chose nothing', async () => {
    await publish(['ANTHROPIC_API_KEY']);
    deps.resolveNative = async () => binding('claude', { readiness: 'auth-required' });
    deps.resolveCodex = async () => binding('codex', { triggers: [] });
    deps.waitForClaude = vi.fn(async () => 'job_waiting000000000');
    expect(await createLauncher(deps)(request())).toMatchObject({ reason: 'native_waiting_for_sign_in', message: 'Waiting for Claude subscription sign-in' });
    expect(deps.waitForClaude).toHaveBeenCalledWith(expect.anything(), 'acme/web', 9, 12, 'auth-required', undefined);
  });

  // A queued or parked job keeps the exact subscriptions it was queued or parked for: one worker
  // holds both logins, so its route no longer says how it is billed (#219 review).
  describe('a job keeps the subscriptions it waited for', () => {
    async function withFallbackKeys() {
      await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
      // Both API keys saved: a job moved off a subscription would have one to fall back to.
      await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'pat' });
      await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    }

    it('refuses a job queued for both logins once Codex is turned off, never using the Codex API key', async () => {
      await withFallbackKeys();
      deps.resolveNative = async () => binding('claude');
      deps.resolveCodex = async () => binding('codex', { enabled: false });
      const result = await createLauncher(deps)(request('delivery-q1', { queued: { route: 'managed-55', logins: ['claude', 'codex'] } }));
      expect(result).toMatchObject({ disposition: 'not_dispatched', reason: 'route_changed' });
      expect(await store.listActiveJobs()).toEqual([]);
      expect(runs).toEqual([]);
    });

    it('refuses a job queued for Claude alone once Codex takes it too, never moving its Codex agent onto the subscription', async () => {
      await withFallbackKeys();
      deps.resolveNative = async () => binding('claude');
      deps.resolveCodex = async () => binding('codex');
      const result = await createLauncher(deps)(request('delivery-q2', { queued: { route: 'managed-55', logins: ['claude'] } }));
      expect(result).toMatchObject({ disposition: 'not_dispatched', reason: 'route_changed' });
      expect(runs).toEqual([]);
    });

    it('admits a job whose logins are unchanged', async () => {
      await withFallbackKeys();
      deps.resolveNative = async () => binding('claude');
      deps.resolveCodex = async () => binding('codex');
      const result = await createLauncher(deps)(request('delivery-q3', { queued: { route: 'managed-55', logins: ['codex', 'claude'] } }));
      expect(result).toMatchObject({ disposition: 'launched' });
      expect((await store.getJob(result.jobId!))!.native).toMatchObject({ logins: ['claude', 'codex'] });
    });

    it("reads an entry queued before the shared session as its route's one provider", async () => {
      await withFallbackKeys();
      deps.resolveNative = async () => binding('claude');
      deps.resolveCodex = async () => binding('codex', { enabled: false });
      expect(await createLauncher(deps)(request('delivery-q4', { queued: { route: 'managed-55' } }))).toMatchObject({ disposition: 'launched' });
      deps.resolveNative = async () => binding('claude', { enabled: false });
      deps.resolveCodex = async () => binding('codex');
      const codex = await createLauncher(deps)(request('delivery-q5', { queued: { route: 'managed-codex-55' } }));
      expect(codex).toMatchObject({ disposition: 'launched' });
      expect((await store.getJob(codex.jobId!))!.native).toMatchObject({ workerId: 'managed-55', logins: ['codex'] });
      // ...and refuses it where the route now takes another provider as well.
      deps.resolveNative = async () => binding('claude');
      expect(await createLauncher(deps)(request('delivery-q6', { queued: { route: 'managed-codex-55' } }))).toMatchObject({ disposition: 'not_dispatched', reason: 'route_changed' });
    });

    it('refuses a sign-in resume whose logins changed while it waited, and resumes an unchanged one', async () => {
      await withFallbackKeys();
      deps.resolveNative = async () => binding('claude');
      deps.resolveCodex = async () => binding('codex', { enabled: false });
      const launch = createLauncher(deps);
      expect(await launch(request('delivery-r1', { resumeClaude: true, resumeLogins: ['claude', 'codex'], jobId: waitingId(55, 'delivery-r1') })))
        .toMatchObject({ disposition: 'not_dispatched', reason: 'route_changed' });
      expect(runs).toEqual([]);
      deps.resolveNative = async () => binding('claude', { enabled: false });
      deps.resolveCodex = async () => binding('codex');
      // A Codex wait from before the shared session resumes as Codex's alone.
      const resumed = await createLauncher(deps)(request('delivery-r2', { resumeClaude: true, resumeLogins: ['codex'], jobId: waitingId(55, 'delivery-r2', 'codex') }));
      expect(resumed).toMatchObject({ disposition: 'launched' });
      expect((await store.getJob(resumed.jobId!))!.native).toMatchObject({ logins: ['codex'] });
    });
  });
});

describe('per-provider waiting words', () => {
  const link = 'https://console.example/installations/55/codex?request=job_x';
  it('asks for a ChatGPT sign-in on a Codex wait, and keeps Claude\'s sentence as it was', () => {
    expect(waitingComment(link, 'not-connected', undefined, 'codex'))
      .toBe(`Codex needs you to sign in with ChatGPT before this job can start: [sign in from Updraft](${link}) and it starts on its own.`);
    expect(waitingComment(link, 'environment-retiring', 'idle', 'codex'))
      .toBe(`Codex needs you to sign in with ChatGPT again because the previous Codex session ended (it was idle for its whole idle limit): [sign in from Updraft](${link}) and this job starts on its own.`);
    expect(waitingComment(link, 'worker-starting', undefined, 'codex')).toBeUndefined();
    expect(waitingComment('L', 'auth-required')).toBe('Claude needs you to sign in before this job can start: [sign in from Updraft](L) and it starts on its own.');
  });
  it('asks for both logins when a job on both needs a new session, and only the lapsed one otherwise', () => {
    expect(waitingComment('L', 'not-connected', undefined, 'claude', ['claude', 'codex']))
      .toBe('This job uses your Claude and ChatGPT subscriptions: [sign in to both from Updraft](L) and it starts on its own.');
    expect(waitingComment('L', 'environment-retiring', 'idle', 'claude', ['claude', 'codex'])).toContain('the previous session ended (it was idle for its whole idle limit)');
    expect(waitingComment('L', 'expired', undefined, 'codex', ['claude', 'codex'])).toMatch(/^Codex needs you to sign in with ChatGPT/);
  });
  it('gives the timeline Codex codes and next steps', () => {
    expect(signInWait('reconnect', { readiness: 'environment-retiring', retirement: 'lifetime' }, 'codex')).toMatchObject({
      reason: 'reconnect_required', code: 'codex_session_lifetime', nextAction: expect.stringContaining('Subscriptions page'),
    });
    expect(signInWait('sign-in', { readiness: 'expired' }, 'codex')).toMatchObject({ code: 'codex_expired' });
    expect(signInWait('sign-in', { readiness: 'expired' })).toMatchObject({ code: 'claude_expired', message: 'The job waits for a Claude subscription sign-in before it can start.' });
  });
});

describe('subscription key scoping', () => {
  it('drops the keys of the logins a job runs on, and only those', () => {
    const keys = ['ANTHROPIC_API_KEY', 'CODEX_API_KEY', 'KIRO_API_KEY'];
    expect(jobAgentKeys({ native: { workerId: 'managed-55' }, agentKeys: keys })).toEqual(['CODEX_API_KEY', 'KIRO_API_KEY']);
    expect(jobAgentKeys({ native: { workerId: 'managed-codex-55' }, agentKeys: keys })).toEqual(['ANTHROPIC_API_KEY', 'KIRO_API_KEY']);
    // A pinned worker is Claude's, as before; a native job without recorded keys gets none.
    expect(jobAgentKeys({ native: { workerId: 'worker-1' }, agentKeys: keys })).toEqual(['CODEX_API_KEY', 'KIRO_API_KEY']);
    expect(jobAgentKeys({ native: { workerId: 'managed-codex-55' } })).toEqual([]);
    // A shared session's job: its recorded logins.
    expect(jobAgentKeys({ native: { workerId: 'managed-55', logins: ['codex'] }, agentKeys: keys })).toEqual(['ANTHROPIC_API_KEY', 'KIRO_API_KEY']);
    expect(jobAgentKeys({ native: { workerId: 'managed-55', logins: ['claude', 'codex'] }, agentKeys: keys })).toEqual(['KIRO_API_KEY']);
  });
});

describe('Codex routing failures and explicit providers', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let deps: LaunchDeps;
  const request = (deliveryId = 'delivery-1', overrides: Partial<LaunchRequest> = {}): LaunchRequest => {
    const payload = { action: 'labeled', issue: { number: 12 }, label: { name: 'updraft' }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } };
    return { installationId: 55, deliveryId, body: JSON.stringify(payload), payload, ...overrides };
  };
  async function publish(keys: string[]) {
    const version = await store.createConfigVersion(55, { sha256: keys.join(), files: [], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, { keysFor: () => keys }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
  }
  const logs: Record<string, unknown>[] = [];
  beforeEach(async () => {
    store = createMemoryStore();
    logs.length = 0;
    await store.putTenantWithMember(tenant, { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
    deps = {
      store,
      settings: { region: 'us-east-1', bucket: 'b', imageArn: 'arn:image', executionRoleArn: 'arn:role', ingressConnectorArn: 'in', egressConnectorArn: 'out',
        logGroup: 'lg', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 },
      imageVersion: async () => '3', putEvent: async () => {}, runMicrovm: async () => ({ microvmId: 'mvm-api' }),
      quotas: { concurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000, platformConcurrentJobs: 10 },
      now: () => NOW, log: (entry) => logs.push(entry), retryDelayMs: 1,
    };
  });

  const throttled = () => Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
  const review = (deliveryId: string, number = 40) => {
    const payload = { action: 'submitted', review: { state: 'changes_requested' }, pull_request: { number, head: { ref: `updraft/issue-12-job_abc${number}` } }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } };
    return { installationId: 55, deliveryId, eventName: 'pull_request_review', body: JSON.stringify(payload), payload } as LaunchRequest;
  };
  async function publishWithReview(keys: string[]) {
    const version = await store.createConfigVersion(55, { sha256: `r${keys.join()}`, files: [], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, review: true, revise: true, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, { keysFor: () => keys }) });
    await store.markConfigReady(55, version as number);
    await store.activateConfig(55, version as number);
  }

  it('never runs a Codex-keyed issue on the API key while Codex routing cannot be read: it fails retryably', async () => {
    await publish(['CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => { throw throttled(); };
    await expect(createLauncher(deps)(request('codex-1'))).rejects.toThrow('throttled');
    // A mode read that fails is the same.
    deps.resolveCodex = async () => ({ ...binding('codex'), mode: async () => { throw throttled(); } });
    await expect(createLauncher(deps)(request('codex-2'))).rejects.toThrow('throttled');
    expect(await store.listActiveJobs()).toEqual([]);
    expect(logs).toContainEqual(expect.objectContaining({ warning: 'codex routing unavailable', name: 'ProvisionedThroughputExceededException' }));
    // Nothing was claimed: the redelivery, once Codex routing reads again, starts it on Codex.
    deps.resolveCodex = async () => binding('codex');
    const result = await createLauncher(deps)(request('codex-1'));
    expect((await store.getJob(result.jobId!))!.native).toMatchObject({ workerId: 'managed-55', logins: ['codex'] });
  });

  it('keeps Claude work, and workflows that never need Codex\'s key, going while Codex routing cannot be read', async () => {
    await publish(['ANTHROPIC_API_KEY']);
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => { throw throttled(); };
    const claude = await createLauncher(deps)(request('claude-1'));
    expect((await store.getJob(claude.jobId!))!.native?.workerId).toBe('managed-55');
    // A Claude workflow with a Codex reviewer may also be on the ChatGPT plan: Codex is decided on
    // its own, so it waits for Codex's routing rather than run the reviewer on its key.
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    await expect(createLauncher(deps)(request('both-1'))).rejects.toThrow('throttled');
    // A Kiro-only workflow runs on its own key as before.
    await publish(['KIRO_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'KIRO_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const kiro = await createLauncher(deps)(request('kiro-1'));
    expect(kiro).toMatchObject({ disposition: 'launched' });
    expect((await store.getJob(kiro.jobId!))!.native).toBeUndefined();
  });

  it('fails a pull request event whose origin is unknown while Codex routing cannot be read, never handing it every key', async () => {
    await publishWithReview(['CODEX_API_KEY']);
    deps.resolveCodex = async () => { throw throttled(); };
    await expect(createLauncher(deps)(review('review-1'))).rejects.toThrow('throttled');
    expect(await store.listActiveJobs()).toEqual([]);
    // Known to be an API-key job's: it goes on.
    deps.resolveCodex = async () => binding('codex', { triggers: [] });
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const origin = await createLauncher(deps)(request('issue-1'));
    expect((await store.getJob(origin.jobId!))!.native).toBeUndefined();
    await store.finishJob(origin.jobId!, 'succeeded', { at: NOW, detail: { prNumber: 40, prUrl: 'https://github.com/acme/web/pull/40' } });
    deps.resolveCodex = async () => { throw throttled(); };
    expect(await createLauncher(deps)(review('review-2'))).toMatchObject({ disposition: 'launched' });
  });

  it('refuses a Codex-selected trigger as unavailable on an image without Codex, with one notice, never the API key', async () => {
    await publish(['CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    const codex = { ...binding('codex'), unavailable: "this deployment's worker image does not support Codex yet" };
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => codex;
    deps.waitForClaude = vi.fn();
    const notices: unknown[] = [];
    deps.notifyRefused = async (n) => { notices.push(n); };
    const reserve = vi.spyOn(store, 'reserveJob');
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ disposition: 'not_dispatched', reason: 'native_worker_unavailable', message: expect.stringContaining('does not support Codex yet') });
    expect(notices).toEqual([expect.objectContaining({ kind: 'codex_unsupported', number: 12, pullRequest: false, missing: [] })]);
    expect(codex.readiness).not.toHaveBeenCalled();
    expect(deps.waitForClaude).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(await store.listActiveJobs()).toEqual([]);
    // A workflow that is not on the ChatGPT plan is unaffected.
    deps.resolveCodex = async () => ({ ...codex, mode: async () => ({ enabled: true, revision: 1, triggers: [{ ...trigger, label: 'other' }] }) });
    const byok = await createLauncher(deps)(request('byok-1'));
    expect(byok).toMatchObject({ disposition: 'launched' });
    expect((await store.getJob(byok.jobId!))!.native).toBeUndefined();
  });

  it('fails work pinned to the Codex worker retryably when Codex routing cannot be read, never rerouting it', async () => {
    await publish(['CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => { throw new Error('unavailable'); };
    await expect(createLauncher(deps)(request('pinned', { retryRuntime: { workerId: 'managed-codex-55' } }))).rejects.toThrow('unavailable');
    expect(await store.listActiveJobs()).toEqual([]);
  });

  it('names Codex explicitly on a wait\'s result and workflow, and on the redelivery that finds it', async () => {
    await publish(['CODEX_API_KEY']);
    const id = waitingId(55, 'delivery-1');
    let parked = false;
    deps.resolveNative = async () => binding('claude');
    deps.resolveCodex = async () => binding('codex', { readiness: 'auth-required' });
    deps.waitForClaude = vi.fn(async () => { parked = true; return id; });
    deps.parkedClaude = vi.fn(async (_req: LaunchRequest, provider?: string) => (parked && provider === undefined ? id : undefined));
    const workflows = createMemoryWorkflowStore();
    deps.workflows = createWorkflowRecorder({ store: workflows, log: () => {} });
    const launch = createLauncher(deps);
    expect(await launch(request())).toMatchObject({ reason: 'native_waiting_for_sign_in', provider: 'codex' });
    expect(await workflows.getWorkflow(55, '9-i12')).toMatchObject({ stage: 'awaiting-sign-in', signInProvider: 'codex' });
    expect(await launch(request())).toMatchObject({ reason: 'native_waiting_for_sign_in', provider: 'codex', jobId: id });
    expect(deliveryFromLaunch({ at: 't', deliveryId: 'd', event: 'issues' }, await launch(request()))).toMatchObject({ reason: 'native_waiting_for_sign_in', jobId: id, provider: 'codex' });
  });

  it('records a Claude wait exactly as before: no provider anywhere', async () => {
    await publish(['ANTHROPIC_API_KEY']);
    deps.resolveNative = async () => binding('claude', { readiness: 'auth-required' });
    deps.waitForClaude = vi.fn(async () => 'job_waiting000000000');
    const workflows = createMemoryWorkflowStore();
    deps.workflows = createWorkflowRecorder({ store: workflows, log: () => {} });
    const result = await createLauncher(deps)(request());
    expect(result).not.toHaveProperty('provider');
    expect(deliveryFromLaunch({ at: 't', deliveryId: 'd', event: 'issues' }, result)).not.toHaveProperty('provider');
    expect(await workflows.getWorkflow(55, '9-i12')).not.toHaveProperty('signInProvider');
  });
});

describe('the image-unsupported notice', () => {
  it('says the image cannot run Codex yet and that no API key was used, once per version', () => {
    const n = { installationId: 55, repository: 'acme/web', repositoryId: 9, number: 12, pullRequest: false, message: 'x', missing: [], configVersion: 3, kind: 'codex_unsupported' as const };
    expect(refusalComment(n)).toContain("this deployment's subscription worker image does not support Codex yet. It was not run on an API key.");
    expect(refusalMarker(n)).toBe('<!-- updraft-refused: codex_unsupported v3 -->');
    expect(refusalMarker({ ...n, kind: undefined, missing: ['CODEX_API_KEY'] })).toBe('<!-- updraft-refused: missing_key v3 CODEX_API_KEY -->');
  });
});
