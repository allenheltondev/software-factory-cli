import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Caller } from '../caller.js';
import { FlowError } from '../flows/github.js';
import { createMemoryStore } from '../store/store.js';
import { redact, REDACTED, safeMessage } from '../tenants/redact.js';
import { apiKeyHeader, authenticateBenchmarkKey, MAX_BENCHMARK_KEYS, parseBenchmarkKey, type BenchmarkKey, type BenchmarkKeyStore } from './api-keys.js';
import { createBenchmarkKeyService } from './key-service.js';

const caller: Caller = { sub: 'u1', email: 'pat@example.com' } as Caller;
const BENCH = 55;
const OTHER = 66;
const NOW = Date.parse('2026-12-18T00:00:00Z');

function memoryKeys(): BenchmarkKeyStore & { rows: Map<string, BenchmarkKey> } {
  const rows = new Map<string, BenchmarkKey>();
  const key = (id: number, keyId: string) => `${id}/${keyId}`;
  return {
    rows,
    list: async (id) => [...rows].filter(([k]) => k.startsWith(`${id}/`)).map(([, v]) => v),
    get: async (id, keyId) => rows.get(key(id, keyId)) ?? null,
    // Checked and written with no await between: one atomic step, as the Dynamo transaction is.
    put: async (id, row, max) => {
      if (rows.has(key(id, row.keyId))) return 'conflict';
      if ([...rows.keys()].filter((k) => k.startsWith(`${id}/`)).length >= max) return 'full';
      rows.set(key(id, row.keyId), row);
      return 'stored';
    },
    remove: async (id, keyId) => rows.delete(key(id, keyId)),
    touch: async (id, keyId, at) => {
      const row = rows.get(key(id, keyId));
      if (row) rows.set(key(id, keyId), { ...row, lastUsedAt: at });
    },
  };
}

