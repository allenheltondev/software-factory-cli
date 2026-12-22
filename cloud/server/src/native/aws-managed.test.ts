import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { STARTUP_MS } from './admission.js';
import type { ManagedSession } from './sessions.js';
import type { Worker } from './store.js';

// The real managedClaude().route() and nativeAws().resolveNative() path, with storage and AWS
// mocked: what dispatch decides for each phase of a managed session (#144, #152 review).
vi.mock('./image-policy.js', async (original) => ({
  ...(await original<typeof import('./image-policy.js')>()),
  createImagePolicies: () => async (imageVersion: string) => ({ imageVersion, revision: 1, state: 'approved', protocol: 'tenant-browser-1', reason: 'test approval' }),
  createImageCapabilities: () => mocks.capability,
  createImageTeamRuns: () => mocks.teamRuns,
}));
const mocks = vi.hoisted(() => ({ vm: vi.fn(), session: vi.fn(), worker: vi.fn(), capability: vi.fn(), teamRuns: vi.fn() }));
vi.mock('@aws-sdk/client-lambda-microvms', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-lambda-microvms')>()),
  LambdaMicrovmsClient: class { send = mocks.vm; },
}));
vi.mock('@aws-sdk/client-ssm', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-ssm')>()),
  SSMClient: class { send = async () => ({ Parameter: { Value: 'off' } }); },
}));
vi.mock('./sessions.js', () => ({
  managedWorkerId: (id: number) => `managed-${id}`,
  createManagedSessions: () => ({ session: mocks.session }),
}));
vi.mock('./store.js', async (original) => ({
  loginState: (await original<typeof import('./store.js')>()).loginState,
  createNativeStore: () => ({ get: mocks.worker, queued: async () => [] }),
  createNativeModeStore: () => ({ snapshot: async () => ({ enabled: true, revision: 0 }), enabled: async () => true }),
}));

Object.assign(process.env, {
  NATIVE_MANAGED_IMAGE_ARN: 'arn:aws:lambda:us-east-1:123:image/test', NATIVE_MANAGED_IMAGE_VERSION: '10',
  NATIVE_MANAGED_SECRET_ARN: 'fixture-secret', NATIVE_MANAGED_ROLE_ARN: 'fixture-role', BROKER_FUNCTION_NAME: 'broker', AWS_REGION: 'us-east-1',
});
delete process.env.NATIVE_WORKER_ROUTE;
const { nativeAws } = await import('./aws.js');
const { codexUnsupportedCheck, nativeBindingOf } = await import('../tenants/readiness-service.js');

const now = Date.now();
const session = (patch: Partial<ManagedSession> = {}): ManagedSession => ({ generation: 'gen-a', imageVersion: '10', requestedAt: now - 60_000, startupDeadline: now - 60_000 + STARTUP_MS, ...patch });
const worker = (patch: Partial<Worker> = {}): Worker => ({ version: 1, installationId: 55, workerId: 'managed-55', session: 'worker-session-0123456', microvmId: 'mvm-a',
  imageVersion: '10', workerVersion: 'tenant-browser-1', auth: 'connected', heartbeatAt: Date.now(), ...patch });
const readiness = async () => (await nativeAws({} as never).resolveNative!(55))!.readiness!();
const vmReads = () => mocks.vm.mock.calls.filter(([command]) => command instanceof GetMicrovmCommand).map(([command]) => command.input.microvmIdentifier);

