import { randomBytes } from 'node:crypto';
import { type CloudWatchLogsClient, GetLogEventsCommand, ResourceNotFoundException as LogsResourceNotFound } from '@aws-sdk/client-cloudwatch-logs';
import { setTimeout as pause } from 'node:timers/promises';
import {
  CreateMicrovmAuthTokenCommand, GetMicrovmCommand, RunMicrovmCommand, TerminateMicrovmCommand,
  type LambdaMicrovmsClient,
} from '@aws-sdk/client-lambda-microvms';

/** How long a RUNNING worker may take to start its sign-in listener. */
export const LISTENER_WAIT_MS = 90_000;
const LISTENER_POLL_MS = 5000;

/** Polls `opens` until it answers true or `ms` have passed (counted in polls, so a fake clock works). */
export async function untilOpen(opens: () => Promise<boolean>, ms: number, wait: (ms: number) => Promise<unknown>): Promise<boolean> {
  for (let waited = 0; ; waited += LISTENER_POLL_MS) {
    if (await opens()) return true;
    if (waited + LISTENER_POLL_MS > ms) return false;
    await wait(LISTENER_POLL_MS);
  }
}

interface SmokeImage {
  imageArn: string;
  version: string;
  region: string;
  executionRoleArn: string;
  logGroup: string;
  brokerFunctionName: string;
}

/**
 * Prove the signed-out customer entry point without logging in or binding a tenant. With
 * `provider: 'codex'` (#125), the same image started as a Codex session: it accepts the Codex run
 * hook and starts, serves its private `/codex-login` route and refuses Claude's. The socket is
 * closed as soon as it opens, before the worker checks a login or asks OpenAI for a device code.
 */
/**
 * `provider: 'shared'` (docs/shared-subscription-worker.md): the same image started as a session
 * holding both logins. Each sign-in route answers only on its own port, through its own grant.
 */
