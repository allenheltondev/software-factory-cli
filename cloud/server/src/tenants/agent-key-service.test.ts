import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Caller } from '../caller.js';
import { FlowError } from '../flows/github.js';
import { createMemoryStore } from '../store/store.js';
import { agentKeyMetaSecretName, agentKeySecretName, removeAgentKey, setAgentKey, type SecretsPort } from './agent-keys.js';
import { createAgentKeyService } from './agent-key-service.js';
import { createBundleKeys } from './key-needs.js';
import { configPrefix } from './paths.js';
import type { KeyCheck } from './key-check.js';
import type { NativeBinding } from './readiness-service.js';
import { redact, REDACTED, safeMessage } from './redact.js';

const ANTHROPIC = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
const OPENAI = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
const caller: Caller = { sub: 'u1', email: 'pat@example.com' } as Caller;

async function setup(verdict: KeyCheck = 'valid') {
  const store = createMemoryStore();
  await store.putTenantWithMember(
    { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
    { installationId: 55, sub: 'u1', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
  );
  const values = new Map<string, string>();
  const secrets: SecretsPort = { put: async (n, v) => void values.set(n, v), remove: async (n) => void values.delete(n) };
  const check = vi.fn(async () => verdict);
  // Membership: only installation 55's member gets a context.
  const github = {
    configContext: async (_c: Caller, id: number) => {
      if (id !== 55) throw new FlowError('not_authorized', 403, 'You are not a member of that installation');
      return { githubLogin: 'pat' } as never;
    },
    member: async (_c: Caller, id: number) => {
      if (id !== 55) throw new FlowError('not_authorized', 403, 'You are not a member of that installation');
      return {} as never;
    },
  };
  const service = createAgentKeyService({ store, github, secrets, check, now: () => Date.parse('2026-11-21T00:00:00Z') });
  const app = createApp({ resolveCaller: () => caller, agentKeys: service, logError: () => {} });
  const put = (name: string, value: unknown, id = 55) =>
    app.request(`/api/v1/installations/${id}/agent-keys/${name}`, { method: 'PUT', body: JSON.stringify({ value }), headers: { 'content-type': 'application/json' } });
  const del = (name: string, opts: { id?: number; updatedAt?: string } = {}) =>
    app.request(`/api/v1/installations/${opts.id ?? 55}/agent-keys/${name}${opts.updatedAt ? `?updatedAt=${encodeURIComponent(opts.updatedAt)}` : ''}`, { method: 'DELETE' });
  /** The secret the key's row names now. */
  const secretOf = async (name: string) => {
    const row = await store.getAgentKeyMeta(55, name);
    return row ? agentKeyMetaSecretName(55, row) : null;
  };
  return { store, values, check, service, app, put, del, secretOf };
}

describe('agent keys in the console (#70)', () => {
  it('saves a Kiro key on its shape alone, since Kiro offers no call to check one, and refuses another provider\'s key there', async () => {
    const { put, check, values } = await setup('unchecked');
    const KIRO = 'ksk_abcdefghijklmnopqrstuvwxyz0123456789';
    expect((await put('KIRO_API_KEY', ANTHROPIC)).status).toBe(400);
    expect((await put('KIRO_API_KEY', OPENAI)).status).toBe(400);
    expect((await put('KIRO_API_KEY', 'short')).status).toBe(400);
    expect(check).not.toHaveBeenCalled();
    const res = await put('KIRO_API_KEY', KIRO);
    expect(res.status).toBe(200);
    expect([...values.values()]).toContain(KIRO);
    expect(await res.text()).not.toContain(KIRO);
  });

  it('shows only configured, last rotated and last used, and never a value', async () => {
    const { app, put, store } = await setup();
    const res = await put('ANTHROPIC_API_KEY', ANTHROPIC);
    expect(res.status).toBe(200);
    await store.recordAgentKeyUse(55, 'ANTHROPIC_API_KEY', { at: '2026-11-21T01:00:00.000Z', ok: true, jobStartedAt: '2026-11-21T00:30:00.000Z' });
    const list = await app.request('/api/v1/installations/55/agent-keys');
    const text = await list.text();
    expect(JSON.parse(text).keys).toEqual([
      { name: 'ANTHROPIC_API_KEY', configured: true, required: false, lastRotatedAt: '2026-11-21T00:00:00.000Z', lastRotatedBy: 'pat', lastUsed: { at: '2026-11-21T01:00:00.000Z', ok: true } },
      { name: 'CODEX_API_KEY', configured: false, required: false },
      { name: 'KIRO_API_KEY', configured: false, required: false },
      { name: 'MISTRAL_API_KEY', configured: false, required: false },
    ]);
    expect(text).not.toContain(ANTHROPIC);
    expect(await (await put('CODEX_API_KEY', OPENAI)).text()).not.toContain(OPENAI);
  });

  it('marks the keys the active config runs agents with as required', async () => {
    const { app, store } = await setup();
    const v = await store.createConfigVersion(55, {
      sha256: 'x',
      files: ['config.yaml'],
      publishedBy: 's',
      publishedAt: '',
      dispatch: { repositories: { 'acme/web': { id: 9, actors: ['pat'], triggers: [{ label: 'updraft', keys: ['ANTHROPIC_API_KEY'] }] }, 'acme/old': { id: 8, paused: true, actors: ['pat'], triggers: [{ label: 'codex', keys: ['CODEX_API_KEY'] }] } } },
    });
    await store.markConfigReady(55, v as number);
    await store.activateConfig(55, v as number);
    const keys = ((await (await app.request('/api/v1/installations/55/agent-keys')).json()) as { keys: { name: string; required: boolean }[] }).keys;
    expect(keys.map((k) => [k.name, k.required])).toEqual([
      ['ANTHROPIC_API_KEY', true],
      ['CODEX_API_KEY', false],
      ['KIRO_API_KEY', false],
      ['MISTRAL_API_KEY', false],
    ]);
  });

  it('does not require a key a subscription stands in for, connected or not; does when a trigger is kept on it', async () => {
    const { store } = await setup();
    const v = await store.createConfigVersion(55, { sha256: 'x', files: ['config.yaml'], publishedBy: 's', publishedAt: '',
      dispatch: { repositories: { 'acme/web': { id: 9, actors: ['pat'], triggers: [{ label: 'updraft', keys: ['ANTHROPIC_API_KEY', 'KIRO_API_KEY'] }] } } } });
    await store.markConfigReady(55, v as number);
    await store.activateConfig(55, v as number);
    const readiness = vi.fn(async () => 'environment-retiring' as const);
    const required = async (claude: () => Promise<NativeBinding | undefined>) => {
      const service = createAgentKeyService({ store, github: { configContext: async () => ({ githubLogin: 'pat' }) as never, member: async () => ({}) as never },
        secrets: { put: async () => {}, remove: async () => {} }, check: async () => 'valid', subscriptions: { claude } });
      return (await service.list(caller, 55)).keys.filter((k) => k.required).map((k) => k.name);
    };
    const all: NativeBinding = { enabled: true, triggers: [], explicitTriggers: true, all: true, excluded: [], readiness };
    expect(await required(async () => all)).toEqual(['KIRO_API_KEY']);
    // Whether the worker is connected is another question, never asked here.
    expect(readiness).not.toHaveBeenCalled();
    const both = ['ANTHROPIC_API_KEY', 'KIRO_API_KEY'];
    expect(await required(async () => ({ ...all, excluded: [{ repositoryId: 9, repository: 'acme/web', label: 'updraft' }] }))).toEqual(both);
    expect(await required(async () => ({ ...all, enabled: false }))).toEqual(both);
    expect(await required(async () => undefined)).toEqual(both);
    expect(await required(async () => { throw new Error('throttled'); })).toEqual(both);
  });

  it('reads what a version from before key needs were recorded requires from its bundle, and shows every key required when it cannot tell', async () => {
    for (const [bundle, expected] of [
      ['dispatch: { allowedActors: [pat] }\nagents:\n  codex: { adapter: codex }\npools:\n  p: { agents: [codex] }\nrepositories:\n  acme/web:\n    id: 9\n    workflows:\n      - { trigger: { label: updraft }, pool: p }\n', [false, true, false, false]],
      [null, [true, true, true, true]],
    ] as const) {
      const { store, service } = await setup();
      const v = await store.createConfigVersion(55, { sha256: 'x', files: ['config.yaml'], publishedBy: 's', publishedAt: '', dispatch: { repositories: { 'acme/web': { id: 9, actors: ['pat'], triggers: [{ label: 'updraft' }] } } } });
      await store.markConfigReady(55, v as number);
      await store.activateConfig(55, v as number);
      const withBundle = createAgentKeyService({
        store,
        github: { configContext: async () => ({ githubLogin: 'pat' }) as never, member: async () => ({}) as never },
        secrets: { put: async () => {}, remove: async () => {} },
        check: async () => 'valid',
        bundleKeys: createBundleKeys(async () => bundle, configPrefix),
      });
      expect((await withBundle.list(caller, 55)).keys.map((k) => k.required)).toEqual(expected);
      // Without a bundle reader: unknown, so every key.
      expect((await service.list(caller, 55)).keys.map((k) => k.required)).toEqual([true, true, true, true]);
    }
  });

  it('validates with the provider before saving: a rejected key, or an unreachable provider, saves nothing', async () => {
    for (const verdict of ['invalid', 'unavailable'] as const) {
      const { put, values, store, check } = await setup(verdict);
      const res = await put('ANTHROPIC_API_KEY', ANTHROPIC);
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(JSON.parse(body).error).toBe('invalid_key');
      expect(body).not.toContain(ANTHROPIC);
      expect(check).toHaveBeenCalledTimes(1);
      expect(values.size).toBe(0);
      expect(await store.listAgentKeyMeta(55)).toEqual([]);
    }
  });

  it('rotation saves the new value in a secret of its own, moves the row to it, and deletes the old one', async () => {
    const { put, values, store, secretOf } = await setup();
    await put('ANTHROPIC_API_KEY', ANTHROPIC);
    const first = await secretOf('ANTHROPIC_API_KEY');
    await store.recordAgentKeyUse(55, 'ANTHROPIC_API_KEY', { at: 'x', ok: true, jobStartedAt: '2026-11-21T00:30:00.000Z' });
    const rotated = 'sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
    expect((await put('ANTHROPIC_API_KEY', rotated)).status).toBe(200);
    const second = await secretOf('ANTHROPIC_API_KEY');
    expect(second).not.toBe(first);
    expect(values.get(second!)).toBe(rotated);
    expect(values.has(first!)).toBe(false);
    expect(values.size).toBe(1);
    // The use belonged to the old key.
    expect((await store.listAgentKeyMeta(55))[0]).not.toHaveProperty('lastUsedAt');
  });

  it('moves a key saved before values had their own secrets on its next save, and deletes the old secret', async () => {
    const { put, values, store, secretOf } = await setup();
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'pat' });
    values.set(agentKeySecretName(55, 'ANTHROPIC_API_KEY'), 'sk-ant-old');
    expect(await secretOf('ANTHROPIC_API_KEY')).toBe(agentKeySecretName(55, 'ANTHROPIC_API_KEY'));
    expect((await put('ANTHROPIC_API_KEY', ANTHROPIC)).status).toBe(200);
    expect([...values.entries()]).toEqual([[await secretOf('ANTHROPIC_API_KEY'), ANTHROPIC]]);
  });

  it('refuses a non-member, an unknown key name and a value that is not a string', async () => {
    const { put, values } = await setup();
    expect((await put('ANTHROPIC_API_KEY', ANTHROPIC, 56)).status).toBe(403);
    expect((await put('NOT_A_KEY', ANTHROPIC)).status).toBe(400);
    expect((await put('ANTHROPIC_API_KEY', 42)).status).toBe(400);
    expect(values.size).toBe(0);
  });

  it('removes a key: its row and its secret, so no job is handed it, and it can be saved again', async () => {
    const { put, del, values, store, secretOf } = await setup();
    await put('ANTHROPIC_API_KEY', ANTHROPIC);
    await put('CODEX_API_KEY', OPENAI);
    const codex = await secretOf('CODEX_API_KEY');
    const res = await del('ANTHROPIC_API_KEY', { updatedAt: '2026-11-21T00:00:00.000Z' });
    expect(res.status).toBe(200);
    const view = (await res.json()) as { keys: { name: string; configured: boolean }[] };
    expect(view.keys.find((k) => k.name === 'ANTHROPIC_API_KEY')).toEqual({ name: 'ANTHROPIC_API_KEY', configured: false, required: false });
    // Only the other key's value is left.
    expect([...values.entries()]).toEqual([[codex, OPENAI]]);
    expect((await store.listAgentKeyMeta(55)).map((m) => m.name)).toEqual(['CODEX_API_KEY']);
    // Removing again is not an error, and saving it again works.
    expect((await del('ANTHROPIC_API_KEY')).status).toBe(200);
    expect((await put('ANTHROPIC_API_KEY', ANTHROPIC)).status).toBe(200);
  });

  it('removes a key saved before values had their own secrets', async () => {
    const { del, values, store } = await setup();
    await store.putAgentKeyMeta(55, { name: 'ANTHROPIC_API_KEY', updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'pat' });
    values.set(agentKeySecretName(55, 'ANTHROPIC_API_KEY'), 'sk-ant-old');
    expect((await del('ANTHROPIC_API_KEY', { updatedAt: '2026-01-01T00:00:00.000Z' })).status).toBe(200);
    expect(values.size).toBe(0);
    expect(await store.listAgentKeyMeta(55)).toEqual([]);
  });

  it('keeps a key rotated since the page loaded, and refuses a non-member and an unknown name', async () => {
    const { put, del, values, store } = await setup();
    await put('ANTHROPIC_API_KEY', ANTHROPIC);
    const res = await del('ANTHROPIC_API_KEY', { updatedAt: '2026-11-20T00:00:00.000Z' });
    expect(res.status).toBe(409);
    expect([...values.values()]).toEqual([ANTHROPIC]);
    expect(await store.listAgentKeyMeta(55)).toHaveLength(1);
    expect((await del('ANTHROPIC_API_KEY', { id: 56 })).status).toBe(403);
    expect((await del('NOT_A_KEY')).status).toBe(400);
    expect(values.size).toBe(1);
  });

  it('a removal stopped between the row and the secret leaves only a secret no row names', async () => {
    const { put, values, store } = await setup();
    await put('ANTHROPIC_API_KEY', ANTHROPIC);
    const failing = createAgentKeyService({
      store,
      github: { configContext: async () => ({ githubLogin: 'pat' }) as never, member: async () => ({}) as never },
      secrets: { put: async () => {}, remove: async () => { throw new Error('secrets manager down'); } },
      check: async () => 'valid',
    });
    await expect(failing.remove(caller, 55, 'ANTHROPIC_API_KEY')).rejects.toThrow('secrets manager down');
    // No row names it: no job is handed it, and the uninstall cleanup lists and deletes it.
    expect(await store.listAgentKeyMeta(55)).toEqual([]);
    expect(values.size).toBe(1);
  });
});

