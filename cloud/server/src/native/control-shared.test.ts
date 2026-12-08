import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLauncher, type LaunchSettings, type NativeLaunch } from '../jobs/launch.js';
import { createMemoryStore } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { jobAgentKeys } from '../broker/broker.js';
import { createNativeControl } from './control.js';
import type { NativeRoute } from './route.js';
import type { NativeStore, Worker } from './store.js';

// One subscription session holding both logins (docs/shared-subscription-worker.md): the worker
// reports each login's state; a job is handed out, and kept, only while every login it runs on is
// connected, and the worker is told which of its logins the job runs on.

const route: NativeRoute = { installationId: 55, workerId: 'managed-55', microvmId: 'mvm-shared', imageVersion: '7', generation: 'shared-gen',
  controlSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:updraft/native-workers/test-abcdef' };
const secret = 'worker-control-credential-01234567890123456789';
const settings: LaunchSettings = { region: 'us-east-1', bucket: 'bucket', imageArn: 'byok-image', executionRoleArn: 'role', ingressConnectorArn: 'in', egressConnectorArn: 'out', logGroup: 'log', brokerFunctionName: 'broker', maximumDurationSeconds: 10800, watchdogReserveSeconds: 600 };
const trigger = (label: string) => ({ repositoryId: 9, repository: 'acme/web', label });
const request = (deliveryId: string, label: string) => ({ installationId: 55, deliveryId, body: '{}', payload: {
  action: 'labeled', issue: { number: 12 }, label: { name: label }, sender: { login: 'pat' }, repository: { id: 9, full_name: 'acme/web' },
} });

describe('a shared subscription worker', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let row: Worker | null;
  let clock: number;
  let control: ReturnType<typeof createNativeControl>;
  let launch: ReturnType<typeof createLauncher>;
  const logs: Record<string, unknown>[] = [];
  const input = (op: string, logins: Record<string, string> | undefined, extra = {}) => ({ action: 'worker', op, workerId: route.workerId, token: secret, session: 'session-0123456789',
    microvmId: route.microvmId, auth: logins?.claude ?? 'connected', ...(logins ? { logins } : {}), imageVersion: route.imageVersion, workerVersion: '104', ...extra });
  const binding = (provider: 'claude' | 'codex', triggers: ReturnType<typeof trigger>[]): NativeLaunch => ({
    route, provider, secret: async () => secret,
    mode: async () => ({ enabled: true, revision: 1, routingVersion: provider === 'codex' ? 9 : 4, triggers }),
    workerMode: async () => ({ enabled: true, revision: 1, routingVersion: 4 }),
    readiness: async () => 'ready',
  });

  beforeEach(async () => {
    clock = Date.now(); row = null; logs.length = 0;
    store = createMemoryStore();
    await store.putTenantWithMember({ installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
    // `claude`: Claude only; `codex`: Codex only; `both`: a Claude implementer and a Codex reviewer.
    const keys: Record<string, string[]> = { claude: ['ANTHROPIC_API_KEY'], codex: ['CODEX_API_KEY'], both: ['ANTHROPIC_API_KEY', 'CODEX_API_KEY'] };
    const version = await store.createConfigVersion(55, { sha256: 'x', files: ['config.yaml'], publishedBy: 's', publishedAt: '', dispatch: dispatchRules({
      dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: Object.keys(keys).map((label) => ({ trigger: { label } })) } },
    }, { keysFor: (_repo, workflow) => keys[(workflow as { trigger: { label: string } }).trigger.label] ?? [] }) });
    await store.markConfigReady(55, version as number); await store.activateConfig(55, version as number);
    const workers: NativeStore = {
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
        const jobs = await Promise.all((await store.listRecentJobs(55, 100)).map((j) => store.getJob(j.jobId)));
        return jobs.filter((j) => j?.native && !j.microvmId && j.status !== 'finished').map((j) => j!.jobId).reverse();
      },
      async dequeue() {},
    };
    control = createNativeControl({ store, workers, route, secret: async () => secret, settings, terminateMicrovm: vi.fn(), microvmState: async () => 'RUNNING',
      disabled: async () => false, enabled: async () => true, now: () => clock, log: (entry) => logs.push(entry) });
    launch = createLauncher({ store, settings, resolveNative: async () => binding('claude', [trigger('claude'), trigger('both')]),
      resolveCodex: async () => binding('codex', [trigger('codex'), trigger('both')]),
      imageVersion: async () => '3', putEvent: async () => {}, runMicrovm: vi.fn(),
      quotas: { concurrentJobs: 10, platformConcurrentJobs: 10, jobsPerDay: 100, microvmMinutesPerMonth: 100_000 }, now: () => clock, log: () => {} });
  });

  it('records each login, and refuses a malformed or mismatched report', async () => {
    expect(await control.handle(input('register', { claude: 'connected', codex: 'auth-required' }))).toMatchObject({ ok: true });
    expect(row).toMatchObject({ auth: 'connected', logins: { claude: 'connected', codex: 'auth-required' } });
    expect(await control.handle(input('status', undefined))).toMatchObject({ worker: { logins: { claude: 'connected', codex: 'auth-required' } } });
    for (const logins of [{ claude: 'connected', gemini: 'connected' }, { claude: 'connected', codex: 'signed-in' }, {}]) {
      expect(await control.handle(input('heartbeat', logins as Record<string, string>))).toEqual({ ok: false, error: 'refused' });
    }
    // `auth` is always the first login's (Claude's) on a shared worker.
    expect(await control.handle({ ...input('heartbeat', { claude: 'connected', codex: 'connected' }), auth: 'expired' })).toEqual({ ok: false, error: 'refused' });
  });

  it('runs a Claude job while Codex is signed out, holds a Codex job until Codex signs in, and names each job\'s logins', async () => {
    const claudeJob = (await launch(request('d-claude', 'claude'))).jobId!;
    const codexJob = (await launch(request('d-codex', 'codex'))).jobId!;
    expect((await store.getJob(codexJob))!.native).toMatchObject({ logins: ['codex'] });
    await control.handle(input('register', { claude: 'connected', codex: 'auth-required' }));
    const first = await control.handle(input('poll', { claude: 'connected', codex: 'auth-required' }));
    expect(first).toMatchObject({ busy: true, logins: ['claude'], request: { payload: { broker: { jobId: claudeJob } } } });
    // Codex signing out never cancels the running Claude job.
    expect(await control.handle(input('heartbeat', { claude: 'connected', codex: 'expired' }))).toMatchObject({ busy: true, cancel: false });
    await store.finishJob(claudeJob, 'succeeded', { at: clock });
    expect(await control.complete((await store.getJob(claudeJob))!)).toBe(true);
    // Codex still signed out: its job waits, nothing is handed out.
    expect(await control.handle(input('poll', { claude: 'connected', codex: 'expired' }))).toEqual({ ok: true, busy: false });
    const second = await control.handle(input('poll', { claude: 'connected', codex: 'connected' }));
    expect(second).toMatchObject({ busy: true, logins: ['codex'], request: { payload: { broker: { jobId: codexJob } } } });
    // Claude signing out never cancels the Codex job; Codex signing out does, and says which login.
    expect(await control.handle(input('heartbeat', { claude: 'auth-required', codex: 'connected' }))).toMatchObject({ cancel: false });
    expect(await control.handle(input('heartbeat', { claude: 'connected', codex: 'expired' }))).toMatchObject({ cancel: true });
    expect(logs).toContainEqual(expect.objectContaining({ nativeWorker: 'cancel', jobId: codexJob, reason: 'auth_codex_expired' }));
  });

  it('hands a job on both subscriptions out only with both logins connected, and with neither key', async () => {
    const both = (await launch(request('d-both', 'both'))).jobId!;
    const job = (await store.getJob(both))!;
    expect(job.native).toMatchObject({ workerId: 'managed-55', logins: ['claude', 'codex'], codexRoutingVersion: 9 });
    expect(jobAgentKeys(job)).toEqual([]);
    await control.handle(input('register', { claude: 'connected', codex: 'auth-required' }));
    expect(await control.handle(input('poll', { claude: 'connected', codex: 'auth-required' }))).toEqual({ ok: true, busy: false });
    expect(await control.handle(input('poll', { claude: 'connected', codex: 'connected' }))).toMatchObject({ logins: ['claude', 'codex'] });
    expect(await control.handle(input('heartbeat', { claude: 'expired', codex: 'connected' }))).toMatchObject({ cancel: true });
  });

  it('keeps an older worker\'s messages as they were: no logins, Claude\'s auth, no logins in the assignment', async () => {
    const claudeJob = (await launch(request('d-old', 'claude'))).jobId!;
    await control.handle(input('register', undefined));
    const assignment = await control.handle(input('poll', undefined));
    expect(assignment).toMatchObject({ request: { payload: { broker: { jobId: claudeJob } } } });
    expect(assignment).not.toHaveProperty('logins');
    expect(row).not.toHaveProperty('logins');
  });
});