async function setup() {
  const store = createMemoryStore();
  for (const id of [BENCH, OTHER]) {
    await store.putTenantWithMember(
      { installationId: id, accountId: 900 + id, accountLogin: `acme${id}`, accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: id, sub: 'u1', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
  }
  await store.setTenantBenchmark(BENCH, { repositoryId: 5501, repository: 'acme55/sandbox', enabledAt: '', enabledBy: 'pat' });
  const keys = memoryKeys();
  const member = (id: number) => {
    if (id !== BENCH && id !== OTHER) throw new FlowError('not_authorized', 403, 'You are not a member of that installation');
  };
  // Only the local membership check: any GitHub lookup (configContext) fails, as in a GitHub outage.
  const github = {
    configContext: vi.fn(async () => { throw new Error('GitHub is unavailable'); }),
    member: async (_c: Caller, id: number) => { member(id); return { githubLogin: 'pat', tenant: await store.getTenant(id) } as never; },
    repositories: vi.fn(async (_c: Caller, id: number) => {
      member(id);
      return { tenant: { status: 'active' }, repositories: [
        { id: id * 100 + 1, fullName: `acme${id}/sandbox`, private: true, htmlUrl: '' },
        { id: id * 100 + 2, fullName: `acme${id}/app`, private: false, htmlUrl: '' },
      ] } as never;
    }),
  };
  const service = createBenchmarkKeyService({ keys, github, store, now: () => NOW });
  const errors: unknown[] = [];
  const app = createApp({ resolveCaller: () => caller, benchmarkKeys: service, logError: (e) => errors.push(e) });
  const create = (body: unknown, id = BENCH) =>
    app.request(`/api/v1/installations/${id}/benchmark-keys`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const list = (id = BENCH) => app.request(`/api/v1/installations/${id}/benchmark-keys`);
  const revoke = (keyId: string, id = BENCH) => app.request(`/api/v1/installations/${id}/benchmark-keys/${keyId}`, { method: 'DELETE' });
  const auth = (raw: string | undefined, scope: Parameters<typeof authenticateBenchmarkKey>[1], now = NOW) =>
    authenticateBenchmarkKey(raw, scope, { keys, tenants: store, now: () => now });
  const setRepository = (repositoryId: unknown, id = BENCH) =>
    app.request(`/api/v1/installations/${id}/benchmark-repository`, { method: 'PUT', body: JSON.stringify({ repositoryId }), headers: { 'content-type': 'application/json' } });
  return { store, keys, app, create, list, revoke, auth, errors, github, setRepository };
}

describe('benchmark API keys in the console (#241)', () => {
  it('shows the plaintext once, stores only its hash, and lists name, scopes, prefix and creation', async () => {
    const { create, list, keys } = await setup();
    const res = await create({ name: 'Nimbus', scopes: ['benchmark:read', 'benchmark:dispatch', 'benchmark:read'] });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json() as { plaintext: string; key: { keyId: string; prefix: string; scopes: string[] }; keys: unknown[]; enabled: boolean };
    expect(body.enabled).toBe(true);
    expect(body.plaintext).toMatch(/^updraft_bk_55_[0-9a-f]{16}_[0-9a-f]{64}$/);
    expect(body.plaintext.startsWith(`${body.key.prefix}_`)).toBe(true);
    expect(body.key.scopes).toEqual(['benchmark:read', 'benchmark:dispatch']);
    const secret = parseBenchmarkKey(body.plaintext)!.secret;
    // Stored: a hash, never the key or its secret.
    const stored = JSON.stringify([...keys.rows.values()]);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(body.plaintext);
    // Listed: never the key, nor its hash.
    const listed = await (await list()).text();
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain('"hash"');
    expect(JSON.parse(listed)).toMatchObject({ enabled: true, max: MAX_BENCHMARK_KEYS, keys: [{ name: 'Nimbus', prefix: body.key.prefix, createdBy: 'pat', createdAt: new Date(NOW).toISOString() }] });
  });

  it('refuses bad names and scopes, keys past the cap, and keys for an installation with benchmarks off', async () => {
    const { create } = await setup();
    expect((await create({ name: '', scopes: ['benchmark:read'] })).status).toBe(400);
    expect((await create({ name: 'x', scopes: [] })).status).toBe(400);
    expect((await create({ name: 'x', scopes: ['admin'] })).status).toBe(400);
    const other = await create({ name: 'x', scopes: ['benchmark:read'] }, OTHER);
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: 'benchmark_unavailable' });
    expect((await create({ name: 'x', scopes: ['benchmark:read'] }, 77)).status).toBe(403);
    for (let i = 0; i < MAX_BENCHMARK_KEYS; i++) expect((await create({ name: `k${i}`, scopes: ['benchmark:read'] })).status).toBe(201);
    expect((await create({ name: 'one more', scopes: ['benchmark:read'] })).status).toBe(400);
  });

  it('creates and revokes with no GitHub lookup, so a compromised key can be revoked during a GitHub outage', async () => {
    const { create, revoke, auth, github } = await setup();
    const res = await create({ name: 'Nimbus', scopes: ['benchmark:read'] });
    expect(res.status).toBe(201);
    const { plaintext, key } = await res.json() as { plaintext: string; key: { keyId: string } };
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true });
    expect((await revoke(key.keyId)).status).toBe(200);
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: false, status: 401 });
    expect(github.configContext).not.toHaveBeenCalled();
  });

  it('holds the cap when two creates race at one below it: exactly one gets in', async () => {
    const { create, list } = await setup();
    for (let i = 0; i < MAX_BENCHMARK_KEYS - 1; i++) expect((await create({ name: `k${i}`, scopes: ['benchmark:read'] })).status).toBe(201);
    const statuses = (await Promise.all([create({ name: 'a', scopes: ['benchmark:read'] }), create({ name: 'b', scopes: ['benchmark:read'] })])).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 400]);
    expect((await (await list()).json() as { keys: unknown[] }).keys).toHaveLength(MAX_BENCHMARK_KEYS);
  });

  it('revokes a key at once: it is then refused as unknown (401)', async () => {
    const { create, revoke, list, auth } = await setup();
    const { plaintext, key } = await (await create({ name: 'Nimbus', scopes: ['benchmark:read'] })).json() as { plaintext: string; key: { keyId: string } };
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true, installationId: BENCH, benchmark: { repositoryId: 5501, repository: 'acme55/sandbox' } });
    expect((await revoke(key.keyId)).status).toBe(200);
    expect((await (await list()).json() as { keys: unknown[] }).keys).toEqual([]);
    expect(await auth(plaintext, 'benchmark:read')).toEqual({ ok: false, status: 401, body: { disposition: 'unauthorized' } });
    expect((await revoke(key.keyId)).status).toBe(404);
    expect((await revoke('not-a-key-id')).status).toBe(404);
  });
});

