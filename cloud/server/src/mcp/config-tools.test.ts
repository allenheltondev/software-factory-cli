import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Caller } from '../caller.js';
import { FlowError, type GitHubFlows } from '../flows/github.js';
import type { ConfigService } from '../tenants/config-service.js';
import { defaultConsoleConfig, parseConsoleConfig, type ConsoleConfig } from '../tenants/console.js';
import { DEFAULT_PROMPTS } from '../tenants/default-prompts.js';
import { createRegistryPolicyService } from '../native/registries.js';
import type { RegistryPolicy } from '../store/store.js';
import { describeChanges, removeAgent, setAllowedActors, setRepository, setTeam } from './config-edits.js';
import { createMemoryMcpKeyStore, mintMcpKey, MAX_MCP_KEYS } from './keys.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const base = (): ConsoleConfig => {
  const c = defaultConsoleConfig({ offered: ['claude', 'codex'], login: 'pat' });
  c.repositories['acme/app'] = { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] };
  return c;
};

describe('config edits', () => {
  it('removes an agent from the roster and every team', () => {
    const c = base();
    const [first] = Object.keys(c.agents);
    const next = removeAgent(c, first!);
    expect(next.agents[first!]).toBeUndefined();
    expect(Object.values(next.pools).every((p) => !p.agents.includes(first!))).toBe(true);
    expect(c.agents[first!]).toBeDefined();
  });

  it('refuses a team of agents that do not exist', () => {
    expect(() => setTeam(base(), 'fast', { agents: ['nobody'] })).toThrow(/No agent named nobody/);
  });

  it('adds a repository with every workflow, and finds one without regard to case', () => {
    const c = base();
    c.workflows.fix = { ...c.workflows.implement!, label: 'fix' };
    expect(setRepository(c, 'acme/other', {}).repositories['acme/other']).toMatchObject({ enabled: true, workflows: ['implement', 'fix'], publish: 'draft-pr' });
    const paused = setRepository(c, 'ACME/App', { enabled: false });
    expect(Object.keys(paused.repositories)).toEqual(['acme/app']);
    expect(paused.repositories['acme/app']!.enabled).toBe(false);
  });

  it('adds and removes allowed actors without regard to case or @', () => {
    expect(setAllowedActors(base(), { add: ['@Sam', 'PAT'], remove: ['pat'] }).allowedActors).toEqual(['Sam']);
  });

  it('describes a change as paths, before and after', () => {
    const c = base();
    expect(describeChanges(c, setTeam(c, 'fast', { agents: [Object.keys(c.agents)[0]!] }))).toEqual([`pools.fast: added {"agents":["${Object.keys(c.agents)[0]}"]}`]);
  });
});

