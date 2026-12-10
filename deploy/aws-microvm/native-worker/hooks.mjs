// Dedicated image entrypoint. Tenant storage is attached only AFTER the build snapshot.
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from './policy.mjs';
import { assertEphemeralHome, startService } from './service.mjs';
import { LOGIN_PORTS, startBrowserLogin } from './browser-login.mjs';
import { assertLoginPortsGuarded, guardReport, guardUids, HOOK_PORT, installLoginPortGuard, nftPath, workerIdentities } from './login-ports.mjs';
import { startProbe } from './probe.mjs';
import { cloudConfig, cloudLogins, runnerEnvironment, startCloudWorker } from './cloud.mjs';

export function bootPayload(text) {
  const p = JSON.parse(text);
  if (!p || typeof p !== 'object') throw new Error('invalid storage references');
  const fields = Object.keys(p).filter((key) => key !== 'cloud').sort().join(',');
  // `smoke: 'job-filter'`: the release smoke's signed-out worker also installs a native job's
  // packet filter before its sign-in listeners, so the smoke reaches them through it. Only on a
  // disposable Cloud session; it only adds a filter.
  const smoke = fields === 'smoke,storage' && p.smoke === 'job-filter' && p.cloud !== undefined;
  const ephemeral = (fields === 'storage' || smoke) && p.storage === 'ephemeral';
  // A persistent worker: Claude's access point, and Codex's own where the image installs Codex.
  const efs = ['accessPointId,fileSystemId', 'accessPointId,codexAccessPointId,fileSystemId'].includes(fields) &&
    typeof p.fileSystemId === 'string' && /^fs-[a-f0-9]{8,40}$/.test(p.fileSystemId) &&
    typeof p.accessPointId === 'string' && /^fsap-[a-f0-9]{8,40}$/.test(p.accessPointId) &&
    (p.codexAccessPointId === undefined || (typeof p.codexAccessPointId === 'string' && /^fsap-[a-f0-9]{8,40}$/.test(p.codexAccessPointId) && p.codexAccessPointId !== p.accessPointId));
  if (!ephemeral && !efs) throw new Error('invalid storage references');
  if (p.cloud !== undefined) cloudConfig(p.cloud);
  return p;
}

/**
 * One startup record on stdout, which the MicroVM ships to CloudWatch: the phase the boot entered,
 * or `ready` once it answered the run hook. Phase names only, never a value; the release smoke
 * reads them to tell a worker still starting from one that is up (native-claude-image-check.ts).
 */
export function startupRecord(phase, report) {
  // A record with a report (the job filter's, a lifecycle call's, the guard's), else a phase marker:
  // the job filter's step is also a phase, and its marker has no report.
  if (report === undefined) return JSON.stringify(phase === 'ready' ? { workerStartup: 'ready' } : { workerStartup: 'phase', phase });
  if (phase === 'job-filter') return JSON.stringify({ workerStartup: 'job-filter', uids: report.uids, endpoints: report.endpoints.length });
  if (phase === 'lifecycle') return JSON.stringify({ workerStartup: 'lifecycle', route: report.route });
  if (phase === 'guard') return JSON.stringify({ workerStartup: 'guard', drops: report.drops, processes: report.processes });
  return JSON.stringify(phase === 'ready' ? { workerStartup: 'ready' } : { workerStartup: 'phase', phase });
}

/**
 * The release smoke's test of a native job's packet filter (bootPayload `smoke`): installs the
 * filter a job on this worker installs (runner/native-config.mjs nativeJobFilter, from the
 * environment its dispatcher gives a job), and lists it back. Throws, failing the boot, if it is
 * not in place. The boot's proof then runs with it installed.
 */
export async function installJobFilterForSmoke(cloudSettings, { load = () => import('/opt/updraft/runner/native-config.mjs'), uids, nft, env = process.env } = {}) {
  let step = 'read the worker identities';
  try {
    uids ??= guardUids();
    nft ??= nftPath();
    step = 'load the runner';
    const { nativeJobFilter } = await load();
    step = 'build';
    const { endpoints, filter } = nativeJobFilter({ env: runnerEnvironment(cloudSettings, { payload: {} }, env, undefined, uids), hookPort: HOOK_PORT, uids, nft });
    step = 'install';
    const installed = filter.install();
    if (!installed.ok) throw new Error(`the sign-in port guard's job filter could not be installed: ${installed.problem}`);
    step = 'check';
    const checked = filter.check();
    if (!checked.ok) throw new Error(`the sign-in port guard's job filter is not in place: ${checked.problems.join('; ')}`);
    return { uids, endpoints };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("the sign-in port guard's job filter")) throw error;
    // Named, so the boot's failure record carries it (a smoke-only step; no credential in it).
    const said = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(`the sign-in port guard's job filter failed (${step}): ${said.split('\n')[0].slice(0, 300)}`, { cause: error });
  }
}

