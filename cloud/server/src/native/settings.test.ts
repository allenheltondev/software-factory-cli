import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../caller.js';
import type { GitHubFlows } from '../flows/github.js';
import { createNativeSettingsService } from './settings.js';
import { nativeRoute, type NativeRoute } from './route.js';
import { subscriptionHold, type NativeModeStore, type NativeStore, type Worker } from './store.js';

const route: NativeRoute = {
  installationId: 55,
  repositoryId: 9,
  repository: 'acme/test-repo',
  labels: ['updraft-native-test'],
  workerId: 'worker-1',
  microvmId: 'mvm-native',
  imageVersion: '4',
  controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/test-abcdef',
};
const caller = { sub: 'member' } as Caller;

describe('Claude subscription mode in the installation app', () => {
  const member = vi.fn().mockResolvedValue(undefined);
  const configContext = vi.fn().mockResolvedValue({});
  const github = { member, configContext } as unknown as Pick<GitHubFlows, 'member' | 'configContext'>;
  let enabled: boolean;
  let worker: Worker | null;
  let queued: string[];
  let now: number;
  let mode: NativeModeStore;
  let fenceCommits: boolean;
  let workers: NativeStore;

  beforeEach(() => {
    member.mockClear();
    configContext.mockClear();
    enabled = false;
    now = Date.now();
    queued = [];
    worker = {
      installationId: 55, workerId: 'worker-1', microvmId: 'mvm-native',
      session: 'session-0123456789', imageVersion: '4', workerVersion: '104',
      version: 1, auth: 'connected', heartbeatAt: now,
    };
    mode = {
      enabled: async () => enabled,
      snapshot: async () => ({ enabled, revision: 0 }),
      setEnabled: async (_, __, next) => { enabled = next; return true; },
      fenceForRestart: async () => fenceCommits,
    };
    fenceCommits = true;
    workers = {
      async assign() { return false; },
      async get() { return worker; },
      async put() { return true; },
      async queued() { return queued; },
      async dequeue() {},
    };
  });

  const service = () => createNativeSettingsService({ github, route, mode, workers, now: () => now });

  it('defaults to API-key mode and never removes or reads an API key', async () => {
    const result = await service().view(caller, 55);
    expect(result).toMatchObject({
      configured: true, enabled: false, repository: 'acme/test-repo',
      worker: { status: 'connected', online: true, busy: false },
    });
    expect(member).toHaveBeenCalledWith(caller, 55);
    expect(configContext).not.toHaveBeenCalled();
  });

  it('enables subscription only on a connected worker and supports returning to API keys', async () => {
    const api = service();
    expect(await api.update(caller, 55, true)).toMatchObject({ enabled: true });
    expect(enabled).toBe(true);
    expect(await api.update(caller, 55, false)).toMatchObject({ enabled: false });
    expect(configContext).toHaveBeenCalledTimes(2);
  });

  it('refuses enabling when the worker has not signed in or its heartbeat is stale', async () => {
    const api = service();
    worker!.auth = 'auth-required';
    await expect(api.update(caller, 55, true)).rejects.toThrow('Sign in directly');
    worker!.auth = 'connected';
    now += 61_000;
    await expect(api.update(caller, 55, true)).rejects.toThrow('Sign in directly');
    expect(enabled).toBe(false);
  });

  it('does not switch auth modes while active or queued native work could be stranded', async () => {
    const api = service();
    enabled = true;
    worker!.active = { jobId: 'job_active0000001', until: now + 30_000 };
    await expect(api.update(caller, 55, false)).rejects.toThrow('current subscription job');
    delete worker!.active;
    queued = ['job_queued0000001'];
    await expect(api.update(caller, 55, false)).rejects.toThrow('queued subscription jobs');
    expect(enabled).toBe(true);
  });

  it('accepts a worker binding without a repo and validates routing against published Claude triggers', async () => {
    const { repository, repositoryId, labels, ...binding } = route;
    expect(nativeRoute(JSON.stringify(binding))).toEqual(binding);
    const trigger = { repository: repository!, repositoryId: repositoryId!, label: labels![0]! };
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValueOnce({ tenant });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: repositoryId }] });
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: {
      [repository!]: { id: repositoryId, keys: ['ANTHROPIC_API_KEY'], triggers: [{ label: trigger.label }] },
      'acme/other': { id: 10, keys: ['CODEX_API_KEY'], triggers: [{ label: trigger.label }] },
    } } });
    const save = vi.spyOn(mode, 'setEnabled');
    const service = createNativeSettingsService({ github, route: binding, mode, workers, store: { getConfigVersion }, now: () => now });
    expect(await service.view(caller, 55)).toMatchObject({ triggers: [], availableTriggers: [trigger] });
    await expect(service.update(caller, 55, true, [{ ...trigger, repositoryId: 10 }])).rejects.toThrow('reachable repositories');
    await service.update(caller, 55, true, [trigger]);
    expect(save).toHaveBeenCalledWith(55, 'worker-1', true, expect.objectContaining({ triggers: [trigger] }));
    configContext.mockResolvedValue({});
  });

  it('makes choosing the subscription the whole setup: every Claude workflow, less those kept on the API key', async () => {
    const { repository, repositoryId, labels, ...binding } = route;
    const trigger = { repository: repository!, repositoryId: repositoryId!, label: labels![0]! };
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: repositoryId }] });
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: {
      [repository!]: { id: repositoryId, keys: ['ANTHROPIC_API_KEY'], triggers: [{ label: trigger.label }] },
    } } });
    let stored: Awaited<ReturnType<NativeModeStore['snapshot']>> = { enabled: false, revision: 0 };
    const modeStore: NativeModeStore = {
      ...mode,
      snapshot: async () => stored,
      setEnabled: async (_, __, next, expected) => {
        stored = { enabled: next, revision: expected.revision + 1, ...(expected.all ? { all: true, excluded: expected.excluded ?? [] } : expected.triggers ? { triggers: expected.triggers } : {}) };
        return true;
      },
    };
    const service = createNativeSettingsService({ github, route: binding, mode: modeStore, workers, store: { getConfigVersion }, now: () => now });
    // Nothing picked, no legacy labels: enabling takes every Claude workflow instead of refusing.
    expect(await service.update(caller, 55, true)).toMatchObject({ enabled: true, all: true, excluded: [] });
    // Turning it off and on again keeps the choice.
    await service.update(caller, 55, false);
    expect(await service.update(caller, 55, true)).toMatchObject({ enabled: true, all: true });
    expect(await service.update(caller, 55, true, undefined, { excluded: [trigger, { ...trigger, label: trigger.label.toUpperCase() }] }))
      .toMatchObject({ all: true, excluded: [trigger] });
    await expect(service.update(caller, 55, true, undefined, { excluded: [{ ...trigger, repositoryId: 10 }] })).rejects.toThrow('reachable repositories');
    await expect(service.update(caller, 55, true, [trigger], { excluded: [] })).rejects.toThrow('not both');
    // A list of picked triggers is still a choice of its own, and replaces every workflow.
    expect(await service.update(caller, 55, true, [trigger])).toMatchObject({ all: false, triggers: [trigger] });
    expect(stored).not.toHaveProperty('excluded');
    const codex = createNativeSettingsService({ github, route: binding, mode: modeStore, workers, now: () => now, provider: 'codex' });
    await expect(codex.update(caller, 55, true, undefined, { excluded: [] })).rejects.toThrow('triggers you choose');
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it('keeps a subscription’s saved picks as its hold while its routing is off', () => {
    const saved = [{ repository: 'acme/both', repositoryId: 10, label: 'updraft' }];
    expect(subscriptionHold({ enabled: true, revision: 1, triggers: saved })).toEqual({ triggers: saved, enabled: true });
    // Off: still held, so the other's picks never take them and turning it on never finds them taken.
    expect(subscriptionHold({ enabled: false, revision: 1, triggers: saved })).toEqual({ triggers: saved, enabled: false });
    // Every Claude workflow yields to Codex's picks: it holds none.
    expect(subscriptionHold({ enabled: true, revision: 1, all: true, excluded: [] })).toEqual({ triggers: [], enabled: true });
  });

  it('never lets Claude’s picks take a label saved on the ChatGPT page while Codex is off, and refuses turning on a pick the other page chose', async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant, summary: { role: 'owner' } });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: 10 }] });
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: {
      'acme/both': { id: 10, keys: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'], triggers: [{ label: 'updraft' }] },
    } } });
    const shared = { repository: 'acme/both', repositoryId: 10, label: 'updraft' };
    // Codex chose the label, then its routing was turned off; its list is kept.
    const claude = createNativeSettingsService({ github, route, mode, workers, store: { getConfigVersion }, now: () => now,
      otherTriggers: async () => ({ triggers: [shared], enabled: false }) });
    expect(await claude.view(caller, 55)).toMatchObject({ codexHeld: [], codexSaved: [shared], availableTriggers: [shared] });
    await expect(claude.update(caller, 55, true, [shared])).rejects.toThrow('reachable repositories');
    // A conflict saved before this check (or by an earlier deployment): turning Codex on says how to settle it.
    const codexRoute: NativeRoute = { installationId: 55, workerId: 'managed-codex-55', microvmId: 'mvm-codex', imageVersion: '4', generation: 'g',
      controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' };
    let codexEnabled = false;
    const codexMode: NativeModeStore = { ...mode, snapshot: async () => ({ enabled: codexEnabled, revision: 1, triggers: [shared] }),
      setEnabled: async (_, __, next) => { codexEnabled = next; return true; } };
    const codex = (claudePicks: typeof shared[]) => createNativeSettingsService({ github, mode: codexMode, workers, store: { getConfigVersion }, now: () => now, provider: 'codex',
      otherTriggers: async () => ({ triggers: claudePicks, enabled: true }),
      managed: { route: async () => codexRoute, start: async () => {}, sessions: { get: async () => undefined }, grant: () => undefined } });
    await expect(codex([shared]).update(caller, 55, true)).rejects.toThrow('acme/both · updraft is also chosen on the Claude page');
    expect(codexEnabled).toBe(false);
    // Cleared on Claude's page: it turns on with its saved picks.
    await codex([]).update(caller, 55, true);
    expect(codexEnabled).toBe(true);
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it('lets Claude’s page keep any Claude trigger on the API key, marking those whose Codex workflows the ChatGPT plan takes', async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: 9 }, { id: 10 }] });
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: {
      // Republished as Claude-only since Codex chose it: Codex cannot take it, so it is not held.
      'acme/claude': { id: 9, keys: ['ANTHROPIC_API_KEY'], triggers: [{ label: 'updraft' }] },
      // One label, two actors: pat's workflow needs both keys (Codex takes it), sam's only Claude's.
      'acme/both': { id: 10, keys: ['ANTHROPIC_API_KEY'], triggers: [
        { label: 'updraft', actors: ['pat'], keys: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'] },
        { label: 'updraft', actors: ['sam'] },
      ] },
    } } });
    const stale = { repository: 'acme/claude', repositoryId: 9, label: 'updraft' };
    const held = { repository: 'acme/both', repositoryId: 10, label: 'updraft' };
    const saved: unknown[] = [];
    const modeStore: NativeModeStore = { ...mode, snapshot: async () => ({ enabled: true, revision: 1, all: true, excluded: [] }),
      setEnabled: async (_, __, ___, expected) => { saved.push(expected); return true; } };
    const service = createNativeSettingsService({ github, route, mode: modeStore, workers, store: { getConfigVersion }, now: () => now,
      otherTriggers: async () => ({ triggers: [stale, held], enabled: true }) });
    expect(await service.view(caller, 55)).toMatchObject({ availableTriggers: [stale, held], codexHeld: [held] });
    // sam's Claude-only workflow on the held label runs on Claude: the owner can keep it on the API key.
    await service.update(caller, 55, true, undefined, { excluded: [stale, held] });
    expect(saved.at(-1)).toMatchObject({ all: true, excluded: [stale, held] });
    // A list of picks still cannot choose a held trigger: one route per trigger there, as before.
    await expect(service.update(caller, 55, true, [held])).rejects.toThrow('reachable repositories');
    expect(await service.update(caller, 55, true, [stale])).toBeDefined();
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it('saves a pick as for team runs only while its workflow runs no Codex, and never narrows an ordinary one', async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant, summary: { role: 'owner' } });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: 9 }] });
    let keys = ['ANTHROPIC_API_KEY'];
    let saved: Awaited<ReturnType<NativeModeStore['snapshot']>> = { enabled: false, revision: 0 };
    const kept: NativeModeStore = { ...mode, snapshot: async () => saved,
      setEnabled: async (_, __, on, next) => { saved = { ...saved, enabled: on, ...(next.triggers ? { triggers: next.triggers } : {}) }; return true; } };
    const api = createNativeSettingsService({ github, mode: kept, workers, now: () => now, provider: 'codex',
      store: { getConfigVersion: (async () => ({ dispatch: { repositories: { 'acme/web': { id: 9, keys, triggers: [{ label: 'updraft' }] } } } })) as never },
      managed: { route: async () => ({ ...route, workerId: 'managed-55' }), start: async () => {}, sessions: { get: async () => undefined }, grant: () => undefined } });
    const pick = { repositoryId: 9, repository: 'acme/web', label: 'updraft' };
    // The view gives picks back as the API takes them.
    expect(await api.update(caller, 55, true, [pick])).toMatchObject({ triggers: [pick], teamRunsOnly: [pick] });
    expect(saved.triggers).toEqual([{ ...pick, teamRunsOnly: true }]);
    // The workflow gains Codex: still for team runs only, and said so, until the list is saved again.
    keys = ['CODEX_API_KEY'];
    expect(await api.view(caller, 55)).toMatchObject({ teamRunsOnly: [pick] });
    expect(await api.update(caller, 55, true, [pick])).toMatchObject({ teamRunsOnly: [] });
    expect(saved.triggers).toEqual([pick]);
    // It loses Codex again: pull requests it started on the plan may be open, so it stays an ordinary pick.
    keys = ['ANTHROPIC_API_KEY'];
    await api.update(caller, 55, true, [pick]);
    expect(saved.triggers).toEqual([pick]);
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it('offers a Codex page every published trigger but one Claude\'s subscription holds, marking those only a team run brings Codex to (#125, #268)', async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    const codexRoute: NativeRoute = { installationId: 55, workerId: 'managed-codex-55', microvmId: 'mvm-codex', imageVersion: '4', generation: 'g',
      controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' };
    worker = { ...worker!, workerId: 'managed-codex-55', microvmId: 'mvm-codex', auth: 'auth-required' };
    member.mockResolvedValue({ tenant, summary: { role: 'owner' } });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: 9 }, { id: 10 }] });
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: {
      'acme/claude': { id: 9, keys: ['ANTHROPIC_API_KEY'], triggers: [{ label: 'updraft' }] },
      'acme/both': { id: 10, keys: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'], triggers: [{ label: 'updraft' }, { label: 'review', keys: ['CODEX_API_KEY'] }] },
    } } });
    const claudeHolds = [{ repository: 'acme/both', repositoryId: 10, label: 'updraft' }];
    const benchmarkOnly = { repository: 'acme/claude', repositoryId: 9, label: 'updraft' };
    const grant = vi.fn(() => async () => ({ url: 'wss://worker.on.aws/codex-login', token: 'sample', port: 8082 }));
    const service = createNativeSettingsService({ github, mode, workers, store: { getConfigVersion }, now: () => now, provider: 'codex',
      otherTriggers: async () => ({ triggers: claudeHolds, enabled: true }),
      managed: { route: async () => codexRoute, start: async () => {}, sessions: { get: async () => undefined }, grant } });
    const view = await service.view(caller, 55);
    expect(view).toMatchObject({ provider: 'codex', managed: true, availableTriggers: [benchmarkOnly, { repository: 'acme/both', repositoryId: 10, label: 'review' }], teamRunsOnly: [benchmarkOnly],
      worker: { status: 'auth-required', online: true } });
    // Sanitized status only: nothing about the login itself.
    expect(JSON.stringify(view)).not.toMatch(/token|auth\.json|device/i);
    await expect(service.update(caller, 55, true, claudeHolds)).rejects.toThrow('reachable repositories');
    await expect(service.login(caller, 55)).resolves.toMatchObject({ url: 'wss://worker.on.aws/codex-login', port: 8082 });
    expect(grant).toHaveBeenCalledWith(codexRoute);
    await expect(service.waiting(caller, 55, 'job_' + 'a'.repeat(16))).rejects.toThrow('This Codex sign-in request was not found');
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it("runs Codex's card on the shared session: Codex's own login state and routing row, and a restart to add it to a Claude-only session", async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant, summary: { role: 'owner' } });
    configContext.mockResolvedValue({ tenant, repositories: [{ id: 9 }] });
    const sharedRoute: NativeRoute = { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '4', generation: 'g',
      controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' };
    const shared: Worker = { ...worker!, workerId: 'managed-55', microvmId: 'mvm-shared', auth: 'connected', logins: { claude: 'connected', codex: 'expired' } };
    const rows = new Map<string, Worker>([['managed-55', shared]]);
    const reads: string[] = [];
    const queuedOn = new Map<string, unknown[]>();
    const sharedWorkers: NativeStore = { ...workers, async get(_id, workerId) { reads.push(workerId); return rows.get(workerId) ?? null; },
      queued: (async (_id: number, workerId: string) => queuedOn.get(workerId) ?? []) as NativeStore['queued'] };
    const expectations: unknown[] = [];
    const snapshots: string[] = [];
    const writes: string[] = [];
    const sharedMode: NativeModeStore = { ...mode,
      snapshot: async (_id, workerId) => { snapshots.push(workerId); return { enabled: false, revision: 0, routingVersion: 0 }; },
      setEnabled: async (_id, workerId, _enabled, expected) => { writes.push(workerId); expectations.push(expected); return true; } };
    let holds = true;
    const retire = vi.fn(async () => true);
    const grant = vi.fn(() => async () => ({ url: 'wss://worker.on.aws/codex-login', token: 'sample', port: 8082 }));
    const session = { generation: 'g', imageVersion: '4', requestedAt: now, microvmId: 'mvm-shared' };
    const getConfigVersion = vi.fn().mockResolvedValue({ dispatch: { repositories: { 'acme/web': { id: 9, keys: ['CODEX_API_KEY'], triggers: [{ label: 'updraft' }] } } } });
    const codex = createNativeSettingsService({ github, mode: sharedMode, workers: sharedWorkers, store: { getConfigVersion }, now: () => now, provider: 'codex',
      modeWorkerId: (id) => `managed-codex-${id}`,
      managed: { route: async () => sharedRoute, start: async () => {}, stop: async () => {}, retire, lifecycle: async () => ({ preparing: false, startupFailed: false, retiring: false }),
        holds: async (_id, login) => login === 'claude' || holds, sessions: { get: async () => undefined, session: async () => session }, grant } });
    // Codex's own state on the shared worker: expired, signed in again in place (review decision 3), no restart.
    const view = await codex.view(caller, 55);
    expect(view).toMatchObject({ provider: 'codex', worker: { status: 'expired', online: true } });
    expect(view).not.toHaveProperty('recovery');
    expect(view).not.toHaveProperty('sessionHoldsLogin');
    expect(snapshots).toContain('managed-codex-55');
    await expect(codex.login(caller, 55)).resolves.toMatchObject({ port: 8082 });
    expect(grant).toHaveBeenCalledWith(sharedRoute);
    // Codex's routing is written to its own row, checked against the (absent) worker beside it.
    await codex.update(caller, 55, true, [{ repository: 'acme/web', repositoryId: 9, label: 'updraft' }]);
    expect(writes).toEqual(['managed-codex-55']);
    expect(reads).toContain('managed-codex-55');
    // ...and the shared worker Codex's work runs on is fenced too: unchanged since read, and idle (#219 review).
    expect(expectations[0]).toMatchObject({ workerVersion: null, fence: [{ workerId: 'managed-55', workerVersion: shared.version }] });
    const trigger = [{ repository: 'acme/web', repositoryId: 9, label: 'updraft' }];
    rows.set('managed-55', { ...shared, active: { jobId: 'job-on-shared' } } as unknown as Worker);
    await expect(codex.update(caller, 55, false)).rejects.toThrow('Wait for the current subscription job to finish');
    rows.set('managed-55', shared);
    queuedOn.set('managed-55', [{ jobId: 'queued-on-shared' }]);
    await expect(codex.update(caller, 55, false)).rejects.toThrow('Wait for queued subscription jobs');
    await expect(codex.update(caller, 55, true, trigger)).rejects.toThrow('Wait for queued subscription jobs');
    queuedOn.clear();
    expect(writes).toEqual(['managed-codex-55']);
    // A healthy shared session that holds both, both connected: nothing to restart.
    rows.set('managed-55', { ...shared, logins: { claude: 'connected', codex: 'connected' } });
    await expect(codex.restart(caller, 55)).rejects.toThrow('already up to date and healthy');
    // A live Claude-only session from before: Codex is unavailable on it, and an idle restart adds it.
    holds = false;
    rows.set('managed-55', { ...shared, logins: undefined });
    expect(await codex.view(caller, 55)).toMatchObject({ sessionHoldsLogin: false, restartBlocked: false, worker: { status: 'unavailable' } });
    await expect(codex.login(caller, 55)).rejects.toThrow('ready for sign-in');
    await codex.restart(caller, 55);
    expect(retire).toHaveBeenCalledWith(55, 'g');
    member.mockResolvedValue(undefined);
    configContext.mockResolvedValue({});
  });

  it('offers Codex only where the deployed image can run it, and never starts one otherwise (#125)', async () => {
    const tenant = { installationId: 55, activeConfigVersion: 3, status: 'active' };
    member.mockResolvedValue({ tenant, summary: { role: 'owner' } });
    let capable = false;
    const start = vi.fn(async () => {});
    const codexRoute: NativeRoute = { installationId: 55, workerId: 'managed-codex-55', microvmId: 'mvm-pending', imageVersion: '4',
      controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/root' };
    const codex = createNativeSettingsService({ github, mode, workers, now: () => now, provider: 'codex',
      managed: { route: async () => codexRoute, start, sessions: { get: async () => undefined }, grant: () => undefined, available: async () => capable } });
    expect(await codex.view(caller, 55)).toMatchObject({ provider: 'codex', available: false, configured: false, worker: null });
    await expect(codex.start(caller, 55)).rejects.toThrow("not available on this deployment's worker image yet");
    expect(start).not.toHaveBeenCalled();
    capable = true;
    expect(await codex.view(caller, 55)).toMatchObject({ provider: 'codex', available: true, configured: true });
    await codex.start(caller, 55);
    expect(start).toHaveBeenCalledWith(55);
    // Claude's page says whether the Connect ChatGPT card may show; a failed read hides it.
    const claude = createNativeSettingsService({ github, route, mode, workers, now: () => now, codexAvailable: async () => { throw new Error('read failed'); } });
    expect(await claude.view(caller, 55)).toMatchObject({ codexAvailable: false });
    const claudeReady = createNativeSettingsService({ github, route, mode, workers, now: () => now, codexAvailable: async () => true });
    expect(await claudeReady.view(caller, 55)).toMatchObject({ codexAvailable: true });
    member.mockResolvedValue(undefined);
  });

  it('only gives an owner a browser grant for an idle, pinned worker waiting for login', async () => {
    const loginGrant = vi.fn().mockResolvedValue({ url: 'wss://worker.on.aws/claude-login', token: 'sample', port: 8081 });
    const service = createNativeSettingsService({ github, route, mode, workers, loginGrant, now: () => now });
    const tenant = { status: 'active' };
    member.mockResolvedValueOnce({ tenant, summary: { role: 'member' } });
    await expect(service.login(caller, 55)).rejects.toThrow('Only installation owners');
    member.mockResolvedValueOnce({ tenant, summary: { role: 'owner' } });
    await expect(service.login(caller, 55)).rejects.toThrow('ready for sign-in');
    worker!.auth = 'auth-required';
    member.mockResolvedValueOnce({ tenant, summary: { role: 'owner' } });
    await expect(service.login(caller, 55)).resolves.toMatchObject({ port: 8081 });
    expect(loginGrant).toHaveBeenCalledOnce();
  });

  it('only starts a waiting request for an active installation owner in that installation', async () => {
    const requestId = 'job_' + 'a'.repeat(16);
    const get = vi.fn(async (id: number, request: string) => id === 55 && request === requestId ? {
      id: requestId, request: { installationId: 55, deliveryId: 'delivery' }, eventKey: 'event.json',
      status: 'waiting' as const, expiresAt: now + 60_000,
    } : undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    const service = createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
      route: async (id) => ({ ...route, installationId: id, workerId: `managed-${id}`, microvmId: 'mvm-pending' }),
      start, sessions: { get }, grant: () => undefined,
    } });
    enabled = true;
    const tenant = { status: 'active' };
    member.mockResolvedValueOnce({ tenant, summary: { role: 'member' } });
    await expect(service.start(caller, 55, requestId)).rejects.toThrow('Only an installation owner');
    member.mockResolvedValueOnce({ tenant, summary: { role: 'owner' } });
    await expect(service.start(caller, 56, requestId)).rejects.toThrow('does not have an active Claude sign-in request');
    member.mockResolvedValueOnce({ tenant, summary: { role: 'owner' } });
    await expect(service.start(caller, 55, requestId)).resolves.toMatchObject({ managed: true });
    expect(start).toHaveBeenCalledExactlyOnceWith(55);
  });

  it('connects an active owner without a waiting issue or enabled routing and preserves mode', async () => {
    member.mockResolvedValue({ tenant: { status: 'active' }, summary: { role: 'owner' } });
    const start = vi.fn();
    const get = vi.fn();
    const api = createNativeSettingsService({ github, mode, workers, managed: {
      route: async (id) => ({ ...route, installationId: id }), start, sessions: { get }, grant: () => undefined,
    } });
    await api.start(caller, 55);
    expect(start).toHaveBeenCalledExactlyOnceWith(55);
    expect(get).not.toHaveBeenCalled();
    expect(enabled).toBe(false);
    member.mockResolvedValue({ tenant: { status: 'suspended' }, summary: { role: 'owner' } });
    await expect(api.start(caller, 55)).rejects.toThrow('permission to connect');
    member.mockResolvedValue({ tenant: { status: 'active' }, summary: { role: 'member' } });
    await expect(api.start(caller, 55)).rejects.toThrow('Only an installation owner');
    expect(start).toHaveBeenCalledTimes(1);
    member.mockResolvedValue(undefined);
  });

  it('reuses restart fencing for expired and offline current-image sessions', async () => {
    member.mockResolvedValue({ tenant: { status: 'active' }, summary: { role: 'owner' } });
    const stop = vi.fn();
    const api = createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
      route: async () => ({ ...route, imageVersion: '4' }), start: vi.fn(), stop,
      imageVersion: '4', vmState: async () => 'RUNNING', sessions: { get: vi.fn() }, grant: () => undefined,
    } });
    worker!.auth = 'expired';
    queued = ['job_busy'];
    await expect(api.restart(caller, 55)).rejects.toThrow('current subscription job');
    expect(stop).not.toHaveBeenCalled();
    queued = []; fenceCommits = false;
    await expect(api.restart(caller, 55)).rejects.toThrow('changed');
    fenceCommits = true;
    await api.restart(caller, 55);
    expect(stop).toHaveBeenCalledExactlyOnceWith('mvm-native');
    worker!.auth = 'connected'; now += 61000;
    expect(await api.view(caller, 55)).toMatchObject({ recovery: { state: 'required' }, worker: { online: false } });
    member.mockResolvedValue(undefined);
  });

  describe('a managed worker on an older image', () => {
    let vm: string | null;
    const stop = vi.fn(async () => { vm = 'TERMINATING'; });
    const managed = () => createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
      route: async (id) => ({ ...route, installationId: id, workerId: `managed-${id}`, microvmId: 'mvm-native', imageVersion: '9.0' }),
      start: vi.fn(), stop, vmState: async () => vm, imageVersion: '10.0',
      sessions: { get: vi.fn(), pending: async () => [{ id: 'job_' + 'w'.repeat(16) } as never] }, grant: () => undefined,
    } });
    const owner = () => member.mockResolvedValueOnce({ tenant: { status: 'active' }, summary: { role: 'owner' } });
    beforeEach(() => { vm = 'RUNNING'; stop.mockClear(); worker!.imageVersion = '9.0'; worker!.workerId = 'managed-55'; });

    it('tells the console a restart is required, which job a new worker can start for, and who may act', async () => {
      owner();
      expect(await managed().view(caller, 55)).toMatchObject({
        updateAvailable: { from: '9.0', to: '10.0', state: 'required' }, pendingRequest: 'job_' + 'w'.repeat(16), owner: true,
      });
      member.mockResolvedValueOnce({ tenant: { status: 'active' }, summary: { role: 'member' } });
      expect(await managed().view(caller, 55)).toMatchObject({ updateAvailable: { state: 'required' }, owner: false });
      vm = 'TERMINATED';
      expect(await managed().view(caller, 55)).toMatchObject({ updateAvailable: { state: 'stopped' } });
    });

    it('lets only an owner stop an idle outdated worker, and never one with work on it', async () => {
      member.mockResolvedValueOnce({ tenant: { status: 'active' }, summary: { role: 'member' } });
      await expect(managed().restart(caller, 55)).rejects.toThrow('Only an installation owner');
      worker!.active = { jobId: 'job_active0000001', until: now + 30_000 };
      owner();
      await expect(managed().restart(caller, 55)).rejects.toThrow('current subscription job');
      delete worker!.active;
      queued = ['job_queued0000001'];
      owner();
      await expect(managed().restart(caller, 55)).rejects.toThrow('current subscription job');
      expect(stop).not.toHaveBeenCalled();
      queued = [];
      owner();
      expect(await managed().restart(caller, 55)).toMatchObject({ updateAvailable: { state: 'stopping' } });
      expect(stop).toHaveBeenCalledExactlyOnceWith('mvm-native');
    });

    it('stops nothing when the fence loses to a claim or an enqueue, and finishes an earlier fenced restart', async () => {
      fenceCommits = false;
      owner();
      await expect(managed().restart(caller, 55)).rejects.toThrow('changed');
      expect(stop).not.toHaveBeenCalled();
      worker!.fenced = true;
      owner();
      await managed().restart(caller, 55);
      expect(stop).toHaveBeenCalledExactlyOnceWith('mvm-native');
    });

    it('reports no required update while a new VM starts behind another VM\'s placeholder row', async () => {
      const policy = { imageVersion: '10.0', revision: 1, state: 'approved' as const, protocol: 'tenant-browser-1', reason: 'Latest verified image' };
      const api = createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
        route: async (id) => ({ ...route, installationId: id, workerId: `managed-${id}`, microvmId: 'mvm-new', imageVersion: '10.0', generation: 'g2' }),
        start: vi.fn(), stop, vmState: async () => 'RUNNING', imageVersion: '10.0', imagePolicy: async () => policy,
        sessions: { get: vi.fn() }, grant: () => undefined,
      } });
      Object.assign(worker!, { microvmId: 'mvm-retired', imageVersion: '9.0', workerVersion: 'unregistered', auth: 'unavailable', heartbeatAt: 0 });
      const view = await api.view(caller, 55);
      expect(view).not.toHaveProperty('upgrade');
      expect(view).not.toHaveProperty('updateAvailable');
      // On this VM's own row the same version is a real incompatibility.
      Object.assign(worker!, { microvmId: 'mvm-new', imageVersion: '10.0', heartbeatAt: now });
      expect(await api.view(caller, 55)).toMatchObject({ upgrade: { optional: false, reason: 'Worker protocol is not supported by this deployment' } });
    });

    it('refuses while the worker has not registered this VM yet', async () => {
      worker!.microvmId = 'mvm-other';
      owner();
      await expect(managed().restart(caller, 55)).rejects.toThrow('still starting');
      expect(stop).not.toHaveBeenCalled();
    });

    it('refuses to restart a worker that is already on the deployed image', async () => {
      const current = createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
        route: async (id) => ({ ...route, installationId: id, workerId: `managed-${id}`, imageVersion: '10.0' }),
        start: vi.fn(), stop, vmState: async () => 'RUNNING', imageVersion: '10.0', sessions: { get: vi.fn() }, grant: () => undefined,
      } });
      expect(await current.view(caller, 55)).not.toHaveProperty('upgrade');
      owner();
      await expect(current.restart(caller, 55)).rejects.toThrow('already up to date');
      expect(stop).not.toHaveBeenCalled();
    });
  });

  it('does not expose a route or permit changes to an installation without a pinned worker', async () => {
    const service = createNativeSettingsService({ github, mode, workers });
    expect(await service.view(caller, 99)).toEqual({ configured: false, enabled: false, worker: null });
    await expect(service.update(caller, 99, true)).rejects.toThrow('is provisioned for this installation');
    expect(enabled).toBe(false);
  });
  it('keeps the original restart target when another tab replaces it after eligibility evaluation', async () => {
    const oldSession = { generation: 'old-generation', imageVersion: '9', microvmId: 'mvm-old', requestedAt: now };
    const newSession = { generation: 'new-generation', imageVersion: '10', microvmId: 'mvm-new', requestedAt: now };
    let current = oldSession;
    const stop = vi.fn();
    const retire = vi.fn(async (_id: number, generation: string) => {
      if (current.generation !== generation) return false;
      await stop(current.microvmId);
      return true;
    });
    const api = createNativeSettingsService({ github: { ...github, member: vi.fn().mockResolvedValue({ tenant: { status: 'active' }, summary: { role: 'owner' } }) }, mode, now: () => now,
      workers: { ...workers, get: async () => {
        const snapshot = { ...worker!, workerId: 'managed-55', microvmId: current.microvmId, imageVersion: current.imageVersion };
        current = newSession; // Replacement wins after the old eligibility snapshot, before retire.
        return snapshot;
      } },
      managed: { route: async () => ({ ...route, workerId: 'managed-55', ...current }), imageVersion: '10', start: vi.fn(), stop, retire,
        vmState: async () => 'RUNNING', lifecycle: async () => ({ preparing: false, startupFailed: false, retiring: false }),
        sessions: { get: vi.fn(), session: async () => ({ ...current }) }, grant: () => undefined,
      },
    });
    expect(await api.restart(caller, 55)).toMatchObject({ worker: { status: 'connected' } });
    expect(retire).toHaveBeenCalledExactlyOnceWith(55, 'old-generation');
    expect(stop).not.toHaveBeenCalled();
  });
  it('rejects a binding change between the route and the initial session snapshot', async () => {
    const retire = vi.fn();
    const api = createNativeSettingsService({ github: { ...github, member: vi.fn().mockResolvedValue({ tenant: { status: 'active' }, summary: { role: 'owner' } }) }, mode, workers,
      managed: { route: async () => ({ ...route, generation: 'old', microvmId: 'mvm-old' }), start: vi.fn(), stop: vi.fn(), retire,
        sessions: { get: vi.fn(), session: async () => ({ generation: 'new', microvmId: 'mvm-new', imageVersion: '10', requestedAt: now }) }, grant: () => undefined },
    });
    await expect(api.restart(caller, 55)).rejects.toThrow('environment changed');
    expect(retire).not.toHaveBeenCalled();
  });

  it('reports a mandatory policy reason and allows queued-work recovery without mistaking it for active execution', async () => {
    queued = ['waiting-job'];
    worker!.workerVersion = 'tenant-browser-1';
    const service = createNativeSettingsService({ github, mode, workers, now: () => now, managed: {
      route: async () => route, start: vi.fn(), stop: vi.fn(), vmState: async () => 'RUNNING', imageVersion: '10',
      imagePolicy: async () => ({ imageVersion: route.imageVersion, revision: 2, state: 'draining', protocol: 'tenant-browser-1', reason: 'Security upgrade required' }),
      sessions: { get: vi.fn() }, grant: () => undefined,
    } });
    expect(await service.view(caller, 55)).toMatchObject({ upgrade: { reason: 'Security upgrade required', optional: false }, upgradeBlocked: false, worker: { busy: true } });
  });

});