/** The app with the config service stood in for: validation is the real settings parser. */
function setup(opts: { source?: 'console' | 'tenant'; active?: number | null } = {}) {
  let config = base();
  let active: number | null = opts.active === undefined ? 3 : opts.active;
  const published: { caller: Caller; input: { config: unknown; baseVersion?: number | null; confirmAutoMerge?: boolean } }[] = [];
  const hasAutoMerge = (c: ConsoleConfig) => Object.entries(c.repositories).filter(([, r]) => r.autoMerge).map(([n]) => n);
  const svc = {
    load: vi.fn(async () => ({ activeVersion: active, source: opts.source ?? 'console', config: structuredClone(config), notices: [], agentKeys: { ANTHROPIC_API_KEY: true }, defaults: { prompts: DEFAULT_PROMPTS } })),
    preview: vi.fn(async (_c: Caller, _id: number, raw: unknown) => {
      const parsed = parseConsoleConfig(raw);
      if (!parsed.ok) return { ok: false, errors: parsed.errors, warnings: [] };
      const on = hasAutoMerge(parsed.config).filter((n) => !hasAutoMerge(config).includes(n));
      return { ok: true, yaml: 'version: 1', warnings: [], autoMergeTurnedOn: on };
    }),
    publish: vi.fn(async (caller: Caller, _id: number, input: { config: unknown; baseVersion?: number | null; confirmAutoMerge?: boolean }) => {
      if (input.baseVersion !== active) throw new FlowError('config_changed', 409, 'Version 4 was published since you started editing');
      const parsed = parseConsoleConfig(input.config);
      if (!parsed.ok) return { ok: false, errors: parsed.errors, warnings: [] };
      if (hasAutoMerge(parsed.config).some((n) => !hasAutoMerge(config).includes(n)) && !input.confirmAutoMerge) {
        throw new FlowError('auto_merge_unconfirmed', 409, 'Confirm turning on auto-merge for acme/app');
      }
      published.push({ caller, input });
      config = parsed.config;
      active = (active ?? 0) + 1;
      return { ok: true, version: active, yaml: '', warnings: [] };
    }),
    versions: vi.fn(async () => ({ activeVersion: active, versions: [] })),
  } as unknown as ConfigService;
  const github = { status: async () => ({ configured: true, linked: null, tenants: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' }] }) } as unknown as GitHubFlows;
  // Package registries: the real service over a store that keeps one versioned list.
  let registryPolicy: (RegistryPolicy & { version: number }) | null = null;
  const registries = createRegistryPolicyService({
    store: {
      getRegistryPolicy: async () => (registryPolicy ? structuredClone(registryPolicy) : null),
      putRegistryPolicy: async (_id: number, policy: RegistryPolicy, expected: number) => {
        if ((registryPolicy?.version ?? 0) !== expected) return 'conflict';
        registryPolicy = { ...policy, version: expected + 1 };
        return 'stored';
      },
    } as never,
    github: { member: async () => ({ tenant: { status: 'active' }, summary: { role: 'owner' }, githubLogin: 'pat' }) } as never,
  });
  const keys = createMemoryMcpKeyStore();
  const app = createApp({ resolveCaller: () => null, github, config: svc, registries, mcp: { keys, allowedOrigins: [], directory: { mayUse: async () => true }, now: () => NOW, log: () => undefined } });
  const keyFor = async (scopes: string[]) => {
    const m = mintMcpKey();
    await keys.put({ keyId: m.keyId, label: 'laptop', scopes, prefix: m.prefix, hash: m.hash, userSub: 'user-1', username: 'pat',
      createdAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 86_400_000).toISOString() }, MAX_MCP_KEYS);
    return m.plaintext;
  };
  const connect = async (scopes: string[]) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://updraft.test/api/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${await keyFor(scopes)}` } },
      fetch: async (input, init) => app.fetch(new Request(input as string | URL, init)),
    }));
    return client;
  };
  return { svc, published, connect, current: () => config, registries: () => registryPolicy,
    // Another editor publishes, or another owner saves the registries, meanwhile.
    publishElsewhere: () => { active = (active ?? 0) + 1; },
    saveRegistriesElsewhere: (hosts: string[]) => { registryPolicy = { hosts, updatedAt: '', updatedBy: 'sam', version: (registryPolicy?.version ?? 0) + 1 }; } };
}

const text = (r: unknown) => ((r as CallToolResult).content[0] as { text: string }).text;
const data = (r: unknown) => (r as CallToolResult).structuredContent as Record<string, unknown>;

