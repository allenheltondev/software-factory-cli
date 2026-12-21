import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { NativeReadiness } from '../jobs/launch.js';
import { createGitHubFlows, type GitHubFlows } from '../flows/github.js';
import type { GitHubApi } from '../github/client.js';
import type { AppSettings } from '../github/settings.js';
import { createMemoryStore, type Store, type Tenant } from '../store/store.js';
import { createConfigService, type ObjectStore } from './config-service.js';
import { defaultConsoleConfig } from './console.js';
import type { NativeBinding, SubscriptionBindings } from './readiness-service.js';

/**
 * Subscription routing stands in for the provider's API key in config validation, as it does in
 * dispatch: an enabled Claude agent with Claude's subscription taking its triggers needs no
 * ANTHROPIC_API_KEY, whether or not its worker is connected right now.
 */

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SETTINGS: AppSettings = {
  appId: '4242', clientId: 'Iv1.client', slug: 'updraft-test', appUrl: 'https://updraft.example',
  privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), clientSecret: 'client-secret', webhookSecret: 'hook-secret',
};
const NOW = Date.UTC(2026, 11, 20);
const OWNER = { sub: 'sub-owner' };
const ID = 183817939;

const tenant: Tenant = { installationId: ID, accountId: 1, accountLogin: 'owner', accountType: 'User', status: 'active', createdAt: '2026-11-20T00:00:00.000Z', createdBy: 'sub' };
const github: GitHubApi = {
  exchangeCode: async () => 'x',
  getUser: async () => ({ id: 1, login: 'owner' }),
  listUserInstallationIds: async () => [],
  getOrgMembership: async () => null,
  getInstallation: async () => null,
  createInstallationToken: async (_jwt, id) => ({ token: `token-${id}`, expiresAt: NOW + 60 * 60 * 1000 }),
  getBotUser: async () => ({ id: 777, login: 'updraft-test[bot]' }),
  listInstallationRepositories: async () => [{ id: 99, fullName: 'owner/app', private: true, htmlUrl: 'https://github.com/owner/app' }],
  createIssueComment: async () => {},
};

/** The defaults (Claude and Codex in every pool), on one enabled repository. */
const config = () => {
  const d = defaultConsoleConfig({ offered: ['claude', 'codex'], login: 'owner' });
  return { ...d, repositories: { 'owner/app': { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] } } };
};

const claude = (over: Partial<NativeBinding> & { state?: NativeReadiness } = {}): NativeBinding => {
  const { state = 'ready', ...rest } = over;
  // As the owner chose it: every Claude workflow on the subscription (`all`), none excluded.
  return { enabled: true, triggers: [], explicitTriggers: true, all: true, excluded: [], readiness: async () => state, ...rest };
};

let store: Store;
let flows: GitHubFlows;
let bindings: SubscriptionBindings | undefined;
const objects: ObjectStore = { get: async () => null, put: async () => {} };
const service = () => createConfigService({ store, github: flows, objects, now: () => NOW, subscriptions: async () => bindings });

beforeEach(async () => {
  store = createMemoryStore();
  await store.link(OWNER.sub, { githubUserId: 1, githubLogin: 'owner', linkedAt: tenant.createdAt });
  await store.putTenantWithMember(tenant, { installationId: ID, sub: OWNER.sub, role: 'owner', githubUserId: 1, githubLogin: 'owner', addedAt: tenant.createdAt });
  // Codex runs on its key; Claude on the owner's subscription: no ANTHROPIC_API_KEY, by design.
  await store.putAgentKeyMeta(ID, { name: 'CODEX_API_KEY', updatedAt: tenant.createdAt, updatedBy: 'owner' });
  flows = createGitHubFlows({ store, github, loadSettings: async () => SETTINGS, now: () => NOW });
  bindings = { claude: claude() };
});

describe('agent keys under subscription routing', () => {
  it('accepts an enabled claude agent with no ANTHROPIC_API_KEY when Claude subscription routing takes its triggers', async () => {
    const out = await service().preview(OWNER, ID, config());
    expect(out).toMatchObject({ ok: true });
    expect(out.ok && out.warnings).toEqual([]);
  });

  it('publishes too: a preview and a publish check the same things', async () => {
    expect(await service().publish(OWNER, ID, { config: config(), baseVersion: null })).toMatchObject({ ok: true, version: 1 });
  });

  it('still accepts it while the subscription worker is offline, and says so as a warning naming the worker', async () => {
    // The observed state: the session retired (lifetime), no heartbeat since. Dispatch parks the
    // jobs until it is reconnected; it never runs them on an API key, so none is demanded.
    bindings = { claude: claude({ state: 'environment-ended' }) };
    const out = await service().preview(OWNER, ID, config());
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([
      expect.objectContaining({ path: 'subscriptions.claude', message: expect.stringMatching(/^the Claude subscription worker is offline \(environment-ended\): reconnect it/) }),
    ]);
    expect(out.warnings[0]!.message).toContain('ANTHROPIC_API_KEY');
  });

  it('warns that it needs sign-in when the subscription is signed out', async () => {
    bindings = { claude: claude({ state: 'expired' }) };
    const out = await service().preview(OWNER, ID, config());
    expect(out.ok).toBe(true);
    expect(out.warnings[0]!.message).toMatch(/Claude subscription worker is signed out/);
  });

  it('warns, without blocking, when the worker readiness cannot be read', async () => {
    bindings = { claude: claude({ readiness: async () => { throw new Error('down'); } }) };
    const out = await service().preview(OWNER, ID, config());
    expect(out.ok).toBe(true);
    expect(out.warnings[0]!.message).toMatch(/could not check the Claude subscription worker/);
  });

  it('requires the key when subscription routing is set up but off, and says that routing is off', async () => {
    bindings = { claude: claude({ enabled: false }) };
    const out = await service().preview(OWNER, ID, config());
    expect(out.ok).toBe(false);
    expect(!out.ok && out.errors).toEqual([
      expect.objectContaining({ path: 'agents.claude', message: expect.stringMatching(/add your ANTHROPIC_API_KEY, or turn Claude subscription routing back on .*, or turn this agent off/) }),
    ]);
  });

  it('requires the key when the owner keeps a trigger on the API key, naming it', async () => {
    bindings = { claude: claude({ excluded: [{ repositoryId: 99, repository: 'owner/app', label: 'updraft' }] }) };
    const out = await service().preview(OWNER, ID, config());
    expect(out.ok).toBe(false);
    expect(!out.ok && out.errors[0]!.message).toMatch(/add your ANTHROPIC_API_KEY, or route owner\/app "updraft" to the Claude subscription/);
  });

  it('requires the key, as before, with no subscription set up', async () => {
    bindings = undefined;
    const out = await service().preview(OWNER, ID, config());
    expect(!out.ok && out.errors).toEqual([
      expect.objectContaining({ path: 'agents.claude', message: expect.stringMatching(/add your ANTHROPIC_API_KEY, or turn this agent off: jobs run claude with your own key/) }),
    ]);
  });

  it('requires the key when the subscription routing cannot be read', async () => {
    const out = await createConfigService({ store, github: flows, objects, now: () => NOW, subscriptions: async () => { throw new Error('down'); } }).preview(OWNER, ID, config());
    expect(out.ok).toBe(false);
  });
});