/** Seconds after the boot at which the sign-in guard's drops are logged (the smoke's window). */
export const GUARD_REPORT_SECONDS = [15, 40, 70, 100, 140];

/**
 * Stops what a failed boot started. Never throws: a cleanup failure must not replace the boot's
 * own error, which names the failed step in the startup record.
 */
export async function cleanUp(logins, probe, service) {
  for (const login of logins) {
    try { login.kill(); } catch { /* already gone */ }
  }
  for (const stop of [() => probe?.close(), () => service?.close()]) {
    try { await stop(); } catch (error) { console.error(`Cleanup after a failed boot also failed: ${error instanceof Error ? error.name : 'unknown error'}`); }
  }
}

/** The kind of a boot failure: the error's class name and Node error code, each a bare identifier. */
export function failureKind(error) {
  const plain = (value) => (typeof value === 'string' && /^[A-Za-z_][\w]{0,60}$/.test(value) ? value : undefined);
  const name = error instanceof Error ? plain(error.name) ?? 'Error' : typeof error;
  const code = plain(error?.code);
  return { error: name, ...(code ? { code } : {}) };
}

function progress(phase) {
  process.stdout.write(`${startupRecord(phase)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let service;
  let probe;
  let logins = [];
  let cloud;
  let terminating = false;
  let started = false;
  let pending = false;
  const lifecycleSeen = new Set();
  // Privileged provider lifecycle interface. Application endpoint tokens MUST exclude
  // port 9000; use endpoint-token.mjs and its deployed gateway probe when provisioning.
  const server = http.createServer((request, response) => {
    let phase = 'dispatch';
    void (async () => {
      const route = request.url;
      if (request.method !== 'POST') { response.writeHead(405).end(); return; }
      // Once per route after the boot: the release smoke reads that Lambda's lifecycle calls still
      // reach this port through the packet filters (route names only).
      if (started && !lifecycleSeen.has(route) && ['/ready', '/aws/lambda-microvms/runtime/v1/ready', '/aws/lambda-microvms/runtime/v1/terminate'].includes(route)) {
        lifecycleSeen.add(route);
        process.stdout.write(`${startupRecord('lifecycle', { route })}\n`);
      }
      if (['/ready', '/aws/lambda-microvms/runtime/v1/ready'].includes(route)) { response.writeHead(200).end(); return; }
      if (route === '/aws/lambda-microvms/runtime/v1/run') {
        if (started || pending) { response.writeHead(409).end(); return; }
        pending = true;
        try {
          phase = 'boot-payload'; progress(phase);
          let body = '';
          for await (const chunk of request) {
            body += chunk;
            if (Buffer.byteLength(body) > 16384) throw new Error('oversized lifecycle request');
          }
          const lifecycle = JSON.parse(body);
          const { storage, fileSystemId, accessPointId, codexAccessPointId, cloud: cloudSettings, smoke } = bootPayload(lifecycle.runHookPayload);
          const ephemeral = storage === 'ephemeral';
          // A Cloud session's sign-in listeners trust the gateway, so before any of them, or any
          // CLI process, starts: no local identity but root may reach their ports (login-ports.mjs).
          // Independent of the per-job filter and agent isolation; failing to install fails the boot.
          const signIn = ephemeral && cloudSettings ? cloudLogins(cloudSettings) : [];
          if (signIn.length) {
            phase = 'sign-in-port-guard'; progress(phase);
            await installLoginPortGuard();
          }
          const storageArgs = ephemeral ? ['--ephemeral'] : [fileSystemId, accessPointId, ...(codexAccessPointId ? [codexAccessPointId] : [])];
          phase = 'credential-storage'; progress(phase);
          await new Promise((resolve, reject) => execFile('/bin/sh', ['/opt/updraft/native-worker/mount-home.sh', ...storageArgs],
            { timeout: 45000, maxBuffer: 65536 }, (error, _stdout, stderr) => {
              if (error && ephemeral) {
                const reason = /permission denied|operation not permitted|already exists|not found|wrong fs type/i.exec(stderr)?.[0];
                console.error('Disposable home mount failed' + (reason ? ': ' + reason.toLowerCase() : '.'));
              }
              if (error) reject(error); else resolve();
            }));
          phase = 'worker-config'; progress(phase);
          const config = loadConfig('/etc/updraft-native-worker.json');
          phase = 'repository-isolation'; progress(phase);
          service = await startService(config, undefined, ephemeral ? assertEphemeralHome : undefined);
          try {
            phase = 'health-listener'; progress(phase);
            probe = await startProbe(config);
            // One sign-in listener per login the session holds, each as its own CLI's identity.
            if (signIn.length) {
              // The release smoke: a job's filter in place before any listener, as after a job.
              if (smoke) {
                phase = 'job-filter'; progress(phase);
                process.stdout.write(`${startupRecord('job-filter', await installJobFilterForSmoke(cloudSettings))}\n`);
              }
              phase = 'browser-login-listener'; progress(phase);
              for (const provider of signIn) logins.push(await startBrowserLogin(config, provider));
              // Proved before registration, so before any assignment: every listener refuses the
              // job's and each CLI's identity, in both directions.
              phase = 'sign-in-port-check'; progress(phase);
              await assertLoginPortsGuarded(signIn.map((provider) => LOGIN_PORTS[provider]), workerIdentities(config));
            }
          } catch (error) { await cleanUp(logins, probe, service); throw error; }
          if (cloudSettings) {
            phase = 'cloud-registration'; progress(phase);
            try { cloud = await startCloudWorker(cloudSettings, lifecycle.microvmId, service); }
            catch (error) { await cleanUp(logins, probe, service); throw error; }
          }
          for (const login of logins) login.once('exit', () => {
            if (!terminating) { void cloud?.close(); void service.close(); }
          });
          probe.child.once('exit', () => {
            if (!terminating) {
              console.error('Native worker probe listener exited; worker is unavailable.');
              void cloud?.close();
              void service.close();
            }
          });
          started = true;
          progress('ready');
          if (signIn.length) {
            for (const seconds of GUARD_REPORT_SECONDS) {
              setTimeout(() => {
                try { process.stdout.write(`${startupRecord('guard', guardReport())}\n`); } catch { /* diagnostics only */ }
              }, seconds * 1000).unref();
            }
          }
          response.writeHead(200).end();
        } finally { pending = false; }
        return;
      }
      if (route === '/aws/lambda-microvms/runtime/v1/terminate') {
        terminating = true;
        await cloud?.close();
        for (const login of logins) login.kill();
        await probe?.close();
        await service?.close();
        response.writeHead(200).end();
        return;
      }
      // Suspend/resume is deliberately not enabled by the prototype image recipe. EFS
      // reconnection and ongoing-job semantics must be proven before enabling idle policies.
      response.writeHead(503).end();
    })().catch((error) => {
      const reason = error instanceof Error && [
        'native worker namespace probe failed', 'credential lease failed',
        'credential home already leased or lock unavailable', 'credential lock is not a private regular file', 'credential directory must be a private directory of the credential identity', 'credential home must be private to the Claude account',
        'credential mount needs a private local parent directory', 'disposable Claude home requires a private tmpfs mount',
        'unexpected mount inside the disposable Claude home', 'probe listener exited before readiness',
      ].includes(error.message) || /^the sign-in (port guard|listener)/.test(error.message) ? error.message.slice(0, 500) : undefined;
      // On stdout, which the MicroVM ships to CloudWatch (stderr alone left a failed boot with no log).
      // The error's kind (its class name and Node error code) is never a value, so it is recorded
      // even when the message is not one of the plain ones above.
      const kind = failureKind(error);
      const record = JSON.stringify({ workerStartup: 'failed', phase, ...(reason ? { reason } : {}), ...kind });
      console.error(record);
      process.stdout.write(`${record}
`);
      if (!response.headersSent) response.writeHead(503).end();
    });
  });
  server.listen(9000, '0.0.0.0');
}