describe('config tools', () => {
  it('offers the change tools to config:write only', async () => {
    const { connect } = setup();
    const reader = (await (await connect(['config:read'])).listTools()).tools.map((t) => t.name);
    expect(reader).toContain('get_teams');
    expect(reader.filter((n) => /^(set_|remove_|assign_|publish_|reactivate_|update_)/.test(n))).toEqual([]);
    const writer = (await (await connect(['config:write'])).listTools()).tools.map((t) => t.name);
    expect(writer).toEqual(expect.arrayContaining(['set_agent', 'remove_agent', 'set_team', 'remove_team', 'assign_team', 'set_workflow', 'remove_workflow',
      'set_repository', 'remove_repository', 'set_allowed_actors', 'publish_config', 'reactivate_config_version', 'update_telemetry', 'set_package_registries', 'set_subscription_routing']));
    expect(writer).not.toContain('start_issue');
  });

  it('shows agents, teams and where each team is used', async () => {
    const client = await setup().connect(['config:read']);
    const view = data(await client.callTool({ name: 'get_teams', arguments: {} }));
    expect(view.activeVersion).toBe(3);
    expect(view.teams).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'builders', usedBy: [{ workflow: 'implement', role: 'coding' }] }),
      expect.objectContaining({ name: 'reviewers', usedBy: [{ workflow: 'implement', role: 'review' }] }),
    ]));
    expect((view.agents as { provider: string; keySet?: boolean }[]).find((a) => a.provider === 'claude')).toMatchObject({ keySet: true });
  });

  it('previews a change without publishing, then publishes it as the person once confirmed', async () => {
    const { connect, published, current } = setup();
    const client = await connect(['config:write']);
    const agent = Object.keys(current().agents).find((a) => current().agents[a]!.adapter === 'claude')!;
    const preview = data(await client.callTool({ name: 'set_team', arguments: { team: 'solo', agents: [agent] } }));
    expect(preview).toMatchObject({ published: false, valid: true, base_version: 3, changes: [`pools.solo: added {"agents":["${agent}"]}`] });
    expect(published).toEqual([]);

    const assigned = await client.callTool({ name: 'assign_team', arguments: { team: 'solo', role: 'review', confirm: true, base_version: 3 } });
    expect(assigned.isError).toBe(true);
    expect(text(assigned)).toMatch(/no team solo/i);

    const done = data(await client.callTool({ name: 'set_team', arguments: { team: 'solo', agents: [agent], confirm: true, base_version: 3 } }));
    expect(done).toMatchObject({ published: true, version: 4 });
    expect(published[0]!.caller).toMatchObject({ sub: 'user-1', via: 'assistant' });
    expect(published[0]!.input.baseVersion).toBe(3);
    expect(current().pools.solo).toEqual({ agents: [agent] });

    // The preview's base is stale now: refused, nothing published.
    const stale = await client.callTool({ name: 'assign_team', arguments: { team: 'solo', role: 'review', confirm: true, base_version: 3 } });
    expect(stale.isError).toBe(true);
    expect(text(stale)).toMatch(/Version 4 was published since the preview/);
    expect(published).toHaveLength(1);
  });

  it('never publishes a confirmation without the version the person previewed, even after a concurrent edit', async () => {
    const { connect, published, svc, publishElsewhere } = setup();
    const client = await connect(['config:write']);
    const args = { add: ['sam'] };
    expect(data(await client.callTool({ name: 'set_allowed_actors', arguments: args }))).toMatchObject({ base_version: 3 });
    publishElsewhere();
    const omitted = await client.callTool({ name: 'set_allowed_actors', arguments: { ...args, confirm: true } });
    expect(omitted.isError).toBe(true);
    expect(text(omitted)).toMatch(/needs the base_version the preview returned/);
    const stale = await client.callTool({ name: 'set_allowed_actors', arguments: { ...args, confirm: true, base_version: 3 } });
    expect(text(stale)).toMatch(/Version 4 was published since the preview/);
    expect(svc.publish).not.toHaveBeenCalled();
    expect(published).toEqual([]);
  });

  it('previews, publishes and reads back the concurrency settings, and names the path of a bad one', async () => {
    const { connect } = setup();
    const client = await connect(['config:read', 'config:write']);
    const config = (await client.callTool({ name: 'get_config', arguments: {} }).then(data)).config as ConsoleConfig;
    const [agent] = Object.keys(config.agents);
    const next = { ...config, maxConcurrent: 9, agents: { ...config.agents, [agent!]: { ...config.agents[agent!]!, maxConcurrent: 3 } } };
    const bad = await client.callTool({ name: 'preview_config', arguments: { config: { ...next, maxConcurrent: 0 } } });
    expect(JSON.stringify(bad)).toContain('maxConcurrent');
    expect(data(bad)).toMatchObject({ ok: false, errors: [{ path: 'maxConcurrent', message: 'a whole number from 1 to 20' }] });
    expect(data(await client.callTool({ name: 'preview_config', arguments: { config: next } }))).toMatchObject({ ok: true });
    expect(data(await client.callTool({ name: 'publish_config', arguments: { config: next, base_version: 3, confirm: true } }))).toMatchObject({ version: 4 });
    expect(data(await client.callTool({ name: 'get_config', arguments: {} })).config).toMatchObject({ maxConcurrent: 9, agents: { [agent!]: { maxConcurrent: 3 } } });
  });

  it('keeps an explicit null base_version for the first version', async () => {
    const { connect, published } = setup({ active: null });
    const client = await connect(['config:write']);
    expect(data(await client.callTool({ name: 'set_allowed_actors', arguments: { add: ['sam'] } }))).toMatchObject({ base_version: null });
    expect(data(await client.callTool({ name: 'set_allowed_actors', arguments: { add: ['sam'], confirm: true, base_version: null } }))).toMatchObject({ published: true });
    expect(published[0]!.input.baseVersion).toBeNull();
  });

  it("saves package registries over the version the person read, and refuses a stale list without touching another owner's change", async () => {
    const { connect, registries, saveRegistriesElsewhere } = setup();
    const client = await connect(['config:write']);
    const read = data(await client.callTool({ name: 'get_package_registries', arguments: {} }));
    expect(read.version).toBe(0);
    saveRegistriesElsewhere(['acme.jfrog.io']);
    const stale = await client.callTool({ name: 'set_package_registries', arguments: { hosts: ['npm.acme.dev'], version: 0 } });
    expect(stale.isError).toBe(true);
    expect(text(stale)).toMatch(/Someone else changed the package registries/);
    expect(registries()).toMatchObject({ hosts: ['acme.jfrog.io'], version: 1 });
    expect(data(await client.callTool({ name: 'set_package_registries', arguments: { hosts: ['acme.jfrog.io', 'npm.acme.dev'], version: 1 } }))).toMatchObject({ version: 2 });
    expect(registries()).toMatchObject({ hosts: ['acme.jfrog.io', 'npm.acme.dev'], version: 2 });
    // The version is required: no list is saved over whatever happens to be current.
    expect((await client.callTool({ name: 'set_package_registries', arguments: { hosts: [] } })).isError).toBe(true);
    expect(registries()!.version).toBe(2);
  });

  it("returns the validator's problems for a change that cannot be published", async () => {
    const client = await setup().connect(['config:write']);
    const out = data(await client.callTool({ name: 'set_workflow', arguments: { workflow: 'fix', label: 'fix', timeout_minutes: 1440, max_revisions: 20 } }));
    expect(out.published).toBe(false);
    if (out.valid === false) expect(out.problems).toEqual(expect.arrayContaining([expect.objectContaining({ path: expect.any(String) })]));
    expect(out.changes).toEqual(expect.arrayContaining([expect.stringMatching(/^workflows\.fix: added/)]));
  });

  it('needs confirm_auto_merge to turn auto-merge on', async () => {
    const { connect, published } = setup();
    const client = await connect(['config:write']);
    const args = { repository: 'acme/app', auto_merge: { method: 'squash' } };
    const preview = data(await client.callTool({ name: 'set_repository', arguments: args }));
    expect(preview).toMatchObject({ autoMergeTurnedOn: ['acme/app'], needs: 'confirm_auto_merge: true' });
    const refused = await client.callTool({ name: 'set_repository', arguments: { ...args, confirm: true, base_version: 3 } });
    expect(text(refused)).toBe('Confirm turning on auto-merge for acme/app');
    expect(published).toEqual([]);
    expect(data(await client.callTool({ name: 'set_repository', arguments: { ...args, confirm: true, base_version: 3, confirm_auto_merge: true } }))).toMatchObject({ published: true });
  });

  it('refuses to remove a team a workflow uses, and to edit an operator-written config', async () => {
    const client = await setup().connect(['config:write']);
    expect(text(await client.callTool({ name: 'remove_team', arguments: { team: 'builders' } }))).toMatch(/used by implement \(coding\)/);
    const tenant = await setup({ source: 'tenant' }).connect(['config:write']);
    expect(text(await tenant.callTool({ name: 'set_allowed_actors', arguments: { add: ['sam'] } }))).toMatch(/config document/);
  });

  it('says when nothing would change', async () => {
    const client = await setup().connect(['config:write']);
    expect(data(await client.callTool({ name: 'set_allowed_actors', arguments: { add: ['pat'] } }))).toMatchObject({ changed: false });
  });
});

