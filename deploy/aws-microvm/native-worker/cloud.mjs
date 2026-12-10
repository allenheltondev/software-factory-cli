import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { guardUids } from './login-ports.mjs';

const LOGINS = ['claude', 'codex'];
/**
 * The cloud worker settings from the run hook. Which subscription logins the VM holds:
 * `logins` (a shared subscription session, docs/shared-subscription-worker.md: `["claude","codex"]`),
 * or the older single-provider forms, `provider: "codex"` for a Codex-only session (#125) and
 * neither for a Claude session, served exactly as before.
 */
export function cloudConfig(c) {
  const fields = c && typeof c === 'object' ? Object.keys(c).filter((k) => k !== 'provider' && k !== 'logins').sort().join(',') : '';
  if (!c || !['brokerFunctionName,controlSecretArn,imageVersion,region,workerId,workerVersion', 'brokerFunctionName,controlToken,imageVersion,region,workerId,workerVersion'].includes(fields) ||
      (c.provider !== undefined && c.provider !== 'codex') ||
      (c.logins !== undefined && (c.provider !== undefined || !Array.isArray(c.logins) || !c.logins.length ||
        c.logins.some((l, i) => !LOGINS.includes(l) || c.logins.indexOf(l) !== i))) ||
      typeof c.workerId !== 'string' || !/^[\w-]{1,64}$/.test(c.workerId) || typeof c.workerVersion !== 'string' || !/^[\w.-]{1,64}$/.test(c.workerVersion) ||
      typeof c.imageVersion !== 'string' || !/^[\w.-]{1,64}$/.test(c.imageVersion) || typeof c.region !== 'string' || !/^[\w-]+-\d$/.test(c.region) ||
      typeof c.brokerFunctionName !== 'string' || !/^[\w:-]{1,200}$/.test(c.brokerFunctionName) ||
      !(typeof c.controlToken === 'string' ? /^[A-Za-z0-9_-]{43}$/.test(c.controlToken) : typeof c.controlSecretArn === 'string' && /^arn:[\w-]+:secretsmanager:[\w-]+:\d{12}:secret:updraft\/native-workers\//.test(c.controlSecretArn))) throw new Error('invalid cloud worker configuration');
  return c;
}

/** Which CLI a single-provider session serves: `codex` only when the run hook says so. */
export const cloudProvider = (config) => config?.provider === 'codex' ? 'codex' : 'claude';
/** Every login this VM's session holds, in a fixed order: Claude's, then Codex's. */
export const cloudLogins = (config) => config?.logins ? LOGINS.filter((l) => config.logins.includes(l)) : [cloudProvider(config)];

/**
 * The logins one assignment runs on the subscription: those Cloud named for the job (sent with the
 * assignment over the control credential, never by the job or its repository) that this VM holds
 * and serves. Undefined when Cloud named none, or one this VM does not have: that job cannot run here.
 */
export function assignmentLogins(config, named, served = cloudLogins(config)) {
  if (!Array.isArray(named) || !named.length || named.some((l, i) => !LOGINS.includes(l) || named.indexOf(l) !== i)) return undefined;
  const held = cloudLogins(config).filter((l) => served.includes(l));
  if (named.some((l) => !held.includes(l))) return undefined;
  return LOGINS.filter((l) => named.includes(l));
}

/**
 * The root job runner's environment. Deliberately no inherited secret, native HOME, Claude
 * overrides or control token. The runner is root and installs the packet filter itself, so its
 * PATH includes the sbin directories: Amazon Linux 2023 installs `nft` as /usr/sbin/nft.
 */
export function runnerEnvironment(config, request, env = process.env, logins = undefined, guarded = undefined) {
  return { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', HOME: '/root', AWS_REGION: config.region,
    UPDRAFT_JOB_UID: '1000', UPDRAFT_JOB_GID: '1000', UPDRAFT_JOB_HOME: '/home/updraft', UPDRAFT_JOB_USER: 'updraft',
    UPDRAFT_NATIVE_WORKER: '1', UPDRAFT_RUN_REQUEST: JSON.stringify(request),
    // The worker's own identities (login-ports.mjs guardUids): the per-job filter drops exactly
    // these on the sign-in and hook ports, as the boot guard does, so the gateway still reaches them.
    ...(guarded ? { UPDRAFT_NATIVE_GUARD_UIDS: guarded.join(',') } : {}),
    // Root-owned, from the run hook and Cloud's assignment, never from the job: which profiles run
    // on the subscription. A shared session names the job's logins; the older forms one provider.
    ...(config.logins ? { UPDRAFT_NATIVE_PROVIDERS: (logins ?? []).join(',') }
      : cloudProvider(config) === 'codex' ? { UPDRAFT_NATIVE_PROVIDER: 'codex' } : {}),
    ...Object.fromEntries(['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE']
      .filter((k) => env[k]).map((k) => [k, env[k]])) };
}

/** A broker call that failed in transport (timeout, throttling, a 5xx, a crashed invocation), not by Cloud's decision. */
export const isTransient = (error) => error?.transient === true;
/**
 * How long a run of transient broker failures may last before the worker stops anyway. Shorter
 * than Cloud's three-minute worker-lost grace (readiness.ts WORKER_LOST_MS): a worker either
 * recovers before Cloud would retire its session, or stops as it always did. That is the idle
 * worker's budget. A running job's assignment lease is only 60 s (control.ts WORKER_LEASE_MS):
 * a heartbeat gap longer than that lets Cloud fence the assignment, the next heartbeat is then
 * refused, and the job stops. So a running job outlives about a minute of broker failures, not two.
 */
export const TRANSIENT_BUDGET_MS = 2 * 60_000;
const MAX_BACKOFF_MS = 30_000;

/** Fail closed on any authoritative or uncertain broker answer: stop polling and let Cloud fence this VM.
 * A transient transport failure of a poll or a heartbeat (a backend redeploy, a throttled or
 * cold broker, #176) is retried with bounded backoff instead: both are idempotent, and Cloud's
 * own state decides what the retry gets. An assignment whose poll response was lost is still
 * held for this worker, so the retried poll is refused and the worker stops, as before.
 * Registration retries as it always did; a settlement is never retried after an uncertain answer.
 * A refusal (fenced, revoked, another generation or session, bad credential) always stops it.
 * Only the root dispatcher holds the control credential. A job gets its own broker token.
 */
export async function startCloudWorker(config, microvmId, service, options = {}) {
  cloudConfig(config);
  if (typeof microvmId !== 'string' || !/^[\w:-]{1,200}$/.test(microvmId)) throw new Error('missing worker microvm id');
  const invoke = options.call ?? await (await import('/opt/updraft/runner/worker-control.mjs')).workerControl(config);
  const call = async (message) => {
    let timer;
    try {
      return await Promise.race([invoke(message), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('worker control request timed out'), { transient: true })), options.callTimeout ?? 15_000);
      })]);
    } finally { clearTimeout(timer); }
  };
  const now = options.now ?? Date.now;
  const budget = options.transientBudget ?? TRANSIENT_BUDGET_MS;
  let failingSince;
  let failures = 0;
  /** A poll or heartbeat that may be retried: its answer, or undefined after a transient failure within budget (backed off). */
  const retryable = async (op) => {
    try {
      const response = await call(message(op));
      failingSince = undefined;
      failures = 0;
      return response;
    } catch (error) {
      if (!isTransient(error) || stopped) throw error;
      failingSince ??= now();
      if (now() - failingSince > budget) throw error;
      failures++;
      const wait = Math.min(interval * 2 ** (failures - 1), options.maxBackoff ?? MAX_BACKOFF_MS);
      console.error(JSON.stringify({ nativeWorker: 'retry', op, reason: 'broker_transient', attempt: failures, waitMs: wait }));
      await pause(wait, undefined, { signal: controller.signal }).catch(() => {});
      return undefined;
    }
  };
  // Read at the first job, as the boot guard read them: a configuration without them already failed the boot.
  let guarded = options.guardUids;
  const launch = options.launch ?? ((request, logins) => {
    guarded ??= guardUids();
    return spawn(process.execPath, ['/opt/updraft/runner/run-job.mjs'], {
      env: runnerEnvironment(config, request, process.env, logins, guarded), stdio: ['ignore', 'inherit', 'inherit'],
    });
  });
  const session = randomUUID();
  const interval = options.interval ?? 10_000;
  const controller = new globalThis.AbortController();
  let stopped = false;
  let child;
  let ended;
  let childDone = false;
  // Set when a job's registry hosts could not be removed after its runner exited: the next
  // iteration stops this worker rather than poll for work with the previous job's rules.
  let egressResetFailed = false;
  // A status probe that cannot tell (a slow or failed `claude auth status`) is probed once more
  // before it is reported: one unreadable probe should not park the next issue (#144). Only a
  // fresh answer is ever sent; an earlier "connected" is never reused in its place.
  // A shared session reports every login it holds, each on its own (`logins`), with `auth` kept as
  // Claude's for readers that know only one. A single-provider session reports its own login as
  // `auth`, exactly as before: a Codex session Codex's, a Claude session (no provider) Claude's.
  const logins = cloudLogins(config);
  const authOf = (provider) => provider === 'codex' ? service.authStatus('codex') : service.authStatus();
  const probeOne = async (provider) => {
    const first = await authOf(provider);
    if (first !== 'unavailable' || stopped) return first;
    await pause(options.authRetryDelay ?? 1_000, undefined, { signal: controller.signal }).catch(() => {});
    return stopped ? first : authOf(provider);
  };
  const probeAll = async (probe) => Object.fromEntries(await Promise.all(logins.map(async (l) => [l, await probe(l)])));
  let states = await probeAll(authOf);
  const probeAuth = async () => { states = await probeAll(probeOne); };
  const message = (op) => ({ op, session, microvmId, auth: states[logins[0]], ...(config.logins ? { logins: { ...states } } : {}),
    imageVersion: config.imageVersion, workerVersion: config.workerVersion });
  const stopChild = async () => {
    if (!child || childDone) return true;
    child.kill('SIGTERM');
    // runJob cancels/reaps its detached Updraft group before reporting completion. Never
    // start another job after a forced root-runner kill; Cloud physically fences the VM.
    let timer;
    let forced = false;
    await Promise.race([ended, new Promise((resolve) => { timer = setTimeout(() => { forced = true; child?.kill('SIGKILL'); resolve(); }, options.stopGrace ?? 25_000); })]);
    clearTimeout(timer);
    return !forced;
  };
  const loop = (async () => {
    try {
      // The provider assigns the VM ID during boot. Give the operator time to pin that
      // ID in the Cloud route, without blocking the lifecycle /run response. Registration
      // alone never leases a job, so retries here cannot duplicate execution.
      for (let attempt = 1; !stopped; attempt++) {
        try { await call(message('register')); break; }
        catch (error) {
          if (attempt >= (options.registrationAttempts ?? 120)) throw error;
          await pause(interval, undefined, { signal: controller.signal });
        }
      }
      while (!stopped) {
        if (egressResetFailed) throw new Error('egress policy reset failed');
        if (child) {
          const status = await retryable('heartbeat');
          if (!status) continue;
          // A cancel for a runner that already exited has nothing left to stop: settle it, and let
          // Cloud's answer decide (a lease it cannot settle still stops this worker). Ending the
          // loop here would strand a healthy shared session until its VM is fenced (#144).
          if (status.cancel && !childDone && !await stopChild()) throw new Error('worker cancellation required a forced kill');
          if (childDone) {
            await ended;
            // Settlement is idempotent. An explicit busy answer can mean Cloud still has
            // its durable release marker after write contention. Wait a bounded number
            // of times without polling or launching another job. Refusals and transport
            // uncertainty still stop the dispatcher immediately.
            let settled;
            for (let attempt = 0; attempt < 3; attempt++) {
              settled = await call(message('settled'));
              if (!settled.busy) break;
              console.log(JSON.stringify({ nativeWorker: 'wait', reason: 'settlement_busy', attempt: attempt + 1 }));
              if (attempt < 2) await pause(interval, undefined, { signal: controller.signal });
            }
            if (settled.busy) throw new Error('runner exited without settling its lease');
            child = undefined;
          }
        } else {
          await probeAuth();
          const response = await retryable('poll');
          if (stopped) break;
          if (!response) continue;
          if (response.request) {
            // The installation's registry hosts for exactly this assignment (#157), applied
            // before the runner starts and removed as soon as it exits. Bound to the job id the
            // broker token is for; anything else leaves the image's hosts only. A failure to apply
            // stops this worker before the job runs.
            // A shared session runs only the logins Cloud named for this job, and only ones it holds.
            let jobLogins;
            if (config.logins) {
              jobLogins = assignmentLogins(config, response.logins, service.providers?.() ?? logins);
              if (!jobLogins) throw new Error('assignment names no login this worker holds');
            }
            service.applyJobEgress?.(response.egress, response.request?.payload?.broker?.jobId);
            child = launch(response.request, jobLogins);
            childDone = false;
            ended = new Promise((resolve) => {
              const finish = () => {
                if (!childDone) {
                  try { service.resetJobEgress?.(); } catch {
                    egressResetFailed = true;
                    console.error('Removing the finished job\'s registry hosts failed; the worker stops before polling again.');
                  }
                }
                childDone = true;
                resolve();
              };
              child.once('close', finish); child.once('error', finish);
            });
          } else if (response.busy) throw new Error('uncertain worker assignment');
        }
        if (!stopped) await pause(interval, undefined, { signal: controller.signal });
      }
    } catch {
      if (!stopped) console.error('Cloud worker stopped; operator recovery and confirmed VM termination required.');
      stopped = true;
      await stopChild();
      try { service.resetJobEgress?.(); } catch { /* the supervisor is going away */ }
      // No more heartbeats: reconciliation fences any outstanding assignment. Do not
      // free its quota slot locally, restart this loop, or launch a BYOK fallback.
    }
  })();
  return { done: loop, async close() { stopped = true; controller.abort(); await stopChild(); await loop; } };
}