export async function checkNativeClaudeImage(
  client: LambdaMicrovmsClient,
  image: SmokeImage,
  provider: 'claude' | 'codex' | 'shared' = 'claude',
  { logs, wait = (ms: number) => pause(ms), listenerWaitMs = LISTENER_WAIT_MS }: { logs?: CloudWatchLogsClient; wait?: (ms: number) => Promise<unknown>; listenerWaitMs?: number } = {},
) {
  const label = provider === 'codex' ? 'Codex' : provider === 'shared' ? 'Shared subscription' : 'Claude';
  if (!image.brokerFunctionName) throw new Error('the stack has no BrokerFunctionName output');
  const connectors = `arn:${image.imageArn.split(':')[1]}:lambda:${image.region}:aws:network-connector:aws-network-connector:`;
  // Its own stream, so a failure can name the worker's startup record (hooks.mjs) from it.
  const logStream = `sign-in-smoke/${provider}/${image.version}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const vm = await client.send(new RunMicrovmCommand({
    imageIdentifier: image.imageArn, imageVersion: image.version, executionRoleArn: image.executionRoleArn,
    maximumDurationInSeconds: 300, logging: { cloudWatch: { logGroup: image.logGroup, logStream } },
    ingressNetworkConnectors: [connectors + 'HTTP_INGRESS'], egressNetworkConnectors: [connectors + 'INTERNET_EGRESS'],
    runHookPayload: JSON.stringify({
      storage: 'ephemeral',
      // The Claude smoke also installs a native job's packet filter on the worker, before its
      // sign-in listener (hooks.mjs), so sign-in and the lifecycle calls are checked through it.
      ...(provider === 'claude' ? { smoke: 'job-filter' } : {}),
      cloud: {
        region: image.region, brokerFunctionName: image.brokerFunctionName,
        workerId: 'signed-out-smoke', workerVersion: 'smoke', imageVersion: image.version,
        controlToken: randomBytes(32).toString('base64url'),
        ...(provider === 'codex' ? { provider } : provider === 'shared' ? { logins: ['claude', 'codex'] } : {}),
      },
    }),
  }));
  if (!vm.microvmId) throw new Error('AWS returned no smoke worker ID');
  const id = vm.microvmId;
  const signal = AbortSignal.timeout(180_000);
  let terminated = false;
  const terminate = async () => {
    if (terminated) return;
    terminated = true;
    await client.send(new TerminateMicrovmCommand({ microvmIdentifier: id }), { abortSignal: AbortSignal.timeout(15000) });
  };
  try {
    console.log(`==> checking signed-out worker ${id} (logs: ${image.logGroup})`);
    let address: string | undefined;
    for (;;) {
      const status = await client.send(new GetMicrovmCommand({ microvmIdentifier: id }), { abortSignal: signal });
      if (status.state === 'RUNNING') {
        address = status.endpoint ?? vm.endpoint;
        break;
      }
      if (status.state === 'TERMINATED') throw new Error(`worker terminated during startup: ${status.stateReason ?? 'unknown reason'}`);
      await pause(5000, undefined, { signal });
    }
    if (!address) throw new Error('AWS returned no smoke worker endpoint');
    const endpoint = new URL(address.includes('://') ? address : 'https://' + address);
    if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.on.aws') || endpoint.username ||
        endpoint.password || endpoint.port || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
      throw new Error('AWS returned an unexpected smoke worker endpoint');
    }
    // Each CLI's sign-in listener has its own port (Claude 8081, Codex 8082), run as its own identity.
    const port = provider === 'codex' ? 8082 : 8081;
    const grantFor = async (allowed: number) => {
      const grant = await client.send(new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: id, expirationInMinutes: 5, allowedPorts: [{ port: allowed }],
      }), { abortSignal: signal });
      const granted = grant.authToken?.['X-aws-proxy-auth'];
      if (!granted) throw new Error('AWS returned no browser grant');
      return granted;
    };
    const token = await grantFor(port);
    const hook = await fetch(new URL('/aws/lambda-microvms/runtime/v1/run', endpoint), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'X-aws-proxy-auth': token, 'X-aws-proxy-port': '9000', 'Content-Type': 'application/json' },
      body: '{}',
    });
    await hook.body?.cancel();
    if (![401, 403].includes(hook.status)) throw new Error(`browser grant did not deny the lifecycle port: HTTP ${hook.status}`);
    // RUNNING comes before the worker has finished starting: its sign-in listener starts late in
    // the boot (hooks.mjs), after the port guard, the storage and the service. Wait for it.
    const listening = (t: string, path: '/codex-login' | '/claude-login', p: number) => untilOpen(() => routeOpens(endpoint, t, path, p), listenerWaitMs, wait);
    if (provider === 'codex') {
      if (!await listening(token, '/codex-login', port)) throw new Error('the Codex worker did not serve its sign-in route');
      if (await routeOpens(endpoint, token, '/claude-login', port)) throw new Error('the Codex worker served the Claude sign-in route');
    } else if (provider === 'shared') {
      // Both logins, each only on its own port: Claude's prompt on 8081, Codex's route on 8082.
      const codexToken = await grantFor(8082);
      if (!await listening(codexToken, '/codex-login', 8082)) throw new Error('the shared worker did not serve the Codex sign-in route on its port');
      if (await routeOpens(endpoint, codexToken, '/claude-login', 8082)) throw new Error("the shared worker served Claude's sign-in route on Codex's port");
      if (await routeOpens(endpoint, token, '/codex-login', 8081)) throw new Error("the shared worker served Codex's sign-in route on Claude's port");
      await verifyLoginPrompt(endpoint, token);
    } else {
      // Opening the route does nothing behind it: the socket closes before any message.
      if (!await listening(token, '/claude-login', port)) throw new Error('the browser WebSocket failed to connect');
      await verifyLoginPrompt(endpoint, token);
      // Sign-in passed with the job filter installed. Now that it was, and that Lambda's
      // lifecycle calls still reach the hook port through it: stopping the worker sends its
      // terminate hook, which the worker logs (hooks.mjs).
      if (!logs) throw new Error('the job filter check needs the worker log (no CloudWatch Logs client)');
      await terminate();
      await jobFilterReached(logs, image.logGroup, logStream, wait);
    }
  } catch (error) {
    const startup = logs ? await startupFailure(logs, image.logGroup, logStream, wait) : '';
    throw new Error(`${label} sign-in smoke failed for version ${image.version} (worker ${id}, logs ${image.logGroup} stream ${logStream}): ${error instanceof Error ? error.message : 'unknown error'}${startup}`, { cause: error });
  } finally {
    await terminate();
  }
}

/** The lifecycle call that stopping the worker sends to its hook port (hooks.mjs). */
export const TERMINATE_ROUTE = '/aws/lambda-microvms/runtime/v1/terminate';

/** How long to wait for the worker's job-filter and lifecycle records after sign-in passed. */
export const LIFECYCLE_WAIT_MS = 90_000;

/**
 * Reads the worker's log until it shows the job filter installed (with the worker's identities)
 * and, after it, the terminate hook reaching the hook port (a readiness probe does not count). Throws,
 * naming what is missing, after `ms`.
 */
export async function jobFilterReached(logs: CloudWatchLogsClient, logGroupName: string, logStreamName: string, wait: (ms: number) => Promise<unknown>, ms = LIFECYCLE_WAIT_MS): Promise<{ uids: number[]; route: string }> {
  let filter: { uids: number[] } | undefined;
  let route: string | undefined;
  for (let waited = 0; ; waited += LISTENER_POLL_MS) {
    // Each poll reads the stream from its head, so order within the stream decides.
    filter = undefined;
    route = undefined;
    let nextToken: string | undefined;
    try {
      for (;;) {
        const page = await logs.send(new GetLogEventsCommand({ logGroupName, logStreamName, startFromHead: true, nextToken }));
        for (const event of page.events ?? []) {
          const found = startupRecord(event.message ?? '');
          if (found?.state === 'job-filter') filter = found;
          // The terminate hook itself, not a readiness probe: that is what stopping the worker sends.
          else if (found?.state === 'lifecycle' && filter && found.route === TERMINATE_ROUTE) route = found.route;
        }
        if (!page.nextForwardToken || page.nextForwardToken === nextToken || !page.events?.length) break;
        nextToken = page.nextForwardToken;
      }
    } catch (error) {
      if (!(error instanceof LogsResourceNotFound)) throw error;
    }
    if (filter && route) return { uids: filter.uids, route };
    if (waited + LISTENER_POLL_MS > ms) {
      throw new Error(filter
        ? 'the terminate hook did not reach the worker after its job filter was installed'
        : 'the worker did not record installing the job filter');
    }
    await wait(LISTENER_POLL_MS);
  }
}

/**
 * The worker's startup failure, as hooks.mjs records it: `{"workerStartup":"failed","phase":...,"reason":...}`
 * on its own line. Only those two fields are read and shown, never another line of the log, which
 * can hold a sign-in link. The record can reach CloudWatch a little after the failure, so the
 * stream is read a few times. Empty when it has none (or cannot be read: the failure stands as it is).
 */
export async function startupFailure(logs: CloudWatchLogsClient, logGroupName: string, logStreamName: string, wait: (ms: number) => Promise<unknown>, attempts = 6): Promise<string> {
  let last: string | undefined;
  let ready = false;
  let guard: GuardRecord | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await wait(5000);
    let nextToken: string | undefined;
    try {
      for (;;) {
        const page = await logs.send(new GetLogEventsCommand({ logGroupName, logStreamName, startFromHead: true, nextToken }));
        for (const event of page.events ?? []) {
          const found = startupRecord(event.message ?? '');
          if (found?.state === 'failed') return `; the worker's startup failed in phase ${found.phase}${found.reason ? `: ${found.reason}` : ' (no reason given)'}`;
          if (found?.state === 'ready') ready = true;
          else if (found?.state === 'guard') guard = found;
          else if (found?.state === 'phase') last = found.phase;
        }
        if (!page.nextForwardToken || page.nextForwardToken === nextToken || !page.events?.length) break;
        nextToken = page.nextForwardToken;
      }
    } catch (error) {
      if (!(error instanceof LogsResourceNotFound)) return `; its log stream could not be read (${error instanceof Error ? error.name : 'unknown error'})`;
    }
  }
  const seen = guard ? `; ${describeGuard(guard)}` : '';
  if (ready) return `; the worker had finished starting (no startup failure)${seen}`;
  if (last) return `; the worker logged no startup failure and was still starting, in phase ${last}`;
  return '; the worker logged no startup failure';
}

