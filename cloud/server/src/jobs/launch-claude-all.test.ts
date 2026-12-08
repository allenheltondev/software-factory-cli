import { beforeEach, describe, expect, it, vi } from 'vitest';
import { waitingId } from '../native/sessions.js';
import { createMemoryStore, type Tenant } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { createLauncher, type LaunchDeps, type LaunchRequest, type NativeLaunch, type NativeReadiness } from './launch.js';

// Claude's subscription for every Claude workflow (`all`): choosing the subscription is the whole
// setup. Each workflow that needs the Anthropic key runs on it, including one published after the
// choice, except those kept on the API key and those put on the ChatGPT plan.

const NOW = Date.now();
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root';
const trigger = { repositoryId: 9, repository: 'acme/web', label: 'updraft' };
const tenant: Tenant = { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '2026-11-19T00:00:00.000Z', createdBy: 's' };

function binding(provider: 'claude' | 'codex', opts: { enabled?: boolean; triggers?: typeof trigger[]; all?: boolean; excluded?: typeof trigger[]; readiness?: NativeReadiness } = {}): NativeLaunch {
  return {
    // Both logins are on the installation's shared session (docs/shared-subscription-worker.md).
    route: { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'shared-gen', controlSecretArn: SECRET_ARN },
    ...(provider === 'codex' ? { provider } : {}),
    secret: async () => 'shared-scoped-worker-secret-0123456789',
    mode: async () => opts.all ? { enabled: opts.enabled ?? true, revision: 1, routingVersion: 4, all: true, excluded: opts.excluded ?? [] } : { enabled: opts.enabled ?? true, revision: 1, routingVersion: 4, triggers: opts.triggers ?? [trigger] },
    readiness: vi.fn(async () => opts.readiness ?? 'ready'),
  };
}

describe('Claude subscription for every Claude workflow', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let deps: LaunchDeps;
  const request = (deliveryId = 'delivery-1', overrides: Partial<LaunchRequest> = {}): LaunchRequest => {
    const payload = { action: 'labeled', issue: { number: 12 }, label: { name: 'updraft' }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' } };
    return { installationId: 55, deliveryId, body: JSON.stringify(payload), payload, ...overrides };
  };
  /** `null`: a version published before keys were recorded with it (its bundle says them). */
  async function publish(keys: string[] | null) {
    const version = await store.createConfigVersion(55, { sha256: keys?.join() ?? 'legacy', files: [], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, keys ? { keysFor: () => keys } : {}) });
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

  const anthropicKeySaved = () => store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: 't', updatedBy: 'pat' });

  it('runs a Claude workflow that was never picked on the subscription', async () => {
    await publish(['ANTHROPIC_API_KEY']);
    deps.resolveNative = async () => binding('claude', { all: true });
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ status: 202, disposition: 'launched', jobId: waitingId(55, 'delivery-1') });
    expect((await store.getJob(result.jobId!))!.native?.workerId).toBe('managed-55');
    expect(runs).toEqual([]);
  });

  it('routes a workflow published before keys were recorded on what its bundle says it runs', async () => {
    await publish(null);
    const forEvent = vi.fn(async () => ['ANTHROPIC_API_KEY']);
    deps.bundleKeys = { forEvent } as unknown as NonNullable<LaunchDeps['bundleKeys']>;
    deps.resolveNative = async () => binding('claude', { all: true });
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ disposition: 'launched', jobId: waitingId(55, 'delivery-1') });
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native?.workerId).toBe('managed-55');
    // Read once, and the same keys are the job's: its own provider's dropped, as for any subscription job.
    expect(forEvent).toHaveBeenCalledTimes(1);
    expect(job.agentKeys).toEqual([]);
    expect(runs).toEqual([]);
  });

  it('keeps a workflow the owner kept on the API key there', async () => {
    await publish(['ANTHROPIC_API_KEY']);
    await anthropicKeySaved();
    const claude = binding('claude', { all: true, excluded: [{ ...trigger, label: 'UPDRAFT' }] });
    deps.resolveNative = async () => claude;
    const result = await createLauncher(deps)(request());
    expect(result).toMatchObject({ disposition: 'launched' });
    expect((await store.getJob(result.jobId!))!.native).toBeUndefined();
    expect(runs).toHaveLength(1);
    expect(claude.readiness).not.toHaveBeenCalled();
  });

  it('leaves a workflow that does not run Claude on its own key', async () => {
    await publish(['KIRO_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'KIRO_API_KEY', updatedAt: 't', updatedBy: 'pat' });
    deps.resolveNative = async () => binding('claude', { all: true });
    const result = await createLauncher(deps)(request());
    expect((await store.getJob(result.jobId!))!.native).toBeUndefined();
    expect(runs).toHaveLength(1);
  });

  it('shares a trigger the owner also put on the ChatGPT plan: one job on both logins', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    deps.resolveNative = async () => binding('claude', { all: true });
    deps.resolveCodex = async () => binding('codex');
    const result = await createLauncher(deps)(request());
    const job = (await store.getJob(result.jobId!))!;
    expect(job.native).toMatchObject({ workerId: 'managed-55', logins: ['claude', 'codex'] });
    expect(job.agentKeys).toEqual([]);
  });

  it('keeps a Claude-only workflow whose label a stale Codex selection still names', async () => {
    // Codex chose this label while its workflow needed both keys; it was republished as Claude-only.
    // Codex cannot take it now, so it is no claim: neither subscription taking it would mean API billing.
    await publish(['ANTHROPIC_API_KEY']);
    const codex = binding('codex');
    deps.resolveNative = async () => binding('claude', { all: true });
    deps.resolveCodex = async () => codex;
    const result = await createLauncher(deps)(request());
    expect((await store.getJob(result.jobId!))!.native?.workerId).toBe('managed-55');
    expect(codex.readiness).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it('keeps the trigger when Codex routing is off', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    await store.putAgentKeyMeta(55, { name: 'CODEX_API_KEY', updatedAt: 't', updatedBy: 'pat' }); // the Codex reviewer's
    deps.resolveNative = async () => binding('claude', { all: true });
    deps.resolveCodex = async () => binding('codex', { enabled: false });
    const result = await createLauncher(deps)(request());
    expect((await store.getJob(result.jobId!))!.native?.workerId).toBe('managed-55');
  });

  it('fails retryably, never guessing a route, when Codex routing is unreadable for a workflow that needs both keys', async () => {
    await publish(['ANTHROPIC_API_KEY', 'CODEX_API_KEY']);
    deps.resolveNative = async () => binding('claude', { all: true });
    deps.resolveCodex = async () => { throw new Error('codex routing unreadable'); };
    await expect(createLauncher(deps)(request())).rejects.toThrow('codex routing unreadable');
    expect(await store.listActiveJobs()).toEqual([]);
  });
});
