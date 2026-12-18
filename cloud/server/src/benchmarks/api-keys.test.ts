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
  const keys = memoryKeys();
  const member = (id: number) => {
    if (id !== BENCH && id !== OTHER) throw new FlowError('not_authorized', 403, 'You are not a member of that installation');
  };
  // Only the local membership check: any GitHub lookup (configContext) fails, as in a GitHub outage.
  const github = {
    configContext: vi.fn(async () => { throw new Error('GitHub is unavailable'); }),
    member: async (_c: Caller, id: number) => { member(id); return { githubLogin: 'pat', tenant: await store.getTenant(id) } as never; },
  };
  const service = createBenchmarkKeyService({ keys, github, benchmarkInstallationId: BENCH, now: () => NOW });
  const errors: unknown[] = [];
  const app = createApp({ resolveCaller: () => caller, benchmarkKeys: service, logError: (e) => errors.push(e) });
  const create = (body: unknown, id = BENCH) =>
    app.request(`/api/v1/installations/${id}/benchmark-keys`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const list = (id = BENCH) => app.request(`/api/v1/installations/${id}/benchmark-keys`);
  const revoke = (keyId: string, id = BENCH) => app.request(`/api/v1/installations/${id}/benchmark-keys/${keyId}`, { method: 'DELETE' });
  const auth = (raw: string | undefined, scope: Parameters<typeof authenticateBenchmarkKey>[1], now = NOW) =>
    authenticateBenchmarkKey(raw, scope, { keys, tenants: store, installationId: BENCH, now: () => now });
  return { store, keys, app, create, list, revoke, auth, errors, github };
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

  it('refuses bad names and scopes, keys past the cap, and keys for an installation that is not the benchmark installation', async () => {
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
    expect(await auth(plaintext, 'benchmark:read')).toMatchObject({ ok: true, installationId: BENCH });
    expect((await revoke(key.keyId)).status).toBe(200);
    expect((await (await list()).json() as { keys: unknown[] }).keys).toEqual([]);
    expect(await auth(plaintext, 'benchmark:read')).toEqual({ ok: false, status: 401, body: { disposition: 'unauthorized' } });
    expect((await revoke(key.keyId)).status).toBe(404);
    expect((await revoke('not-a-key-id')).status).toBe(404);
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

  it('refuses a valid key of another installation (403 installation_not_enabled), and one whose installation was uninstalled (401)', async () => {
    const { store, keys, auth } = await setup();
    // A key another installation holds (created while it was the benchmark installation, say).
    const other = createBenchmarkKeyService({ keys, github: { member: async () => ({ githubLogin: 'pat', tenant: await store.getTenant(OTHER) }) as never }, benchmarkInstallationId: OTHER });
    const { plaintext } = await other.create(caller, OTHER, { name: 'old', scopes: ['benchmark:read', 'benchmark:dispatch', 'benchmark:validate'] });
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