describe('managed route to dispatch readiness', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.vm.mockResolvedValue({ state: 'RUNNING' }); mocks.worker.mockResolvedValue(null); mocks.capability.mockResolvedValue({ codex: true, logins: true }); });
  it('asks a never-connected installation to sign in', async () => {
    mocks.session.mockResolvedValue(undefined);
    expect(await readiness()).toBe('not-connected');
    expect(vmReads()).toEqual([]);
  });
  it('waits for a reserved session that has not bound its VM, and never reads the placeholder from AWS', async () => {
    mocks.session.mockResolvedValue(session());
    expect(await readiness()).toBe('worker-starting');
    expect(vmReads()).toEqual([]);
  });
  it('asks for a reconnect once a pending launch passes its startup deadline', async () => {
    mocks.session.mockResolvedValue(session({ requestedAt: now - 2 * STARTUP_MS, startupDeadline: now - STARTUP_MS }));
    expect(await readiness()).toBe('startup-failed');
    expect(vmReads()).toEqual([]);
  });
  it('waits while a bound VM starts, then reports a startup that never registered as failed', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a' }));
    expect(await readiness()).toBe('worker-starting');
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', requestedAt: now - 2 * STARTUP_MS, startupDeadline: now - STARTUP_MS }));
    expect(await readiness()).toBe('startup-failed');
    expect(new Set(vmReads())).toEqual(new Set(['mvm-a']));
  });
  it('reports a ready session whose worker row is gone as lost, or ended once AWS has no VM', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000 }));
    expect(await readiness()).toBe('worker-lost');
    mocks.vm.mockResolvedValue({ state: 'TERMINATED' });
    expect(await readiness()).toBe('environment-ended');
  });
  it('asks for a reconnect for a retiring session, without reading AWS', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', retiring: true, retirementReason: 'idle' }));
    expect(await readiness()).toBe('environment-retiring');
    expect(vmReads()).toEqual([]);
  });
  it('dispatches to a bound, ready, connected worker', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000 }));
    mocks.worker.mockResolvedValue(worker());
    expect(await readiness()).toBe('ready');
    expect(vmReads()).toEqual([]);
  });
  it('keeps dispatch on the actual approved session image across a routine rollout', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000, imageVersion: '9' }));
    mocks.worker.mockResolvedValue(worker({ imageVersion: '9' }));
    const launch = (await nativeAws({} as never).resolveNative!(55))!;
    expect(launch.route).toMatchObject({ imageVersion: '9', generation: 'gen-a', microvmId: 'mvm-a' });
    expect(await launch.readiness!()).toBe('ready');
    expect(vmReads()).toEqual([]);
  });
  it('judges team runs on the retained session\'s own image, still approved, not the deployed one (#261 review)', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000, imageVersion: '9' }));
    mocks.worker.mockResolvedValue(worker({ imageVersion: '9' }));
    const launch = async () => (await nativeAws({} as never).resolveNative!(55))!;
    for (const [images, expected] of [[['10'], 'reconnect'], [[], 'unsupported'], [['9', '10'], 'supported']] as const) {
      mocks.teamRuns.mockImplementation(async (v: string) => (images as readonly string[]).includes(v));
      expect(await (await launch()).readiness!()).toBe('ready');
      expect(await (await launch()).teamRuns!()).toBe(expected);
    }
  });
  it('never takes the managed image\'s team run record for an operator-pinned worker on another image at the same version (#261 review)', async () => {
    mocks.teamRuns.mockResolvedValue(true);
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000 }));
    process.env.NATIVE_WORKER_ROUTE = JSON.stringify({ installationId: 77, workerId: 'pinned', microvmId: 'mvm-pinned', imageVersion: '10',
      controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/pinned' });
    try {
      const aws = nativeAws({} as never);
      expect(aws.launch!.route.imageVersion).toBe('10');
      expect(await aws.launch!.teamRuns!()).toBe('unsupported');
      expect(mocks.teamRuns).not.toHaveBeenCalled();
      // The managed session on version 10 of its own image is what the record is about.
      expect(await (await aws.resolveNative!(55))!.teamRuns!()).toBe('supported');
    } finally {
      delete process.env.NATIVE_WORKER_ROUTE;
    }
  });
  it('resolves Codex as a login of the shared session, judged on its own state (docs/shared-subscription-worker.md)', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000, logins: ['claude', 'codex'] }));
    mocks.worker.mockResolvedValue(worker({ logins: { claude: 'connected', codex: 'auth-required' } }));
    const aws = nativeAws({} as never);
    const claude = (await aws.resolveNative!(55))!;
    const codex = (await aws.resolveCodex!(55))!;
    expect(claude.route.workerId).toBe('managed-55');
    expect(claude.provider).toBe('claude');
    expect(codex.route).toEqual(claude.route);
    expect(codex.provider).toBe('codex');
    expect(await claude.readiness!()).toBe('ready');
    expect(await codex.readiness!()).toBe('auth-required');
    expect(aws.managedOf('codex')).toBe(aws.managedCodex);
    expect(aws.managedOf('claude')).toBe(aws.managed);
  });
  it('reports Codex not connected on a live Claude-only session from before: the next session holds both', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000 }));
    mocks.worker.mockResolvedValue(worker());
    const aws = nativeAws({} as never);
    expect(await (await aws.resolveNative!(55))!.readiness!()).toBe('ready');
    expect(await (await aws.resolveCodex!(55))!.readiness!()).toBe('not-connected');
  });
  it('marks the Codex route unavailable, mode and triggers kept, while the deployed image cannot hold both logins', async () => {
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000 }));
    mocks.worker.mockResolvedValue(worker());
    mocks.capability.mockResolvedValue({ codex: true, logins: false });
    const aws = nativeAws({} as never);
    const codex = (await aws.resolveCodex!(55))!;
    expect(codex.route.workerId).toBe('managed-55');
    expect(codex.unavailable).toMatch(/does not support Codex yet/);
    expect(await codex.mode!()).toMatchObject({ enabled: true });
    mocks.capability.mockResolvedValue({ codex: true, logins: true });
    expect((await aws.resolveCodex!(55))!.unavailable).toBeUndefined();
    expect(mocks.capability).toHaveBeenCalledWith('10');
    expect((await aws.resolveNative!(55))!.route.workerId).toBe('managed-55');
  });
  it("names the deployed image that failed the Codex check after a rollback, not the retained session's own (#200 review)", async () => {
    // A session started on 11 (verified to hold both) is kept; the deployment rolled back to 10 (not verified).
    mocks.session.mockResolvedValue(session({ microvmId: 'mvm-a', readyAt: now - 30_000, imageVersion: '11', logins: ['claude', 'codex'] }));
    mocks.worker.mockResolvedValue(worker({ imageVersion: '11' }));
    mocks.capability.mockImplementation(async (version: string) => ({ codex: version === '11', logins: version === '11' }));
    const codex = (await nativeAws({} as never).resolveCodex!(55))!;
    expect(codex.route.imageVersion).toBe('11');
    expect(codex.unavailable).toMatch(/does not support Codex yet/);
    expect(codex.unavailableImage).toBe('10');
    expect(mocks.capability).toHaveBeenCalledWith('10');
    // Readiness reads the binding as dispatch resolves it, and names the image that was checked.
    const binding = await nativeBindingOf(codex, 'codex');
    expect(binding).toMatchObject({ unavailable: codex.unavailable, image: '10' });
    const summary = codexUnsupportedCheck(binding.image).summary;
    expect(summary).toContain('image (10) does not support Codex');
    expect(summary).not.toContain('11');
  });
  it('refuses a worker message for a managed id it cannot route, Claude\'s or Codex\'s', async () => {
    mocks.session.mockResolvedValue(session());
    const aws = nativeAws({} as never);
    // A session that has not bound a VM has no generation: neither provider\'s worker is served.
    expect(await aws.control.handle({ action: 'worker', workerId: 'managed-codex-55', op: 'poll' })).toEqual({ ok: false });
    expect(await aws.control.handle({ action: 'worker', workerId: 'managed-55', op: 'poll' })).toEqual({ ok: false });
  });

});