/**
 * A save and a removal of the same key, interleaved step by step (the #216 review). Each case parks
 * one side at a chosen call, runs the other to the end or to its own park, then lets the first go.
 */
describe('agent keys: a save racing a removal never loses the value that won', () => {
  const ROTATED = 'sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
  const NAME = 'ANTHROPIC_API_KEY';

  /** A promise and its resolver: a step that waits until the test lets it go. */
  function gate() {
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    return { wait, open };
  }
  /** Resolves when `step` has been reached, and parks it until `release`. */
  function park() {
    const reached = gate();
    const release = gate();
    return { reached: reached.wait, release: release.open, at: async () => { reached.open(); await release.wait; } };
  }

  async function world() {
    const store = createMemoryStore();
    await store.putTenantWithMember(
      { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 55, sub: 'u1', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    const values = new Map<string, string>();
    const secrets: SecretsPort = { put: async (n, v) => void values.set(n, v), remove: async (n) => void values.delete(n) };
    const check = async () => 'valid' as const;
    const save = (value: string, deps: { store?: typeof store; secrets?: SecretsPort } = {}) =>
      setAgentKey({ installationId: 55, name: NAME, value, updatedBy: 'pat' }, { store: deps.store ?? store, secrets: deps.secrets ?? secrets, check });
    const remove = (deps: { store?: typeof store; secrets?: SecretsPort } = {}) =>
      removeAgentKey({ installationId: 55, name: NAME }, { store: deps.store ?? store, secrets: deps.secrets ?? secrets });
    /** What a job would be handed now: the value the row names. */
    const live = async () => {
      const row = await store.getAgentKeyMeta(55, NAME);
      return row ? values.get(agentKeyMetaSecretName(55, row)) ?? 'MISSING' : null;
    };
    return { store, values, secrets, save, remove, live };
  }

  it('a removal that deleted the row, then a save that completes, then the removal deleting its secret: the saved value survives', async () => {
    const w = await world();
    await w.save(ANTHROPIC);
    // The removal parks after its row delete, before it deletes a secret.
    const p = park();
    const removing = w.remove({ secrets: { ...w.secrets, remove: async (n) => { await p.at(); await w.secrets.remove(n); } } });
    await p.reached;
    expect(await w.store.getAgentKeyMeta(55, NAME)).toBeNull();
    const saved = await w.save(ROTATED);
    expect(saved.ok).toBe(true);
    p.release();
    expect(await removing).toEqual({ ok: true });
    // Both were told they succeeded, and they did: the removal took the old value, the save stands.
    expect(await w.live()).toBe(ROTATED);
    expect([...w.values.values()]).toEqual([ROTATED]);
  });

  it('a save whose secret is written, then a removal that completes, then the save publishing its row: the save is refused and leaves nothing', async () => {
    const w = await world();
    await w.save(ANTHROPIC);
    // The save parks after writing its secret, before it publishes its row.
    const p = park();
    const saving = w.save(ROTATED, { secrets: { ...w.secrets, put: async (n, v, t) => { await w.secrets.put(n, v, t); await p.at(); } } });
    await p.reached;
    expect(await w.remove()).toEqual({ ok: true });
    p.release();
    const out = await saving;
    expect(out).toMatchObject({ ok: false, message: expect.stringMatching(/changed at the same moment; nothing was saved/) });
    // The removal won: no row, and neither value is left behind.
    expect(await w.live()).toBeNull();
    expect(w.values.size).toBe(0);
  });

  it('a removal finding no row while a save is writing its secret deletes nothing; the save then publishes', async () => {
    const w = await world();
    const p = park();
    const saving = w.save(ROTATED, { secrets: { ...w.secrets, put: async (n, v, t) => { await w.secrets.put(n, v, t); await p.at(); } } });
    await p.reached;
    expect(await w.remove()).toEqual({ ok: true });
    p.release();
    expect((await saving).ok).toBe(true);
    expect(await w.live()).toBe(ROTATED);
  });

  it('a removal that read the row, then a save that completes, then the removal deleting the row: the removal is refused and the save stands', async () => {
    const w = await world();
    await w.save(ANTHROPIC);
    // The removal parks after reading the row, before its conditional delete.
    const p = park();
    const store = { ...w.store, deleteAgentKeyMeta: async (...args: Parameters<typeof w.store.deleteAgentKeyMeta>) => { await p.at(); return w.store.deleteAgentKeyMeta(...args); } };
    const removing = w.remove({ store });
    await p.reached;
    expect((await w.save(ROTATED)).ok).toBe(true);
    p.release();
    expect(await removing).toMatchObject({ ok: false, status: 409 });
    expect(await w.live()).toBe(ROTATED);
    expect([...w.values.values()]).toEqual([ROTATED]);
  });

  it('two saves that read the same row: the first to publish stands, the other is refused, and only one value is left', async () => {
    const w = await world();
    await w.save(ANTHROPIC);
    const p = park();
    const late = w.save('sk-ant-api03-LATELATELATELATELATELATELATE', { secrets: { ...w.secrets, put: async (n, v, t) => { await w.secrets.put(n, v, t); await p.at(); } } });
    await p.reached;
    expect((await w.save(ROTATED)).ok).toBe(true);
    p.release();
    expect((await late).ok).toBe(false);
    expect(await w.live()).toBe(ROTATED);
    expect([...w.values.values()]).toEqual([ROTATED]);
  });
});

describe('redaction (#70)', () => {
  it('removes stored key values wherever they appear, and anything shaped like a key', () => {
    const log = `calling with ${ANTHROPIC}\nx-api-key: abcdef1234567890 and Authorization: Bearer abcdefghijklmnopqrstuvwxyz\nother ${OPENAI}`;
    const out = redact(log, ['custom-secret-value']);
    expect(out).not.toMatch(/sk-ant|sk-proj|abcdef1234567890|abcdefghijklmnopqrstuvwxyz/);
    expect(out).toContain(REDACTED);
    expect(redact('token custom-secret-value here', ['custom-secret-value'])).toBe(`token ${REDACTED} here`);
    expect(redact('plain text, sk-8 and short')).toBe('plain text, sk-8 and short');
  });

  it('redacts the message of an error', () => {
    expect(safeMessage(new Error(`401 for ${ANTHROPIC}`))).toBe(`401 for ${REDACTED}`);
  });
});