describe('turning benchmarks on for an installation', () => {
  it('turns them on with one of the installation\'s repositories, and off again', async () => {
    const { setRepository, list, store } = await setup();
    expect(await (await list(OTHER)).json()).toMatchObject({ enabled: false });
    expect((await (await list(OTHER)).json() as Record<string, unknown>).benchmark).toBeUndefined();
    const on = await setRepository(6601, OTHER);
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ enabled: true, benchmark: { repositoryId: 6601, repository: 'acme66/sandbox', enabledBy: 'pat', enabledAt: new Date(NOW).toISOString() } });
    expect((await store.getTenant(OTHER))?.benchmark?.repositoryId).toBe(6601);
    const off = await setRepository(null, OTHER);
    expect(await off.json()).toMatchObject({ enabled: false });
    expect((await store.getTenant(OTHER))?.benchmark).toBeUndefined();
  });

  it('refuses a repository the App cannot reach on that installation, a malformed choice, and a non-member', async () => {
    const { setRepository, store } = await setup();
    const unknown = await setRepository(5501, OTHER);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: 'invalid_benchmark_repository' });
    expect((await setRepository('6601', OTHER)).status).toBe(400);
    expect((await setRepository(0, OTHER)).status).toBe(400);
    expect((await setRepository(7701, 77)).status).toBe(403);
    expect((await store.getTenant(OTHER))?.benchmark).toBeUndefined();
  });
});

