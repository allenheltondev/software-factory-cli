import { describe, expect, it } from 'vitest';
import type { Caller } from '../caller.js';
import type { Worker } from '../native/store.js';
import type { WorkerReader } from '../native/wait.js';
import { createMemoryStore, type Job, type Tenant } from '../store/store.js';
import { createStatusService } from './status-service.js';

const caller = { sub: 'u1' } as Caller;
const NOW = Date.now();
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const tenant: Tenant = { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' };
const job = (jobId: string, over: Partial<Job> = {}): Job => ({
  jobId, tokenHash: 'x', installationId: 55, repository: 'acme/web', repositoryId: 9, configVersion: 3, deliveryId: `d-${jobId}`, eventName: 'issues',
  status: 'launched', createdAt: iso(NOW - 2 * HOUR), expiresAt: NOW + HOUR, issue: 26, native: { workerId: 'managed-55' }, ...over,
});
const worker = (over: Partial<Worker> = {}): Worker => ({
  version: 1, installationId: 55, workerId: 'managed-55', session: 's', microvmId: 'mvm-1', imageVersion: '3', workerVersion: '1', auth: 'connected', heartbeatAt: NOW - 1000, ...over,
});
const RUNNING = 'job_running0001';
const WAITING = 'job_waiting0001';

async function setup(w: Worker | null | Error, queued: string[] = [WAITING]) {
  const store = createMemoryStore();
  await store.putTenantWithMember(tenant, { installationId: 55, sub: 'u1', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
  const reads: string[] = [];
  const workers: WorkerReader = {
    get: async (_id, workerId) => { reads.push(workerId); if (w instanceof Error) throw w; return w; },
    queued: async () => queued,
  };
  const service = createStatusService({
    store, workers, now: () => NOW, log: () => {},
    github: { member: async () => ({ tenant, summary: { installationId: 55, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' }, githubLogin: 'Pat' }), installation: async () => null, repositories: async () => ({ tenant: {} as never, repositories: [] }) },
    agentKeys: { list: async () => ({ keys: [], refusals: [] }) },
  });
  return { store, service, reads, view: async (id: string) => (await service.job(caller, 55, id)).job };
}

describe('launched jobs that have not started', () => {
  it('says a subscription job waits for the one worker, behind which job, its place and its deadline', async () => {
    // The worker is connected and well under any launch limit: its one job slot is what is taken.
    const { store, service, reads, view } = await setup(worker({ active: { jobId: RUNNING, until: NOW + 60_000 } }), ['job_other000001', WAITING]);
    await store.putJob(job(RUNNING, { microvmId: 'mvm-1', createdAt: iso(Date.now() - 3 * HOUR) }));
    await store.startJob((await store.getJob(RUNNING))!, NOW + HOUR);
    await store.putJob(job(WAITING));
    const waiting = await view(WAITING);
    expect(waiting).toMatchObject({ status: 'launched', result: 'running', launchedAt: iso(NOW - 2 * HOUR), queuedSeconds: 7200,
      wait: { reason: 'worker_busy', activeJobId: RUNNING, position: 2, queued: 2, waitedSeconds: 7200, deadlineAt: iso(NOW + HOUR) } });
    expect(waiting.startedAt).toBeUndefined();
    const running = await view(RUNNING);
    expect(running.wait).toBeUndefined();
    expect(Date.parse(running.startedAt!)).toBeGreaterThanOrEqual(NOW);
    expect(running.queuedSeconds).toBeGreaterThanOrEqual(3 * 3600 - 1);
    // The list says the same, and reads the worker once for all its jobs.
    await store.putJob(job('job_other000001'));
    reads.length = 0;
    const { jobs } = await service.jobs(caller, 55);
    expect(Object.fromEntries(jobs.map((j) => [j.jobId, j.wait?.position]))).toEqual({ [RUNNING]: undefined, [WAITING]: 2, job_other000001: 1 });
    expect(reads).toEqual(['managed-55']);
  });

  it.each([
    ['worker_offline', null],
    ['worker_offline', worker({ heartbeatAt: NOW - 120_000 })],
    ['worker_offline', worker({ fenced: true })],
    ['login_required', worker({ auth: 'expired' })],
    ['worker_busy', worker({ settling: { jobId: RUNNING } })],
    ['worker_next_poll', worker()],
    ['unknown', new Error('throttled')],
  ] as const)('gives %s as the reason', async (reason, w) => {
    const { store, view } = await setup(w);
    await store.putJob(job(WAITING));
    expect((await view(WAITING)).wait).toMatchObject({ reason, waitedSeconds: 7200 });
  });

  it('says a job with its machine, on either kind of worker, is starting', async () => {
    const { store, view } = await setup(worker({ active: { jobId: WAITING, until: NOW + 60_000 } }), []);
    await store.putJob(job(WAITING, { microvmId: 'mvm-1' }));
    await store.putJob(job('job_standard001', { native: undefined }));
    expect((await view(WAITING)).wait).toMatchObject({ reason: 'starting' });
    expect((await view('job_standard001')).wait).toMatchObject({ reason: 'starting' });
  });

  it('names a paused workflow as the reason', async () => {
    const { store, view } = await setup(worker());
    const stopped = job('job_stopped0001');
    await store.putJob(stopped);
    await store.requestJobStop(stopped, { requestedAt: NOW, by: 'pat', reason: 'stop' }, [26]);
    await store.putJob(job(WAITING));
    expect((await view(WAITING)).wait).toMatchObject({ reason: 'workflow_paused' });
  });

  it('keeps a job that has not started waiting when its pause cannot be read', async () => {
    for (const [w, reason] of [[worker(), 'unknown'], [worker({ active: { jobId: RUNNING, until: NOW + 60_000 } }), 'worker_busy']] as const) {
      const { store, view } = await setup(w);
      await store.putJob(job(WAITING));
      store.getWorkflowPause = async () => { throw new Error('throttled'); };
      expect(await view(WAITING)).toMatchObject({ queuedSeconds: 7200, wait: { reason, position: 1 } });
    }
  });

  it('tells queued, coding, reviewing, waiting and stalled apart once a job runs', async () => {
    const { store, view } = await setup(worker({ active: { jobId: RUNNING, until: NOW + 60_000 } }));
    await store.putJob(job(RUNNING, { microvmId: 'mvm-1' }));
    await store.putJob(job(WAITING));
    await store.startJob((await store.getJob(RUNNING))!, NOW + HOUR);
    const says = async (over: object) => {
      await store.recordJobActivity(RUNNING, { reportedAt: NOW, lastActivityAt: NOW - 30_000, phase: 'agent', ...over });
      return (await view(RUNNING)).activity!;
    };
    expect((await view(WAITING)).activity).toBeUndefined();
    expect((await view(RUNNING)).activity).toMatchObject({ state: 'running' }); // nothing reported yet
    expect(await says({ step: 'implement', agent: 'claude-opus' })).toEqual({ state: 'coding', message: 'claude-opus is coding.', agent: 'claude-opus', lastActivityAt: iso(NOW - 30_000), idleSeconds: 30 });
    expect(await says({ step: 'review', agent: 'codex' })).toMatchObject({ state: 'reviewing' });
    expect(await says({ phase: 'waiting', waitReason: 'usage_limit', waitUntil: NOW + 600_000, lastActivityAt: NOW - 20 * 60_000 })).toMatchObject({ state: 'waiting', waitReason: 'usage_limit', waitUntil: iso(NOW + 600_000) });
    expect(await says({ step: 'implement', lastActivityAt: NOW - 20 * 60_000 })).toMatchObject({ state: 'stalled', idleSeconds: 1200, stopsAt: iso(NOW + 25 * 60_000) });
    await store.finishJob(RUNNING, 'stalled', { at: NOW });
    const done = await view(RUNNING);
    expect(done).toMatchObject({ status: 'finished', result: 'timeout', outcome: 'stalled' });
    expect(done.activity).toBeUndefined();
  });

  it('counts all the time of a job that expired without starting as its wait', async () => {
    const { store, view } = await setup(worker());
    await store.putJob(job(WAITING));
    await store.finishJob(WAITING, 'launch_failed', { at: NOW + HOUR });
    const done = await view(WAITING);
    expect(done).toMatchObject({ status: 'finished', queuedSeconds: 3 * 3600 });
    expect(done.startedAt).toBeUndefined();
    expect(done.durationSeconds).toBeUndefined();
  });

  it('keeps the start on a finished job, so its wait stays apart from its run', async () => {
    const { store, view } = await setup(worker());
    await store.putJob(job(WAITING));
    await store.startJob((await store.getJob(WAITING))!, NOW + HOUR);
    const { startedAt } = (await store.getJob(WAITING))!;
    await store.finishJob(WAITING, 'succeeded', { at: startedAt! + 600_000 });
    const done = await view(WAITING);
    expect(done).toMatchObject({ startedAt: iso(startedAt!), durationSeconds: 600 });
    expect(done.queuedSeconds).toBeGreaterThanOrEqual(7200);
    expect(done.wait).toBeUndefined();
  });
});
