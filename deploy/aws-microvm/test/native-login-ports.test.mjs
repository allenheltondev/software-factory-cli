import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createNftFilter } from '../image/runner/isolation.mjs';
import { LOGIN_PORT_TABLE, nftPath, assertLoginPortsGuarded, connects, connectsAs, guardUids, installLoginPortGuard, localAddresses, workerIdentities } from '../native-worker/login-ports.mjs';

const config = { workerUid: 990, workerGid: 990, claudeUid: 991, claudeGid: 991, codexUid: 992, codexGid: 992 };
const identities = workerIdentities(config);

describe('sign-in port guard, from boot', () => {
  const uids = [990, 991, 992];

  it("installs its own table dropping the worker identities' loopback traffic to both sign-in ports, and checks it", async () => {
    const created = [];
    const filter = { install: vi.fn(() => ({ ok: true })), check: vi.fn(() => ({ ok: true, problems: [] })), describe: () => ({ table: LOGIN_PORT_TABLE }) };
    await installLoginPortGuard({ load: async () => ({ createNftFilter: (o) => { created.push(o); return filter; } }), nft: '/usr/sbin/nft', uids });
    expect(created).toEqual([{ endpoints: [], hookPort: 9000, localPorts: [8081, 8082], uids, table: 'updraft_login_ports', nft: '/usr/sbin/nft' }]);
    expect(filter.install).toHaveBeenCalledOnce();
    expect(filter.check).toHaveBeenCalledOnce();
  });

  it("builds rules that drop the job's and each CLI's uid on loopback for 8081, 8082 and the hook port, and nothing else", async () => {
    let script = '';
    const spawnSync = vi.fn((_nft, args) => {
      if (args[0] === '-f') script += fs.readFileSync(args[1], 'utf8');
      return { status: 0, stdout: '', stderr: '' };
    });
    const created = [];
    await expect(installLoginPortGuard({ load: async () => ({ createNftFilter: (o) => { created.push(o); return createNftFilter({ ...o, spawnSync }); } }), uids: [992, 990, 991] }))
      .rejects.toThrow('is not in place');
    expect(script).toContain('table ip updraft_login_ports');
    expect(script).toContain('meta skuid { 990, 991, 992 } oifname "lo" tcp dport 8081 counter drop');
    expect(script).toContain('meta skuid { 990, 991, 992 } oifname "lo" tcp dport 8082 counter drop');
    expect(script).toContain('meta skuid { 990, 991, 992 } oifname "lo" tcp dport 9000 counter drop');
    // Not every uid but root: the gateway's forwarder, a non-root user, must still reach them.
    expect(script).not.toContain('skuid != 0');
    expect(script).not.toMatch(/daddr/);
    // A separate table: the per-job filter's install and removal never touch it.
    expect(script).not.toContain('updraft_isolation');
  });

  it('fails the boot when the guard cannot be installed or is not in place', async () => {
    const load = (filter) => async () => ({ createNftFilter: () => filter });
    await expect(installLoginPortGuard({ load: load({ install: () => ({ ok: false, problem: 'no CAP_NET_ADMIN' }), check: vi.fn() }), uids }))
      .rejects.toThrow('could not be installed: no CAP_NET_ADMIN');
    await expect(installLoginPortGuard({ load: load({ install: () => ({ ok: true }), check: () => ({ ok: false, problems: ['no rule drops non-root traffic to local port 8082'] }) }), uids }))
      .rejects.toThrow('not in place: no rule drops non-root traffic to local port 8082');
  });
});

describe("the guard's identities", () => {
  const at = (c) => guardUids('/etc/w.json', { trusted: () => {}, read: () => JSON.stringify(c) });
  it("are the job's, Claude's and, where installed, Codex's uids, from the trusted worker config", () => {
    expect(at({ workerUid: 1000, claudeUid: 1001, codexUid: 1002 })).toEqual([1000, 1001, 1002]);
    expect(at({ workerUid: 1000, claudeUid: 1001 })).toEqual([1000, 1001]);
    const untrusted = () => { throw new Error('worker installation must be root-owned'); };
    expect(() => guardUids('/etc/w.json', { trusted: untrusted, read: () => '{}' })).toThrow('root-owned');
  });
  it('fail the boot without a usable identity: never a guard that drops nobody, or root', () => {
    for (const c of [{ claudeUid: 1001 }, { workerUid: 0, claudeUid: 1001 }, { workerUid: 1000, claudeUid: '1001' }, { workerUid: 1000, claudeUid: 1001, codexUid: 5 }]) {
      expect(() => at(c)).toThrow('no worker identities');
    }
  });
});

describe('the nft binary at boot', () => {
  it('is found by absolute path, since the boot hook has no sbin on its PATH', () => {
    expect(nftPath((p) => p === '/usr/sbin/nft')).toBe('/usr/sbin/nft');
    expect(nftPath((p) => p === '/sbin/nft')).toBe('/sbin/nft');
    // Nothing found: still an absolute path, so a failure names it rather than searching PATH.
    expect(nftPath(() => false)).toBe('/usr/sbin/nft');
  });
});

