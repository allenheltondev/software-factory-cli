import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLauncher, type LaunchSettings } from '../jobs/launch.js';
import { createMemoryStore, type Job } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { createBroker, jobSessionPolicy, hashToken } from '../broker/broker.js';
import { createReconciler } from '../jobs/reconcile.js';
import { createNativeControl, WORKER_LEASE_MS } from './control.js';
import { nativeJobToken, nativeRoute, type NativeRoute } from './route.js';
import type { NativeStore, Worker } from './store.js';

const route: NativeRoute = { installationId: 55, repositoryId: 9, repository: 'acme/web', labels: ['updraft'], workerId: 'test-worker', microvmId: 'mvm-native', imageVersion: '7', controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/test-abcdef' };
const secret = 'worker-control-credential-01234567890123456789';
const settings: LaunchSettings = { region: 'us-east-1', bucket: 'bucket', imageArn: 'byok-image', executionRoleArn: 'role', ingressConnectorArn: 'in', egressConnectorArn: 'out', logGroup: 'log', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 };
const request = (deliveryId = 'delivery-1') => ({ installationId: 55, deliveryId, body: '{}', payload: {
  action: 'labeled', issue: { number: 12 }, label: { name: 'updraft' }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' },
} });

describe('native worker Cloud dispatch', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let row: Worker | null;
  let workers: NativeStore;
  let clock: number;
  let disabled: boolean;
  let subscriptionEnabled: boolean;
  let state: string;
  let control: ReturnType<typeof createNativeControl>;
  let launch: ReturnType<typeof createLauncher>;
  const runMicrovm = vi.fn();
  const terminateMicrovm = vi.fn();
  const loadSecret = vi.fn<() => Promise<string>>();
  const input = (op: string, extra = {}) => ({ action: 'worker', op, workerId: route.workerId, token: secret, session: 'session-0123456789', microvmId: route.microvmId, auth: 'connected', imageVersion: route.imageVersion, workerVersion: '104', ...extra });
  beforeEach(async () => {
    clock = Date.now(); disabled = false; subscriptionEnabled = true; state = 'RUNNING'; row = null;
    runMicrovm.mockReset().mockResolvedValue({ microvmId: 'mvm-byok' });
    terminateMicrovm.mockReset().mockResolvedValue(undefined);
    loadSecret.mockReset().mockResolvedValue(secret);
    store = createMemoryStore();
    await store.putTenantWithMember({ installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
    const version = await store.createConfigVersion(55, { sha256: 'x', files: ['config.yaml'], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: [{ trigger: { label: 'updraft' } }] } },
    }, { keysFor: () => ['ANTHROPIC_API_KEY'] }) });
    await store.markConfigReady(55, version as number); await store.activateConfig(55, version as number);
    workers = {
      async get() { return row ? structuredClone(row) : null; },
      async put(w, previous) { if ((row?.version ?? null) !== previous) return false; row = structuredClone(w); return true; },
      async assign(job, w, at, until) {
        const fresh = await store.getJob(job.jobId);
        if (!fresh || fresh.stopRequestedAt !== undefined || fresh.status === 'finished' || fresh.microvmId || fresh.expiresAt <= at) return false;
        if (!await workers.put({ ...w, version: w.version + 1, lastWorkAt: at, active: { jobId: job.jobId, until } }, w.version)) return false;
        await store.attachMicrovm(job.jobId, w.microvmId);
        return true;
      },
      async queued() {
        const ids = (await store.listRecentJobs(55, 100)).map((j) => j.jobId);
        const jobs = await Promise.all(ids.map((id) => store.getJob(id)));
        return jobs.filter((j) => j?.native && !j.microvmId).map((j) => j!.jobId);
      },
      async dequeue() {},
    };
    control = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm, microvmState: async () => state, disabled: async () => disabled, enabled: async () => subscriptionEnabled, now: () => clock });
    launch = createLauncher({ store, settings, native: { route, secret: loadSecret, enabled: async () => subscriptionEnabled }, imageVersion: async () => '3',
      putEvent: async () => {}, runMicrovm, quotas: { concurrentJobs: 10, platformConcurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000 }, now: () => clock, log: () => {} });
  });
  const queued = async () => (await store.getJob((await launch(request())).jobId!))!;
  async function assigned() {
    const job = await queued();
    expect(await control.handle(input('register'))).toMatchObject({ ok: true });
    const assignment = await control.handle(input('poll'));
    expect(assignment).toMatchObject({ ok: true, request: { microvmId: route.microvmId, payload: { broker: { jobId: job.jobId } } } });
    return (await store.getJob(job.jobId))!;
  }
  it('is disabled by default and validates operator references', () => {
    expect(nativeRoute('')).toBeUndefined();
    expect(nativeRoute(JSON.stringify(route))).toEqual(route);
    expect(() => nativeRoute(JSON.stringify({ ...route, controlSecretArn: 'claude-token' }))).toThrow();
  });
  it('switches between API-key and subscription routing without deleting keys or bypassing polling controls', async () => {
    subscriptionEnabled = false;
    expect(await launch(request())).toMatchObject({ disposition: 'missing_key' });
    expect(runMicrovm).not.toHaveBeenCalled();
    subscriptionEnabled = true;
    const job = await queued();
    await control.handle(input('register'));
    subscriptionEnabled = false;
    expect(await control.handle(input('poll'))).toMatchObject({ ok: true, busy: false });
    subscriptionEnabled = true;
    expect(await control.handle(input('poll'))).toHaveProperty('request');
    subscriptionEnabled = false;
    expect(await control.handle(input('heartbeat'))).toMatchObject({ cancel: true });
    expect((await store.getJob(job.jobId))?.native?.workerId).toBe(route.workerId);
  });
  it('queues without an API key or BYOK image, deduplicates deliveries and claims once across concurrent polls', async () => {
    const job = await queued();
    expect(job.native?.workerId).toBe(route.workerId); expect(job.agentKeys).toEqual([]);
    expect(runMicrovm).not.toHaveBeenCalled();
    expect(await launch(request())).toMatchObject({ disposition: 'duplicate' });
    await control.handle(input('register'));
    const responses = await Promise.all([control.handle(input('poll')), control.handle(input('poll'))]);
    expect(responses.filter((r) => r.request)).toHaveLength(1);
    expect(row?.active?.jobId).toBe(job.jobId);
    expect(await control.handle(input('poll'))).toMatchObject({ ok: false });
  });
  it.each([false, true])('retains native claims on an ambiguous enqueue (committed: %s)', async (committed) => {
    const putJob = store.putJob.bind(store);
    vi.spyOn(store, 'putJob').mockImplementationOnce(async (job) => {
      if (committed) await putJob(job);
      throw new Error('DynamoDB response lost');
    });
    const result = await launch(request());
    expect(result).toMatchObject({ status: 503, disposition: 'launch_failed' });
    expect(await store.getDeliveryClaim(55, 'delivery-1')).toMatchObject({ jobId: result.jobId });
    expect(await store.listActiveJobs()).toHaveLength(1);
    expect(Boolean(await store.getJob(result.jobId!))).toBe(committed);
    expect(await launch(request())).toMatchObject({ disposition: 'duplicate' });
  });
  it('owns no delivery or quota when secret retrieval fails, and permits immediate redelivery', async () => {
    loadSecret.mockRejectedValueOnce(new Error('Secrets Manager unavailable'));
    const claim = vi.spyOn(store, 'claimDelivery');
    const reserve = vi.spyOn(store, 'reserveJob');
    await expect(launch(request())).rejects.toThrow('Secrets Manager unavailable');
    expect(claim).not.toHaveBeenCalled(); expect(reserve).not.toHaveBeenCalled();
    expect(await store.getDeliveryClaim(55, 'delivery-1')).toBeNull();
    expect(await store.listActiveJobs()).toEqual([]);
    expect(await store.listRecentJobs(55, 10)).toEqual([]);
    expect(await launch(request())).toMatchObject({ status: 202, disposition: 'launched' });
    expect(await store.listActiveJobs()).toHaveLength(1);
    expect(runMicrovm).not.toHaveBeenCalled();
  });
  it('preserves key checks when the route does not select this workflow', async () => {
    const other = createLauncher({ store, settings, native: { route: { ...route, labels: ['other'] }, secret: async () => secret }, imageVersion: async () => '3',
      putEvent: async () => {}, runMicrovm, quotas: { concurrentJobs: 10, platformConcurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000 }, log: () => {} });
    expect(await other(request())).toMatchObject({ disposition: 'missing_key' });
    expect(runMicrovm).not.toHaveBeenCalled();
  });
  it.each(['auth-required', 'expired', 'unavailable'])('does not assign work while auth is %s', async (auth) => {
    await queued(); await control.handle(input('register', { auth }));
    expect(await control.handle(input('poll', { auth }))).toMatchObject({ ok: true, busy: false });
    expect(row?.auth).toBe(auth); expect(row?.active).toBeUndefined();
  });
  it('rejects wrong control credentials, tenant-selected metadata, raw auth and unpinned microVMs', async () => {
    for (const extra of [{ token: 'wrong' }, { workerId: 'other' }, { installationId: 66 }, { rawStatus: '{"token":"secret"}' }, { microvmId: 'another-vm' }]) {
      expect(await control.handle(input('register', extra))).toMatchObject({ ok: false });
    }
    expect(row).toBeNull(); expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('retains capacity after a lost lease until the VM is confirmed terminated; never reassigns the task', async () => {
    const job = await assigned(); clock += WORKER_LEASE_MS + 1;
    expect(await control.canServe(job)).toBe(false);
    const reconcile = createReconciler({ store, native: control, microvmState: async () => state, now: () => clock, log: () => {} });
    expect((await reconcile()).released).toEqual([]);
    expect((await store.listActiveJobs()).map((j) => j.jobId)).toContain(job.jobId);
    expect(row?.fenced).toBe(true); expect(terminateMicrovm).toHaveBeenCalledWith(route.microvmId);
    state = 'TERMINATED'; expect((await reconcile()).released).toContain(job.jobId);
    expect((await store.getJob(job.jobId))?.outcome).toBe('microvm_gone');
    expect(await control.handle(input('register', { session: 'replacement-session-123' }))).toMatchObject({ ok: false });
  });
  it('does not renew a lost assignment through polling, registration or a settled claim', async () => {
    await assigned(); const until = row!.active!.until; clock += 100;
    for (const op of ['poll', 'register', 'settled']) expect(await control.handle(input(op))).toMatchObject({ ok: false });
    expect(row?.active?.until).toBe(until);
  });
  it('cancels queued work without starting a VM; signals active cancellation without extending its deadline', async () => {
    const job = await queued();
    expect(await control.handle({ action: 'worker', op: 'cancel', workerId: route.workerId, token: secret, jobId: job.jobId })).toMatchObject({ ok: true });
    expect((await store.getJob(job.jobId))?.outcome).toBe('canceled');
    expect(await store.listActiveJobs()).toHaveLength(0);
    await launch(request('delivery-2')); await control.handle(input('register')); await control.handle(input('poll'));
    const active = row!.active!; disabled = true; clock += 1000;
    expect(await control.handle(input('heartbeat'))).toMatchObject({ cancel: true });
    expect(row?.active?.until).toBe(active.until);
  });

  it('cancels a queued job while preserving a different active assignment', async () => {
    const active = await assigned();
    const other = await launch(request('delivery-queued'));
    const job = (await store.getJob(other.jobId!))!;
    const stopped = (await store.requestJobStop(job, { requestedAt: clock, by: 'pat', reason: 'stop queue' }, [12]))!;
    expect(await control.stop(stopped)).toBe(true);
    expect(row?.active?.jobId).toBe(active.jobId); expect(row?.fenced).toBeFalsy();
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });

  it('allows cooperative stop, then fences only the unresponsive assignment after its grace period', async () => {
    const job = await assigned();
    const stopped = (await store.requestJobStop(job, { requestedAt: clock, by: 'pat', reason: 'stop' }, [12]))!;
    expect(await control.stop(stopped)).toBe(false);
    expect(await control.handle(input('heartbeat'))).toMatchObject({ cancel: true });
    expect(terminateMicrovm).not.toHaveBeenCalled();
    clock += WORKER_LEASE_MS + 1;
    expect(await control.stop(stopped)).toBe(false);
    expect(row?.fenced).toBe(true); expect(terminateMicrovm).toHaveBeenCalledWith(route.microvmId);
    expect(await store.listActiveJobs()).toHaveLength(1);
    state = 'TERMINATED'; expect(await control.stop(stopped)).toBe(true);
    expect((await store.getJob(job.jobId))?.stop?.reconnectRequired).toBe(true);
    expect((await store.getJob(job.jobId))?.outcome).toBe('canceled');
  });
  it('never terminates a replacement worker or an unrelated assignment from an old stop', async () => {
    const job = await assigned();
    const stopped = (await store.requestJobStop(job, { requestedAt: clock, by: 'pat', reason: 'stop' }, [12]))!;
    row = { ...row!, version: row!.version + 1, microvmId: 'replacement-vm', session: 'replacement-session', active: { jobId: 'job_other0001', until: clock + WORKER_LEASE_MS } };
    clock += WORKER_LEASE_MS + 1;
    await expect(control.stop(stopped)).rejects.toThrow('Cannot identify');
    expect(terminateMicrovm).not.toHaveBeenCalled(); expect(row.fenced).toBeFalsy();
  });
  it('does not report reconnect when cooperative settlement beats the expired-grace fence CAS', async () => {
    const job = await assigned();
    const stopped = (await store.requestJobStop(job, { requestedAt: clock, by: 'pat', reason: 'stop' }, [12]))!;
    // A heartbeat read before the stop may have extended the lease before its CAS landed.
    row!.active!.until += WORKER_LEASE_MS;
    clock += WORKER_LEASE_MS + 1;
    const put = workers.put;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      expect(next.fenced).toBe(true);
      await store.finishJob(job.jobId, 'canceled');
      expect(await control.complete((await store.getJob(job.jobId))!)).toBe(true);
      return put(next, previous);
    });
    expect(await control.stop(stopped)).toBe(false);
    expect((await store.getJob(job.jobId))?.stop).toMatchObject({ confirmedAt: clock, reconnectRequired: false });
    expect(row?.fenced).toBeUndefined(); expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('does not report reconnect when a heartbeat wins a forced-stop CAS', async () => {
    const job = await assigned();
    const stopped = (await store.requestJobStop(job, { requestedAt: clock, by: 'pat', reason: 'stop' }, [12]))!;
    row!.active!.until += WORKER_LEASE_MS; clock += WORKER_LEASE_MS + 1;
    const put = workers.put;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      row = { ...row!, version: row!.version + 1 };
      return put(next, previous);
    });
    expect(await control.stop(stopped)).toBe(false);
    expect((await store.getJob(job.jobId))?.stop?.reconnectRequired).toBeUndefined();
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('expires queued jobs instead of reclaiming their reservation after five minutes', async () => {
    const job = await queued(); clock += 6 * 60_000;
    expect(await control.reconcile(job)).toBe(false);
    expect((await store.listActiveJobs()).map((j) => j.jobId)).toContain(job.jobId);
    clock = job.expiresAt + 1; expect(await control.reconcile(job)).toBe(true);
    expect(await store.listActiveJobs()).toHaveLength(0);
  });
  it('uses the existing broker history and releases a finished lease without terminating the persistent VM', async () => {
    const job = await assigned();
    const assumeRole = vi.fn().mockResolvedValue({ accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't', expiration: new Date(clock + 3600_000).toISOString() });
    const broker = createBroker({ store, native: control, loadSettings: async () => null, github: { createInstallationToken: vi.fn(), getBotUser: vi.fn() }, assumeRole, terminateMicrovm, microvmState: async () => state,
      policy: { bucket: 'bucket', partition: 'aws', region: 'us-east-1', accountId: '123456789012' }, now: () => clock });
    const call = (action: string, extra = {}) => broker({ action, jobId: job.jobId, token: nativeJobToken(secret, job.jobId), ...extra });
    expect(await call('start')).toMatchObject({ ok: true, descriptor: { agentKeySecrets: {} } });
    expect(assumeRole.mock.calls[0]![0].policy).not.toMatch(/ANTHROPIC|native-workers/);
    await call('finish', { outcome: 'succeeded', detail: { prNumber: 18, prUrl: 'https://github.com/acme/web/pull/18', logs: ['run.log'] } });
    expect(await call('terminate')).toMatchObject({ ok: true });
    expect(await call('terminate')).toMatchObject({ ok: true });
    expect(row?.active).toBeUndefined(); expect(terminateMicrovm).not.toHaveBeenCalled();
    expect((await store.listRecentJobs(55, 10))[0]).toMatchObject({ status: 'finished', outcome: 'succeeded', detail: { prNumber: 18 } });
    expect(await store.listActiveJobs()).toHaveLength(0);
    expect(await control.canServe(job)).toBe(false);
  });
  describe("an installation's package registries (#157)", () => {
    const policy = (hosts: unknown[]) => ({ hosts, updatedAt: '2026-11-25T00:00:00.000Z', updatedBy: 'pat' });
    it("hands each assignment its own installation's hosts, bound to that job, and never in a heartbeat", async () => {
      await store.putTenantWithMember({ installationId: 56, accountId: 901, accountLogin: 'other', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 't' },
        { installationId: 56, sub: 't', role: 'owner', githubUserId: 2, githubLogin: 'sam', addedAt: '' });
      expect(await store.putRegistryPolicy(55, policy(['npm.pkg.github.com', '*.artifacts.acme.dev']), 0)).toBe('stored');
      expect(await store.putRegistryPolicy(56, policy(['registry.other.dev']), 0)).toBe('stored');
      const job = await queued();
      await control.handle(input('register'));
      const assignment = await control.handle(input('poll'));
      expect(assignment.egress).toEqual({ jobId: job.jobId, hosts: ['npm.pkg.github.com', '*.artifacts.acme.dev'], version: 1 });
      expect((assignment.request as { payload: { broker: { jobId: string } } }).payload.broker.jobId).toBe(job.jobId);
      expect(JSON.stringify(assignment)).not.toContain('registry.other.dev');
      // A change during the job is saved, and is not sent to the running job.
      expect(await store.putRegistryPolicy(55, policy(['changed.acme.dev']), 1)).toBe('stored');
      const heartbeat = await control.handle(input('heartbeat'));
      expect(heartbeat).toMatchObject({ ok: true, busy: true });
      expect(heartbeat).not.toHaveProperty('egress');
      // The next job gets the list as it is then.
      await store.finishJob(job.jobId, 'succeeded');
      expect(await control.complete((await store.getJob(job.jobId))!)).toBe(true);
      const second = (await store.getJob((await launch(request('delivery-2'))).jobId!))!;
      const next = await control.handle(input('poll'));
      expect(next.egress).toEqual({ jobId: second.jobId, hosts: ['changed.acme.dev'], version: 2 });
    });
    it('sends no hosts, and says why, when the stored list no longer validates', async () => {
      const logs: Record<string, unknown>[] = [];
      control = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm, microvmState: async () => state,
        disabled: async () => disabled, enabled: async () => subscriptionEnabled, now: () => clock, log: (entry) => logs.push(entry) });
      expect(await store.putRegistryPolicy(55, policy(['npm.pkg.github.com', '169.254.169.254']), 0)).toBe('stored');
      const job = await queued();
      await control.handle(input('register'));
      const assignment = await control.handle(input('poll'));
      expect(assignment.egress).toEqual({ jobId: job.jobId, hosts: [], version: 1, problem: 'invalid-stored-policy' });
      expect(logs).toContainEqual({ nativeWorker: 'egress', installationId: 55, jobId: job.jobId, reason: 'invalid-stored-policy' });
    });
    it('sends an empty list when none is saved', async () => {
      const job = await queued();
      await control.handle(input('register'));
      expect((await control.handle(input('poll'))).egress).toEqual({ jobId: job.jobId, hosts: [], version: 0 });
    });
    it('assigns nothing when the list cannot be read', async () => {
      const job = await queued();
      await control.handle(input('register'));
      vi.spyOn(store, 'getRegistryPolicy').mockRejectedValueOnce(new Error('DynamoDB unavailable'));
      await expect(control.handle(input('poll'))).rejects.toThrow('DynamoDB unavailable');
      expect(row?.active).toBeUndefined();
      expect((await store.getJob(job.jobId))?.microvmId).toBeUndefined();
      expect(await control.handle(input('poll'))).toHaveProperty('request');
    });
  });
  it('settles through a heartbeat CAS conflict by reading the worker again', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const finished = (await store.getJob(job.jobId))!;
    const put = workers.put;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, cancel: false });
      return put(next, previous);
    });
    expect(await control.complete(finished)).toBe(true);
    expect(row?.active).toBeUndefined(); expect(row?.settling).toBeUndefined(); expect(row?.fenced).toBeUndefined();
    expect(await store.listActiveJobs()).toEqual([]);
  });
  it('retains quota when every settlement CAS conflicts, then settles on a later retry', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const finished = (await store.getJob(job.jobId))!;
    const release = vi.spyOn(store, 'releaseJob');
    const put = workers.put;
    let conflicts = 3;
    const spy = vi.spyOn(workers, 'put').mockImplementation(async (next, previous) => {
      if (next.settling && conflicts-- > 0) expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true });
      return put(next, previous);
    });
    expect(await control.complete(finished)).toBe(false);
    spy.mockRestore();
    expect(release).not.toHaveBeenCalled();
    expect(row?.active?.jobId).toBe(job.jobId);
    expect(row?.settling).toBeUndefined();
    expect((await store.listActiveJobs()).map((j) => j.jobId)).toContain(job.jobId);
    expect(await store.reserveJob({ installationId: 55, jobId: 'job_competing00001', holdUntil: clock + 1000,
      day: new Date(clock).toISOString().slice(0, 10), month: new Date(clock).toISOString().slice(0, 7),
      quotas: { concurrentJobs: 1, platformConcurrentJobs: 1, jobsPerDay: 100, microvmMinutesPerMonth: 100_000 } })).toMatchObject({ ok: false });
    expect(await control.complete(finished)).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(row?.active).toBeUndefined(); expect(row?.settling).toBeUndefined();
    expect(await store.listActiveJobs()).toEqual([]);
  });
  it('keeps the shared worker for the next issue when a heartbeat lands during completion (#144)', async () => {
    const job = await assigned();
    const broker = createBroker({ store, native: control, loadSettings: async () => null, github: { createInstallationToken: vi.fn(), getBotUser: vi.fn() },
      assumeRole: vi.fn().mockResolvedValue({ accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't', expiration: new Date(clock + 3600_000).toISOString() }),
      terminateMicrovm, microvmState: async () => state, policy: { bucket: 'bucket', partition: 'aws', region: 'us-east-1', accountId: '123456789012' }, now: () => clock });
    const call = (action: string, extra = {}) => broker({ action, jobId: job.jobId, token: nativeJobToken(secret, job.jobId), ...extra });
    await call('start');
    await call('finish', { outcome: 'succeeded' });
    // The worker heartbeats while the broker handles the runner's terminate: before this fix the
    // stop request was written first, the heartbeat answered cancel, and the worker loop ended.
    const heartbeats: Record<string, unknown>[] = [];
    const get = workers.get;
    vi.spyOn(workers, 'get').mockImplementationOnce(async (...args) => {
      heartbeats.push(await control.handle(input('heartbeat')));
      return get(...args);
    });
    expect(await call('terminate')).toMatchObject({ ok: true, terminated: true });
    expect(heartbeats).toEqual([expect.objectContaining({ ok: true, cancel: false })]);
    expect((await store.getJob(job.jobId))?.stopRequestedAt).toBeDefined();
    expect(row).toMatchObject({ session: 'session-0123456789', microvmId: route.microvmId });
    expect(row?.fenced).toBeUndefined(); expect(terminateMicrovm).not.toHaveBeenCalled();
    // The runner has exited: the dispatcher settles, then the next issue goes to the same VM.
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, busy: false });
    expect(await control.handle(input('settled'))).toMatchObject({ ok: true, busy: false });
    clock += 3 * 60_000;
    expect(await control.handle(input('poll'))).toMatchObject({ ok: true, busy: false });
    const next = (await store.getJob((await launch(request('delivery-2'))).jobId!))!;
    expect(await control.handle(input('poll'))).toMatchObject({ ok: true, request: { microvmId: route.microvmId, payload: { broker: { jobId: next.jobId } } } });
    expect(row?.active?.jobId).toBe(next.jobId);
  });
  it('queues an issue labeled while the worker is busy and hands it to the same VM after settlement', async () => {
    const first = await assigned();
    const second = (await store.getJob((await launch(request('delivery-busy'))).jobId!))!;
    expect(second.native?.workerId).toBe(route.workerId); expect(second.microvmId).toBeUndefined();
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, busy: true, cancel: false });
    expect(await control.handle(input('poll'))).toMatchObject({ ok: false });
    await store.finishJob(first.jobId, 'succeeded');
    expect(await control.complete((await store.getJob(first.jobId))!)).toBe(true);
    expect(await control.handle(input('settled'))).toMatchObject({ ok: true, busy: false });
    const next = await control.handle(input('poll'));
    expect(next).toMatchObject({ ok: true, request: { microvmId: route.microvmId, payload: { broker: { jobId: second.jobId } } } });
    expect(await control.handle(input('poll'))).toMatchObject({ ok: false });
    expect(row).toMatchObject({ session: 'session-0123456789', active: { jobId: second.jobId } });
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  // The dispatcher's real contract (worker-control.mjs): any response without ok: true throws,
  // and the loop stops for good. So every answer below must be ok: true.
  const nextJobOnSameVm = async (deliveryId: string) => {
    const next = (await store.getJob((await launch(request(deliveryId))).jobId!))!;
    const assignment = await control.handle(input('poll'));
    expect(assignment).toMatchObject({ ok: true, request: { microvmId: route.microvmId, payload: { broker: { jobId: next.jobId } } } });
    expect(row).toMatchObject({ session: 'session-0123456789', microvmId: route.microvmId, active: { jobId: next.jobId } });
    expect(row?.fenced).toBeUndefined(); expect(terminateMicrovm).not.toHaveBeenCalled();
  };
  it('answers a heartbeat from the winning state when completion commits between its read and write (#144)', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const put = workers.put;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      // The heartbeat has read the active row; the runner's completion lands before it writes.
      expect(await control.complete((await store.getJob(job.jobId))!)).toBe(true);
      return put(next, previous);
    });
    expect(await control.handle(input('heartbeat'))).toEqual({ ok: true, busy: false });
    expect(row?.active).toBeUndefined(); expect(row?.settling).toBeUndefined();
    expect(await control.handle(input('settled'))).toEqual({ ok: true, busy: false });
    await nextJobOnSameVm('delivery-after-race');
  });
  it('answers a heartbeat that loses to the settling transition as busy, not refused', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const put = workers.put;
    let heartbeat: Record<string, unknown> | undefined;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      // complete() has read the active row; a heartbeat lands, then complete's settling write.
      heartbeat = await control.handle(input('heartbeat'));
      return put(next, previous);
    });
    expect(await control.complete((await store.getJob(job.jobId))!)).toBe(true);
    expect(heartbeat).toMatchObject({ ok: true, cancel: false });
    await nextJobOnSameVm('delivery-after-settling');
  });
  const settling = async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const next = { ...row!, version: row!.version + 1, settling: { jobId: job.jobId } };
    delete next.active;
    row = next;
    return (await store.getJob(job.jobId))!;
  };
  type Finalizer = 'terminate' | 'settled' | 'reconcile';
  const finalize = async (who: Finalizer, job: Job) => who === 'terminate' ? control.complete(job)
    : who === 'reconcile' ? control.reconcile(job) : (await control.handle(input('settled'))).ok === true && row?.settling === undefined;
  it.each([
    ['terminate', 'settled'], ['settled', 'terminate'], ['reconcile', 'settled'],
    ['settled', 'reconcile'], ['terminate', 'reconcile'], ['reconcile', 'terminate'],
  ] as [Finalizer, Finalizer][])('lets %s lose its final clear to %s without failing either (#144)', async (loser, winner) => {
    const job = await settling();
    const release = vi.spyOn(store, 'releaseJob');
    const put = workers.put;
    let won: boolean | undefined;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      won = await finalize(winner, job);
      return put(next, previous);
    });
    if (loser === 'settled') expect(await control.handle(input('settled'))).toEqual({ ok: true, busy: false });
    else expect(await finalize(loser, job)).toBe(true);
    expect(won).toBe(true);
    expect(release).toHaveBeenCalled();
    expect(row?.settling).toBeUndefined(); expect(row?.active).toBeUndefined();
    expect(await store.listActiveJobs()).toEqual([]);
    await nextJobOnSameVm(`delivery-${loser}-${winner}`);
  });
  it('settles from the dispatcher when the runner finished but its own terminate never landed', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    expect(await control.handle(input('settled'))).toEqual({ ok: true, busy: false });
    expect((await store.getJob(job.jobId))?.stopRequestedAt).toBeDefined();
    await nextJobOnSameVm('delivery-after-dispatcher-settle');
  });
  it('still refuses a settled claim for a runner that exited without reporting its finish', async () => {
    await assigned();
    expect(await control.handle(input('settled'))).toMatchObject({ ok: false });
    expect(row?.active).toBeDefined();
  });
  it('fails closed when a lost final clear left the worker fenced', async () => {
    const job = await settling();
    const put = workers.put;
    vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      row = { ...row!, version: row!.version + 1, fenced: true };
      return put(next, previous);
    });
    expect(await control.complete(job)).toBe(false);
  });
  it('still cancels an active job whose stop was requested before it finished', async () => {
    const job = await assigned();
    await store.markStopping(job.jobId);
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, cancel: true });
    await store.finishJob(job.jobId, 'canceled');
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, cancel: true });
  });
  it('keeps a durable settlement marker across a release failure, blocks polling, and reconciles it', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const finished = (await store.getJob(job.jobId))!;
    const release = vi.spyOn(store, 'releaseJob').mockImplementationOnce(async () => {
      expect(row?.active).toBeUndefined();
      expect(row?.settling?.jobId).toBe(job.jobId);
      throw new Error('DynamoDB unavailable');
    });
    await expect(control.complete(finished)).rejects.toThrow('DynamoDB unavailable');
    expect(await control.canServe(job)).toBe(false);
    expect((await store.listActiveJobs()).map((j) => j.jobId)).toContain(job.jobId);
    await launch(request('delivery-2'));
    const version = row!.version;
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, busy: true });
    expect(row?.version).toBe(version);
    expect(await control.handle(input('poll'))).toMatchObject({ ok: true, busy: true });
    expect(row?.settling?.jobId).toBe(job.jobId);
    expect(await control.reconcile(finished)).toBe(true);
    expect(release).toHaveBeenCalledTimes(2);
    expect(row?.settling).toBeUndefined();
    expect((await store.listActiveJobs()).map((j) => j.jobId)).not.toContain(job.jobId);
    expect(await control.handle(input('poll'))).toMatchObject({ ok: true, request: { payload: { deliveryId: 'delivery-2' } } });
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('recovers an ambiguous settlement write and a failed final clear without resurrecting the lease', async () => {
    const job = await assigned();
    await store.finishJob(job.jobId, 'succeeded');
    const finished = (await store.getJob(job.jobId))!;
    const release = vi.spyOn(store, 'releaseJob');
    const put = workers.put;
    const writes = vi.spyOn(workers, 'put').mockImplementationOnce(async (next, previous) => {
      expect(await put(next, previous)).toBe(true);
      throw new Error('settlement response lost');
    });
    await expect(control.complete(finished)).rejects.toThrow('settlement response lost');
    expect(release).not.toHaveBeenCalled();
    expect(row?.active).toBeUndefined(); expect(row?.settling?.jobId).toBe(job.jobId);
    // A final clear that keeps failing (not a lost race: nothing else changed the row).
    writes.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    expect(await control.complete(finished)).toBe(false);
    expect(row?.settling?.jobId).toBe(job.jobId);
    expect(await control.canServe(job)).toBe(false);
    // A dispatcher whose runner exited can finish the retained marker after release committed.
    expect(await control.handle(input('settled'))).toMatchObject({ ok: true, busy: false });
    expect(row?.settling).toBeUndefined(); expect(row?.active).toBeUndefined();
    expect(await store.listActiveJobs()).toEqual([]);
    expect(await control.complete((await store.getJob(job.jobId))!)).toBe(true);
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('never grants the job access to the worker secret or Anthropic key, while retaining another required key', () => {
    const policy = jobSessionPolicy({ installationId: 55, configVersion: 1, deliveryId: 'd', native: { workerId: route.workerId }, agentKeys: ['CODEX_API_KEY', 'ANTHROPIC_API_KEY'] } as Job,
      { bucket: 'bucket', partition: 'aws', region: 'us-east-1', accountId: '123456789012' });
    expect(JSON.stringify(policy)).toContain('agent-keys/CODEX_API_KEY-??????');
    expect(JSON.stringify(policy)).not.toMatch(/ANTHROPIC|native-workers|agent-keys\/\*/);
  });
  it('lets an active approved job drain but refuses another assignment after retirement policy changes', async () => {
    const job = await assigned();
    row!.workerVersion = 'tenant-browser-1';
    const gated = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm,
      microvmState: async () => state, disabled: async () => false, now: () => clock,
      imagePolicy: async () => ({ imageVersion: route.imageVersion, revision: 2, state: 'draining', protocol: 'tenant-browser-1', reason: 'Security upgrade required' }) });
    expect(await gated.canServe(job)).toBe(true);
    expect(await gated.canServe({ ...job, imageVersion: 'different' })).toBe(false);
    await store.finishJob(job.jobId, 'succeeded');
    expect(await gated.complete((await store.getJob(job.jobId))!)).toBe(true);
    const waiting = await launch(request('delivery-after-drain'));
    expect(await gated.handle(input('poll', { workerVersion: 'tenant-browser-1' }))).toEqual({ ok: true, busy: false });
    expect((await store.getJob(waiting.jobId!))?.microvmId).toBeUndefined();
    expect(terminateMicrovm).not.toHaveBeenCalled();
  });
  it('denies credentials on emergency revoke, physically fences execution, and preserves queued work', async () => {
    const job = await assigned();
    row!.workerVersion = 'tenant-browser-1';
    const waiting = await launch(request('delivery-after-revoke'));
    terminateMicrovm.mockImplementation(async () => { state = 'TERMINATED'; });
    const gated = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm,
      microvmState: async () => state, disabled: async () => false, now: () => clock,
      imagePolicy: async () => ({ imageVersion: route.imageVersion, revision: 3, state: 'revoked', protocol: 'tenant-browser-1', reason: 'Critical security fix' }) });
    expect(await gated.canServe(job)).toBe(false);
    expect(await gated.reconcile(job)).toBe(true);
    expect(terminateMicrovm).toHaveBeenCalledWith(route.microvmId);
    expect(row?.fenced).toBe(true);
    expect(row?.active).toBeUndefined();
    expect((await store.getJob(job.jobId))?.releasedAt).toBeDefined();
    expect((await store.getJob(waiting.jobId!))?.status).toBe('launched');
    expect((await store.getJob(waiting.jobId!))?.microvmId).toBeUndefined();
  });

  const brokerFor = (job: Job) => {
    const broker = createBroker({ store, native: control, loadSettings: async () => null, github: { createInstallationToken: vi.fn(), getBotUser: vi.fn() },
      assumeRole: vi.fn().mockResolvedValue({ accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't', expiration: new Date(clock + 3600_000).toISOString() }),
      terminateMicrovm, microvmState: async () => state, policy: { bucket: 'bucket', partition: 'aws', region: 'us-east-1', accountId: '123456789012' }, now: () => clock });
    return (action: string, extra = {}) => broker({ action, jobId: job.jobId, token: nativeJobToken(secret, job.jobId), ...extra });
  };
  /** The dispatcher's heartbeats over this long; ends early on the first cancel. */
  const beatFor = async (ms: number) => {
    for (const end = clock + ms; clock < end;) {
      clock += 30_000;
      if ((await control.handle(input('heartbeat'))).cancel) return true;
    }
    return false;
  };
  it('stops a started job that shows no sign of work, says so, and gives the worker to the next one', async () => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    expect(await call('progress', { progress: { phase: 'agent', step: 'implement', agent: 'claude', idleSeconds: 0 } })).toEqual({ ok: true, recorded: true });
    // Still reporting, but the agent has written nothing since.
    expect(await beatFor(40 * 60_000)).toBe(false);
    await call('progress', { progress: { phase: 'agent', step: 'implement', agent: 'claude', idleSeconds: 40 * 60 } });
    expect(await beatFor(10 * 60_000)).toBe(true);
    expect((await store.getJob(job.jobId))?.stalledAt).toBe(clock);
    // Its runner is told to stop, reports and is gone: the session stays signed in and free.
    await call('finish', { outcome: 'terminated' });
    expect(await call('terminate')).toMatchObject({ ok: true });
    expect((await store.listRecentJobs(55, 10))[0]).toMatchObject({ status: 'finished', outcome: 'stalled' });
    expect(await store.listActiveJobs()).toHaveLength(0);
    expect(await store.getWorkflowPause(55, 9, 12)).toBeNull();
    expect(terminateMicrovm).not.toHaveBeenCalled();
    const next = (await launch(request('delivery-2'))).jobId!;
    expect(await control.handle(input('poll'))).toMatchObject({ request: { payload: { broker: { jobId: next } } } });
  });
  it('fences the worker of a stalled job whose runner does not stop either, and still frees its capacity', async () => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    await call('progress', { progress: { phase: 'working', idleSeconds: 0 } });
    expect(await beatFor(50 * 60_000)).toBe(true);
    clock += WORKER_LEASE_MS + 1; state = 'TERMINATED';
    expect(await control.reconcile((await store.getJob(job.jobId))!)).toBe(true);
    expect((await store.getJob(job.jobId))?.outcome).toBe('stalled');
    expect(await store.listActiveJobs()).toHaveLength(0);
  });
  it('never calls a job stalled that waits for a usage limit, keeps showing work, or whose runner reports nothing', async () => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    expect(await beatFor(60 * 60_000)).toBe(false); // an image from before progress reports
    await call('progress', { progress: { phase: 'waiting', waitReason: 'usage_limit', waitSeconds: 40 * 60, idleSeconds: 0 } });
    expect(await beatFor(60 * 60_000)).toBe(false);
    await call('progress', { progress: { phase: 'agent', idleSeconds: 5 } });
    expect(await beatFor(30 * 60_000)).toBe(false);
  });

  it.each([
    ['resumed work', { phase: 'agent', step: 'review', agent: 'codex', idleSeconds: 0 }],
    ['a usage-limit wait', { phase: 'waiting', waitReason: 'usage_limit', waitSeconds: 1800, idleSeconds: 3000 }],
  ])('does not cancel a job whose report of %s lands between reading it and marking it stalled', async (_what, progress) => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    await call('progress', { progress: { phase: 'agent', step: 'implement', agent: 'claude', idleSeconds: 0 } });
    expect(await beatFor(44.5 * 60_000)).toBe(false);
    clock += 45_000;
    // The report commits just before the mark, within the lease the last heartbeat renewed.
    const mark = store.markStalled.bind(store);
    const marked = vi.spyOn(store, 'markStalled').mockImplementationOnce(async (...args) => {
      expect(await call('progress', { progress })).toMatchObject({ ok: true });
      return mark(...args);
    });
    expect(await control.handle(input('heartbeat'))).toMatchObject({ ok: true, cancel: false });
    expect(marked).toHaveBeenCalledOnce();
    const after = (await store.getJob(job.jobId))!;
    expect(after.stalledAt).toBeUndefined(); expect(after.stopRequestedAt).toBeUndefined();
    expect(after.activity).toMatchObject({ phase: progress.phase });
    expect(await beatFor(10 * 60_000)).toBe(false);
  });
  it('still cancels when the report that lands meanwhile shows no work either', async () => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    await call('progress', { progress: { phase: 'agent', idleSeconds: 0 } });
    expect(await beatFor(44.5 * 60_000)).toBe(false);
    clock += 45_000;
    const mark = store.markStalled.bind(store);
    vi.spyOn(store, 'markStalled').mockImplementationOnce(async (...args) => {
      await call('progress', { progress: { phase: 'agent', idleSeconds: 46 * 60 } });
      return mark(...args);
    });
    expect(await control.handle(input('heartbeat'))).toMatchObject({ cancel: true });
    expect((await store.getJob(job.jobId))?.stalledAt).toBe(clock);
  });

  it('finds a job that hangs after its usage-limit wait ended, however often its runner repeats the wait', async () => {
    const job = await assigned();
    const call = brokerFor(job);
    await call('start');
    const from = clock;
    const report = () => call('progress', { progress: { phase: 'waiting', waitReason: 'usage_limit', idleSeconds: (clock - from) / 1000, waitSeconds: (from + 30 * 60_000 - clock) / 1000 } });
    let canceled = false;
    while (!canceled && clock < from + 3 * 3600_000) {
      expect(await report()).toMatchObject({ ok: true });
      canceled = await beatFor(60_000);
    }
    expect(canceled).toBe(true);
    // 45 minutes after the wait ended, not after it began.
    expect((clock - from) / 60_000).toBeCloseTo(75, 0);
  });

  it('recovers a never-started queued job after replacement with a fresh per-job token and unchanged deadline', async () => {
    const job = await queued();
    await store.putJob({ ...job, native: { ...job.native!, generation: 'old-generation' } });
    const replacement = { ...route, generation: 'new-generation', imageVersion: '8', microvmId: 'mvm-new' };
    workers.rebindQueued = vi.fn(async (old, target, tokenHash) => {
      await store.putJob({ ...old, imageVersion: target.imageVersion, native: { ...old.native!, generation: target.generation }, tokenHash });
      return true;
    });
    const nextSecret = 'new-control-credential-01234567890123456789';
    const next = createNativeControl({ store, workers, route: replacement, secret: async () => nextSecret, settings, terminateMicrovm,
      microvmState: async () => state, disabled: async () => false, now: () => clock });
    const message = (op: string) => ({ ...input(op), token: nextSecret, session: 'new-session-0123456', microvmId: replacement.microvmId, imageVersion: replacement.imageVersion });
    expect(await next.handle(message('register'))).toMatchObject({ ok: true });
    expect(await next.handle(message('poll'))).toMatchObject({ request: { microvmId: 'mvm-new', payload: { broker: { jobId: job.jobId } } } });
    const rebound = (await store.getJob(job.jobId))!;
    expect(rebound.expiresAt).toBe(job.expiresAt);
    expect(rebound.tokenHash).toBe(hashToken(nativeJobToken(nextSecret, job.jobId)));
    expect(rebound.tokenHash).not.toBe(job.tokenHash);
    expect(rebound.native?.generation).toBe('new-generation');
    expect(rebound.imageVersion).toBe('8');
  });

});
