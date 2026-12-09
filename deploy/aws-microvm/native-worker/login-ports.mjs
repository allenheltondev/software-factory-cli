// The sign-in listeners' loopback guard, from boot (docs/shared-subscription-worker.md).
//
// Each CLI's sign-in listener (Claude's 8081, Codex's 8082) runs as that CLI's own identity and
// trusts the MicroVM gateway to have authenticated whoever reaches it. So none of the worker's
// own non-root identities may connect to either: a compromised Claude-identity process must not
// drive Codex's sign-in, nor the other way round, and neither may a job. Those identities (the
// job's and each CLI's) are dropped by UID. Not "every UID but root": the gateway's forwarder
// delivers the browser's connection, and Lambda's lifecycle calls, over loopback as a non-root
// user that is not one of the worker's processes, so that rule refused every sign-in. The per-job packet filter
// (runner/isolation.mjs) also drops these ports, but only while a job runs and only with agent
// isolation on. This guard is its own root-owned nftables table, installed before any listener
// or CLI process starts, never removed while the VM lives, and proved before the worker
// registers: every non-root identity is refused on every listening port, both directions, while
// root still reaches each (so the refusal is the filter's, not a listener that is not up). If
// any of that fails, the boot fails: the worker never registers and gets no work.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { spawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import { identityCommand } from './service.mjs';
import { trustedFile } from './policy.mjs';
import { LOGIN_PORTS } from './browser-login.mjs';

export const LOGIN_PORT_TABLE = 'updraft_login_ports';
const PORTS = Object.values(LOGIN_PORTS);
/** The lifecycle hooks (hooks.mjs): Lambda's to call from outside, never a local non-root process. */
export const HOOK_PORT = 9000;
const CONNECT_MS = 1500;

/**
 * `nft` by its absolute path: the boot hook's PATH has no sbin directories, and Amazon Linux 2023
 * installs it as /usr/sbin/nft (the runner, which sets its own PATH, finds it there too).
 */
export function nftPath(exists = existsSync) {
  return ['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft'].find((candidate) => exists(candidate)) ?? '/usr/sbin/nft';
}

/**
 * The worker's own non-root identities (the job's, Claude's and, where installed, Codex's), read
 * from the root-owned worker configuration before the boot can load all of it (loadConfig also
 * checks the credential homes, which are not mounted yet). Throws, failing the boot, without them.
 */
export function guardUids(file = '/etc/updraft-native-worker.json', { trusted = trustedFile, read = readFileSync } = {}) {
  trusted(file);
  const c = JSON.parse(read(file, 'utf8'));
  const uids = [c.workerUid, c.claudeUid, ...(c.codexUid === undefined ? [] : [c.codexUid])];
  if (uids.some((uid) => !Number.isInteger(uid) || uid < 1000)) throw new Error('the sign-in port guard has no worker identities to drop');
  return uids;
}

/** Installs and checks the guard (the sign-in ports and the hook port). Throws, failing the boot, if it is not in place. */
export async function installLoginPortGuard({ load = () => import('/opt/updraft/runner/isolation.mjs'), nft = nftPath(), uids = guardUids() } = {}) {
  const { createNftFilter } = await load();
  const filter = createNftFilter({ endpoints: [], hookPort: HOOK_PORT, localPorts: PORTS, uids, table: LOGIN_PORT_TABLE, nft });
  const installed = filter.install();
  if (!installed.ok) throw new Error(`the sign-in port guard could not be installed: ${installed.problem}`);
  const checked = filter.check();
  if (!checked.ok) throw new Error(`the sign-in port guard is not in place: ${checked.problems.join('; ')}`);
  return filter.describe();
}

/** The addresses a local process could reach a listener on: loopback and the VM's own IPv4 addresses. */
export function localAddresses(interfaces = os.networkInterfaces()) {
  const own = Object.values(interfaces).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  return ['127.0.0.1', ...new Set(own)];
}