describe('proving the guard before registration', () => {
  const addresses = ['127.0.0.1', '10.0.0.5'];

  it('passes when root reaches each listener and every identity is refused on every address, both directions', async () => {
    const asIdentity = vi.fn(async () => false);
    await assertLoginPortsGuarded([8081, 8082], identities, { addresses, asRoot: async () => true, asIdentity });
    const probed = asIdentity.mock.calls.map(([uid, , host, port]) => `${uid}@${host}:${port}`);
    // Claude's identity against Codex's listener and Codex's against Claude's, the job against both.
    for (const uid of [990, 991, 992]) for (const host of addresses) for (const port of [8081, 8082]) expect(probed).toContain(`${uid}@${host}:${port}`);
    expect(probed).toHaveLength(12);
  });

  it('fails the boot naming each identity that reached a listener', async () => {
    const asIdentity = async (uid, _gid, host, port) => uid === 991 && port === 8082 && host === '10.0.0.5';
    await expect(assertLoginPortsGuarded([8081, 8082], identities, { addresses, asRoot: async () => true, asIdentity }))
      .rejects.toThrow('the Claude identity reached the sign-in listener on 10.0.0.5:8082');
  });

  it('fails when root cannot reach a listener: a refusal then proves nothing', async () => {
    await expect(assertLoginPortsGuarded([8082], identities, { addresses, asRoot: async () => false, asIdentity: async () => false }))
      .rejects.toThrow('not reachable from root, so its guard cannot be proved');
  });

  it('refuses ports that are not sign-in ports, and an empty set', async () => {
    await expect(assertLoginPortsGuarded([22], identities, { addresses, asRoot: async () => true, asIdentity: async () => false })).rejects.toThrow('not a sign-in port');
    await expect(assertLoginPortsGuarded([], identities, { addresses })).rejects.toThrow('no sign-in listener');
  });

  it('lists the job identity and each installed CLI, and only Claude where Codex is not installed', () => {
    expect(identities.map((i) => i.name)).toEqual(['job', 'Claude', 'Codex']);
    expect(workerIdentities({ ...config, codexUid: undefined }).map((i) => i.name)).toEqual(['job', 'Claude']);
  });

  it('probes loopback and the VM\'s own IPv4 addresses', () => {
    expect(localAddresses({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }], eth0: [{ family: 'IPv4', address: '10.0.0.5', internal: false }, { family: 'IPv6', address: 'fe80::1', internal: false }] }))
      .toEqual(['127.0.0.1', '10.0.0.5']);
  });
});

describe('the probes', () => {
  it('runs the identity probe through setpriv as that uid, never as root, and fails closed', async () => {
    const launches = [];
    const launch = (output, exitWith = 'close') => (command, argv) => {
      launches.push([command, argv]);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() });
      setTimeout(() => { if (output) child.stdout.write(output); child.stdout.end(); child.emit(exitWith); }, 0);
      return child;
    };
    expect(await connectsAs(991, 991, '127.0.0.1', 8082, launch('closed'))).toBe(false);
    expect(launches[0][0]).toBe('/usr/bin/setpriv');
    expect(launches[0][1].slice(0, 4)).toEqual(['--reuid', '991', '--regid', '991']);
    expect(await connectsAs(991, 991, '127.0.0.1', 8082, launch('open'))).toBe(true);
    // A probe that printed nothing, or could not start, counts as reachable.
    expect(await connectsAs(991, 991, '127.0.0.1', 8082, launch(''))).toBe(true);
    expect(await connectsAs(991, 991, '127.0.0.1', 8082, launch('', 'error'))).toBe(true);
  });

  it('connects from this process to a real listener, and not to a closed port', async () => {
    const server = net.createServer((s) => s.destroy());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    expect(await connects('127.0.0.1', port)).toBe(true);
    await new Promise((resolve) => server.close(resolve));
    expect(await connects('127.0.0.1', port, 500)).toBe(false);
  });
});

describe('boot order', () => {
  it('installs the guard before storage, the service, the listeners or any CLI start, and proves it before registering', () => {
    const hooks = fs.readFileSync(new URL('../native-worker/hooks.mjs', import.meta.url), 'utf8');
    const at = (text) => { const i = hooks.indexOf(text); expect(i, text).toBeGreaterThan(-1); return i; };
    const guard = at('await installLoginPortGuard()');
    expect(guard).toBeLessThan(at("phase = 'credential-storage'"));
    expect(guard).toBeLessThan(at('service = await startService('));
    expect(guard).toBeLessThan(at('await startBrowserLogin('));
    const proof = at('await assertLoginPortsGuarded(');
    expect(proof).toBeGreaterThan(at('await startBrowserLogin('));
    expect(proof).toBeLessThan(at('cloud = await startCloudWorker('));
  });
});