describe('get_agent_models', () => {
  it('returns the Kiro models the last job listed for the installation, through the console route, to config:read', async () => {
    const { createMemoryStore } = await import('../store/store.js');
    const { createAgentKeyService } = await import('../tenants/agent-key-service.js');
    const store = createMemoryStore();
    await store.putTenantWithMember({ installationId: 7, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 7, sub: 'user-1', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' });
    await store.putAgentKeyMeta(7, { name: 'KIRO_API_KEY', updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'pat' });
    const member = vi.fn(async () => ({ tenant: { status: 'active' }, summary: { role: 'owner' }, githubLogin: 'pat' }));
    const agentKeys = createAgentKeyService({ store, github: { member, configContext: member } as never, secrets: { put: async () => undefined, remove: async () => undefined }, check: async () => 'unchecked' });
    const github = { status: async () => ({ configured: true, linked: null, tenants: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' }] }) } as unknown as GitHubFlows;
    const keys = createMemoryMcpKeyStore();
    const app = createApp({ resolveCaller: () => null, github, agentKeys, mcp: { keys, allowedOrigins: [], directory: { mayUse: async () => true }, now: () => NOW, log: () => undefined } });
    const m = mintMcpKey();
    await keys.put({ keyId: m.keyId, label: 'laptop', scopes: ['config:read'], prefix: m.prefix, hash: m.hash, userSub: 'user-1', username: 'pat',
      createdAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 86_400_000).toISOString() }, MAX_MCP_KEYS);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('http://updraft.test/api/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${m.plaintext}` } },
      fetch: async (input, init) => app.fetch(new Request(input as string | URL, init)),
    }));

    const before = data(await client.callTool({ name: 'get_agent_models', arguments: {} })) as { models: Array<Record<string, unknown>> };
    expect(before.models).toEqual([expect.objectContaining({ provider: 'kiro', keyConfigured: true, models: [], note: expect.stringMatching(/No job has listed kiro models yet/) })]);

    await store.recordAgentModels(7, { adapter: 'kiro', models: ['auto', 'claude-sonnet-4.5'], defaultModel: 'auto', cliVersion: '3.5.0', seenAt: '2026-12-10T00:00:00.000Z', jobId: 'job_k1', keyUpdatedAt: '2026-12-01T00:00:00.000Z' });
    const after = data(await client.callTool({ name: 'get_agent_models', arguments: {} })) as { models: Array<Record<string, unknown>> };
    expect(after.models).toEqual([{ provider: 'kiro', keyConfigured: true, models: ['auto', 'claude-sonnet-4.5'], defaultModel: 'auto', cliVersion: '3.5.0', seenAt: '2026-12-10T00:00:00.000Z', jobId: 'job_k1', listedWithCurrentKey: true, note: expect.stringMatching(/as the kiro CLI listed them/i) }]);

    // A key rotated after the listing: the note says the list may be out of date.
    await store.putAgentKeyMeta(7, { name: 'KIRO_API_KEY', updatedAt: '2026-12-15T00:00:00.000Z', updatedBy: 'pat' });
    const rotated = data(await client.callTool({ name: 'get_agent_models', arguments: {} })) as { models: Array<{ note: string; listedWithCurrentKey: boolean }> };
    expect(rotated.models[0]).toMatchObject({ listedWithCurrentKey: false, note: expect.stringMatching(/with an earlier KIRO_API_KEY/) });
  });
});