interface GuardRecord { state: 'guard'; drops: Record<string, number>; processes: { name: string; uid: number; count: number }[] }

/** The guard's drops per port, then every process as name(uid), root's last. */
export function describeGuard(g: GuardRecord): string {
  const drops = Object.entries(g.drops).map(([port, n]) => `${port}=${n}`).join(', ') || 'none counted';
  const procs = [...g.processes].sort((a, b) => Number(a.uid === 0) - Number(b.uid === 0) || a.uid - b.uid)
    .map((p) => `${p.name}(${p.uid})${p.count > 1 ? `x${p.count}` : ''}`).join(', ');
  return `sign-in guard drops: ${drops}; processes: ${procs || 'none listed'}`;
}

/**
 * One startup record (hooks.mjs): `failed` with its phase and a plain-words reason, a `phase` the
 * boot entered, or `ready`. Phase names are plain words only.
 */
export function startupRecord(line: string):
  | { state: 'failed' | 'phase'; phase: string; reason?: string } | { state: 'ready' } | GuardRecord
  | { state: 'job-filter'; uids: number[] } | { state: 'lifecycle'; route: string } | undefined {
  const at = line.indexOf('{"workerStartup":');
  if (at < 0) return undefined;
  try {
    const record = JSON.parse(line.slice(at).trim()) as { workerStartup?: unknown; phase?: unknown; reason?: unknown };
    if (record.workerStartup === 'ready') return { state: 'ready' };
    if (record.workerStartup === 'guard') return guardRecord(record as { drops?: unknown; processes?: unknown });
    if (record.workerStartup === 'job-filter') {
      const uids = (record as { uids?: unknown }).uids;
      return Array.isArray(uids) && uids.length && uids.every((u) => Number.isInteger(u) && u >= 1000) ? { state: 'job-filter', uids: uids as number[] } : undefined;
    }
    if (record.workerStartup === 'lifecycle') {
      const route = (record as { route?: unknown }).route;
      return typeof route === 'string' && /^\/[\w/-]{1,80}$/.test(route) ? { state: 'lifecycle', route } : undefined;
    }
    if (record.workerStartup !== 'failed' && record.workerStartup !== 'phase') return undefined;
    if (typeof record.phase !== 'string' || !/^[a-z-]{1,40}$/.test(record.phase)) return undefined;
    if (record.workerStartup === 'phase') return { state: 'phase', phase: record.phase };
    const said = typeof record.reason === 'string' ? record.reason.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, '[link]').replace(/[^\w .,:;'()/[\]-]/g, '').slice(0, 300) : undefined;
    // Without a plain reason, the error's kind (hooks.mjs failureKind): bare identifiers only.
    const ident = (value: unknown) => (typeof value === 'string' && /^[A-Za-z_]\w{0,60}$/.test(value) ? value : undefined);
    const kind = ident((record as { error?: unknown }).error);
    const code = ident((record as { code?: unknown }).code);
    const reason = said || (kind ? `an unnamed error (${kind}${code ? `, ${code}` : ''})` : undefined);
    return { state: 'failed', phase: record.phase, ...(reason ? { reason } : {}) };
  } catch {
    return undefined;
  }
}

/** Whether the worker accepts a browser socket on `path`; closed at once, so nothing runs behind it. */
async function routeOpens(endpoint: URL, token: string, path: '/codex-login' | '/claude-login', port: number): Promise<boolean> {
  const url = new URL(path, endpoint);
  url.protocol = 'wss:';
  const Socket = WebSocket as unknown as new (url: URL, options: { protocols: string[]; headers: Record<string, string> }) => WebSocket;
  const ws = new Socket(url, {
    protocols: ['lambda-microvms', `lambda-microvms.authentication.${token}`, `lambda-microvms.port.${port}`],
    headers: { Origin: 'null' },
  });
  try {
    return await new Promise<boolean>((resolve, reject) => {
      AbortSignal.timeout(30000).addEventListener('abort', () => reject(new Error(`timed out opening ${path}`)));
      ws.addEventListener('open', () => resolve(true), { once: true });
      ws.addEventListener('error', () => resolve(false), { once: true });
      ws.addEventListener('close', () => resolve(false), { once: true });
    });
  } finally {
    ws.close();
  }
}

async function verifyLoginPrompt(endpoint: URL, token: string) {
  const url = new URL('/claude-login', endpoint);
  url.protocol = 'wss:';
  // Node's WebSocketInit supports the Origin sent by the console's opaque-origin frame.
  const Socket = WebSocket as unknown as new (url: URL, options: { protocols: string[]; headers: Record<string, string> }) => WebSocket;
  const ws = new Socket(url, {
    protocols: ['lambda-microvms', `lambda-microvms.authentication.${token}`, 'lambda-microvms.port.8081'],
    headers: { Origin: 'null' },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = AbortSignal.timeout(75000);
      timeout.addEventListener('abort', () => reject(new Error('timed out waiting for the Claude sign-in link')));
      ws.addEventListener('error', () => reject(new Error('the browser WebSocket failed to connect')), { once: true });
      ws.addEventListener('close', () => reject(new Error('the connection closed before sign-in')), { once: true });
      ws.addEventListener('message', (event) => {
        try {
          const { url: signInUrl } = JSON.parse(String(event.data));
          const link = new URL(signInUrl);
          if (link.origin === 'https://claude.ai' && link.pathname === '/oauth/authorize' && !link.username && !link.password) {
            resolve();
            return;
          }
        } catch { /* Never print the response, which can contain an OAuth link. */ }
        reject(new Error('the worker did not return an official Claude sign-in link'));
      }, { once: true });
    });
  } finally {
    ws.close();
  }
}

/** A guard record (hooks.mjs guardReport), keeping only port numbers, counts, plain names and UIDs. */
function guardRecord(record: { drops?: unknown; processes?: unknown }): GuardRecord | undefined {
  if (!record.drops || typeof record.drops !== 'object' || !Array.isArray(record.processes)) return undefined;
  const drops: Record<string, number> = {};
  for (const [port, n] of Object.entries(record.drops as Record<string, unknown>)) {
    if (/^\d{1,5}$/.test(port) && Number.isInteger(n)) drops[port] = n as number;
  }
  const processes = (record.processes as { name?: unknown; uid?: unknown; count?: unknown }[]).slice(0, 80).flatMap((p) =>
    typeof p?.name === 'string' && /^[\w.:@+/-]{1,32}$/.test(p.name) && Number.isInteger(p.uid) && Number.isInteger(p.count)
      ? [{ name: p.name, uid: p.uid as number, count: p.count as number }] : []);
  return { state: 'guard', drops, processes };
}