describe('benchmark API key authentication (#241)', () => {
  it('needs a well-formed, known key whose secret matches (401 otherwise)', async () => {
    const { create, auth } = await setup();
    const { plaintext } = await (await create({ name: 'Nimbus', scopes: ['benchmark:read'] })).json() as { plaintext: string };
    const unauthorized = { ok: false, status: 401, body: { disposition: 'unauthorized' } };
    expect(await auth(undefined, 'benchmark:read')).toEqual(unauthorized);
    expect(await auth('', 'benchmark:read')).toEqual(unauthorized);
    expect(await auth('sk-ant-api03-whatever', 'benchmark:read')).toEqual(unauthorized);
    // The right row, the wrong secret.
    expect(await auth(plaintext.replace(/.$/, (c) => (c === '0' ? '1' : '0')), 'benchmark:read')).toEqual(unauthorized);
    // An unknown key id.
    expect(await auth(plaintext.replace(/_([0-9a-f]{16})_/, '_0000000000000000_'), 'benchmark:read')).toEqual(unauthorized);
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true });
  });

  it('enforces the route scope (403 scope_missing)', async () => {
    const { create, auth } = await setup();
    const { plaintext } = await (await create({ name: 'reader', scopes: ['benchmark:read'] })).json() as { plaintext: string };
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true });
    expect(await auth(plaintext, 'benchmark:dispatch')).toEqual({ ok: false, status: 403, body: { disposition: 'scope_missing', scope: 'benchmark:dispatch' } });
    expect(await auth(plaintext, 'benchmark:validate')).toEqual({ ok: false, status: 403, body: { disposition: 'scope_missing', scope: 'benchmark:validate' } });
  });

  it('refuses a valid key of an installation that turned benchmarks off (403 installation_not_enabled), and one whose installation was uninstalled (401)', async () => {
    const { store, auth, create, setRepository } = await setup();
    // A key made while OTHER had benchmarks on, then turned off.
    expect((await setRepository(6601, OTHER)).status).toBe(200);
    const { plaintext } = await (await create({ name: 'old', scopes: ['benchmark:read', 'benchmark:dispatch', 'benchmark:validate'] }, OTHER)).json() as { plaintext: string };
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true, installationId: OTHER, benchmark: { repositoryId: 6601 } });
    expect((await setRepository(null, OTHER)).status).toBe(200);
    expect(await auth(plaintext, 'benchmark:read')).toEqual({ ok: false, status: 403, body: { disposition: 'installation_not_enabled' } });
    // Pointing the key at the benchmark installation's id does not help: the secret is the other row's.
    expect(await auth(plaintext.replace(`updraft_bk_${OTHER}_`, `updraft_bk_${BENCH}_`), 'benchmark:read')).toMatchObject({ status: 401 });
    await store.markUninstalled(OTHER, Date.now());
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ status: 401 });
  });

  it('reads the tenant strongly consistently, and refuses a key as soon as its installation is uninstalled', async () => {
    const { store, create, auth } = await setup();
    const { plaintext } = await (await create({ name: 'Nimbus', scopes: ['benchmark:read'] })).json() as { plaintext: string };
    const getTenant = vi.spyOn(store, 'getTenant');
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true });
    expect(getTenant).toHaveBeenCalledWith(BENCH, { consistent: true });
    await store.markUninstalled(BENCH, Date.now());
    expect(await auth(plaintext, 'benchmark:read')).toEqual({ ok: false, status: 401, body: { disposition: 'unauthorized' } });
  });

  it('records the last use at most once a minute, and a failure to record it refuses nothing', async () => {
    const { create, auth, keys, list } = await setup();
    const { plaintext, key } = await (await create({ name: 'Nimbus', scopes: ['benchmark:read'] })).json() as { plaintext: string; key: { keyId: string } };
    await auth(plaintext, 'benchmark:read', NOW + 1000);
    const touch = vi.spyOn(keys, 'touch');
    await auth(plaintext, 'benchmark:read', NOW + 30_000);
    expect(touch).not.toHaveBeenCalled();
    await auth(plaintext, 'benchmark:read', NOW + 61_000);
    expect(touch).toHaveBeenCalledWith(BENCH, key.keyId, new Date(NOW + 61_000).toISOString());
    expect((await (await list()).json() as { keys: { lastUsedAt?: string }[] }).keys[0]!.lastUsedAt).toBe(new Date(NOW + 61_000).toISOString());
    touch.mockRejectedValueOnce(new Error('throttled'));
    expect(await auth(plaintext, 'benchmark:read', NOW + 200_000)).toMatchObject({ ok: true });
  });

  it('reads the header whatever its case', () => {
    expect(apiKeyHeader({ 'X-Api-Key': 'a' })).toBe('a');
    expect(apiKeyHeader({ 'x-api-key': 'b' })).toBe('b');
    expect(apiKeyHeader(null)).toBeUndefined();
  });

  it('redacts a benchmark key wherever it turns up', async () => {
    const { create } = await setup();
    const { plaintext } = await (await create({ name: 'Nimbus', scopes: ['benchmark:read'] })).json() as { plaintext: string };
    expect(redact(`calling with ${plaintext} now`)).toBe(`calling with ${REDACTED} now`);
    expect(redact(`{"x-api-key":"${plaintext}"}`)).not.toContain(parseBenchmarkKey(plaintext)!.secret);
    expect(safeMessage(new Error(`bad key ${plaintext}`))).toBe(`bad key ${REDACTED}`);
    expect(redact('see updraft_bk docs')).toBe('see updraft_bk docs');
  });
});