/** Whether a TCP connection to host:port opens within the timeout, from this process. */
export function connects(host, port, timeoutMs = CONNECT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// Run as another identity: prints "open" or "closed", nothing else.
export const PROBE = `const s=require('net').connect({host:process.argv[1],port:Number(process.argv[2])});` +
  `const t=setTimeout(()=>{s.destroy();process.stdout.write('closed')},${CONNECT_MS});` +
  `s.once('connect',()=>{clearTimeout(t);s.destroy();process.stdout.write('open')});` +
  `s.once('error',()=>{clearTimeout(t);process.stdout.write('closed')})`;

/**
 * Whether `uid` can open host:port: a short probe run as that identity, never as root. Anything
 * but a plain "closed" (a probe that could not run, say) counts as reachable: fail closed.
 */
export function connectsAs(uid, gid, host, port, launch = spawn) {
  return new Promise((resolve) => {
    const [command, argv] = identityCommand(uid, gid, process.execPath, ['-e', PROBE, host, String(port)]);
    const child = launch(command, argv, { cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), CONNECT_MS * 4);
    child.once('error', () => { clearTimeout(timer); resolve(true); });
    child.once('close', () => { clearTimeout(timer); resolve(out !== 'closed'); });
  });
}

/**
 * Proves the guard on the listeners that are up: each of `ports` is reachable from root and
 * refused to every identity in `identities` (the job's and each CLI's) on every local address.
 * Throws, failing the boot, naming what was reachable.
 */
export async function assertLoginPortsGuarded(ports, identities, deps = {}) {
  const { addresses = localAddresses(), asRoot = connects, asIdentity = connectsAs } = deps;
  if (!ports.length) throw new Error('no sign-in listener to prove the guard on');
  const problems = [];
  for (const port of ports) {
    if (!PORTS.includes(port)) throw new Error(`${port} is not a sign-in port`);
    if (!await asRoot('127.0.0.1', port)) problems.push(`the sign-in listener on ${port} is not reachable from root, so its guard cannot be proved`);
  }
  const probes = ports.flatMap((port) => identities.flatMap(({ name, uid, gid }) => addresses.map((host) => ({ port, name, uid, gid, host }))));
  const reached = await Promise.all(probes.map(async (p) => ((await asIdentity(p.uid, p.gid, p.host, p.port)) ? p : undefined)));
  for (const p of reached.filter(Boolean)) problems.push(`the ${p.name} identity reached the sign-in listener on ${p.host}:${p.port}`);
  if (problems.length) throw new Error(`the sign-in port guard does not hold: ${problems.join('; ')}`);
}

/** The non-root identities on a native worker: the job's and each installed CLI's. */
export function workerIdentities(config) {
  return [
    { name: 'job', uid: config.workerUid, gid: config.workerGid },
    { name: 'Claude', uid: config.claudeUid, gid: config.claudeGid },
    ...(config.codexUid === undefined ? [] : [{ name: 'Codex', uid: config.codexUid, gid: config.codexGid }]),
  ];
}

/**
 * The guard's drop counters from an `nft list table` listing: packets dropped per guarded port
 * (each rule is `... tcp dport <port> counter packets <n> bytes <m> drop`). Numbers only.
 */
export function guardDrops(listing) {
  const drops = {};
  for (const [, port, packets] of `${listing}`.matchAll(/dport (\d+) counter packets (\d+) /g)) {
    drops[port] = (drops[port] ?? 0) + Number(packets);
  }
  return drops;
}

/**
 * Every process on the VM as its name (the kernel's 15-character comm, never its arguments,
 * which can hold a value) and real UID, from /proc/<pid>/status. Counted per name and UID.
 */
export function processIdentities({ procRoot = '/proc', readdir = readdirSync, read = readFileSync } = {}) {
  const seen = new Map();
  for (const pid of readdir(procRoot).filter((d) => /^\d+$/.test(d))) {
    let status;
    try { status = read(`${procRoot}/${pid}/status`, 'utf8'); } catch { continue; }
    // Kernel threads (kthreadd, pid 2, and its children) are not who connects.
    if (pid === '2' || /^PPid:\s*2$/m.test(status) || /^Kthread:\s*1$/m.test(status)) continue;
    const name = /^Name:\s*(.*)$/m.exec(status)?.[1]?.trim();
    const uid = Number(/^Uid:\s*(\d+)/m.exec(status)?.[1]);
    if (!name || !Number.isInteger(uid)) continue;
    const key = `${name}\u0000${uid}`;
    seen.set(key, { name, uid, count: (seen.get(key)?.count ?? 0) + 1 });
  }
  return [...seen.values()].sort((a, b) => a.uid - b.uid || a.name.localeCompare(b.name)).slice(0, 80);
}

/**
 * What the guard has dropped, and who runs on the VM: logged a few times after the boot so a
 * failed release smoke can tell a guard that drops the gateway's connections from a listener the
 * gateway never tries (native-claude-image-check.ts). Counters and process names only.
 */
export function guardReport({ nft = nftPath(), spawnSync = nodeSpawnSync, processes = processIdentities } = {}) {
  const drops = {};
  for (const family of ['ip', 'ip6']) {
    const listed = spawnSync(nft, ['list', 'table', family, LOGIN_PORT_TABLE], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (listed.status !== 0) continue;
    for (const [port, packets] of Object.entries(guardDrops(listed.stdout))) drops[port] = (drops[port] ?? 0) + packets;
  }
  let running = [];
  try { running = processes(); } catch { /* the drops still say what they say */ }
  return { drops, processes: running };
}
