import { describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import { createMemoryStore, type ConfigVersion, type Tenant } from '../store/store.js';
import { defaultConsoleConfig, parseConsoleConfig, toTenantSubmission } from '../tenants/console.js';
import { publishTenantConfig } from '../tenants/publish.js';
import { configPrefix } from '../tenants/paths.js';
import { CATALOG_LIMITS, catalogTeams, catalogWorkflows, createTeamRunCatalog } from './catalog.js';
import { TEAM_RUN_LABEL, TeamRunError, pinTeamRunConfig } from './config.js';

const config = () => configSchema.parse({
  version: 1,
  dispatch: { allowedActors: ['alice'] },
  agents: {
    fast: { adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low' },
    deep: { adapter: 'claude', model: 'deep-2' },
    off: { adapter: 'codex', model: 'gpt', enabled: false },
    nomodel: { adapter: 'codex' },
    judge: { adapter: 'codex', model: 'judge-1' },
  },
  pools: { builders: { agents: ['fast', 'deep', 'off', 'nomodel'] }, reviewers: { agents: ['judge'] }, idle: { agents: ['off'] } },
  actions: { build: { prompt: 'prompts/build.md', reviewPrompt: 'prompts/review.md' } },
  repositories: {
    'owner/sandbox': {
      id: 1,
      workflows: [
        { id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'ready' } },
        { id: 'triaged', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'triaged' }, allowedActors: ['bob'] },
      ],
    },
    'owner/app': { id: 2, workflows: [{ id: 'app', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'ready' } }] },
  },
});

function deps(overrides: Partial<Parameters<typeof createTeamRunCatalog>[0]> = {}) {
  const github = {
    openIssuesWithLabel: vi.fn(async () => ({ issues: [{ number: 17, title: 'Add retry backoff' }], truncated: false })),
  };
  return {
    github,
    deps: {
      installationId: 42,
      store: {
        getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 3 }) as unknown as Tenant),
        getConfigVersion: vi.fn(async () => ({ version: 3 }) as unknown as ConfigVersion),
      },
      readConfig: vi.fn(async () => stringify(config())),
      github,
      ...overrides,
    },
  };
}

const teams = [
  { name: 'builders', agents: [
    { name: 'fast', adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low', enabled: true },
    { name: 'deep', adapter: 'claude', model: 'deep-2', enabled: true },
    { name: 'off', adapter: 'codex', model: 'gpt', enabled: false },
    { name: 'nomodel', adapter: 'codex', enabled: true },
  ] },
  { name: 'reviewers', agents: [{ name: 'judge', adapter: 'codex', model: 'judge-1', enabled: true }] },
  { name: 'idle', agents: [{ name: 'off', adapter: 'codex', model: 'gpt', enabled: false }] },
];
const repositories = [
  { repository: 'owner/sandbox', workflows: [{ id: 'build', actors: ['alice'] }, { id: 'triaged', actors: ['bob'] }] },
  { repository: 'owner/app', workflows: [{ id: 'app', actors: ['alice'] }] },
];

describe('team run catalog', () => {
  it('lists every repository with its workflows and the teams, and no issues until a repository is named', async () => {
    const { deps: d, github } = deps();
    expect(await createTeamRunCatalog(d)()).toEqual({ status: 200, configVersion: 3, teams, repositories });
    expect(github.openIssuesWithLabel).not.toHaveBeenCalled();
  });

  it('lists the workflows and open team run issues of the repository asked for, whatever its case', async () => {
    const { deps: d, github } = deps();
    expect(await createTeamRunCatalog(d)('Owner/Sandbox')).toEqual({
      status: 200,
      configVersion: 3,
      teams,
      repositories,
      repository: 'owner/sandbox',
      workflows: [{ id: 'build', actors: ['alice'] }, { id: 'triaged', actors: ['bob'] }],
      issues: [{ number: 17, title: 'Add retry backoff' }],
      issuesTruncated: false,
    });
    expect(github.openIssuesWithLabel).toHaveBeenCalledWith('owner/sandbox', 1, TEAM_RUN_LABEL, CATALOG_LIMITS.issues);
  });

  it('answers for the only repository of a config without being asked', async () => {
    const one = config();
    delete one.repositories['owner/app'];
    const { deps: d, github } = deps({ readConfig: vi.fn(async () => stringify(one)) });
    expect(await createTeamRunCatalog(d)()).toMatchObject({ repository: 'owner/sandbox', issues: [{ number: 17, title: 'Add retry backoff' }] });
    expect(github.openIssuesWithLabel).toHaveBeenCalledWith('owner/sandbox', 1, TEAM_RUN_LABEL, CATALOG_LIMITS.issues);
  });

  it('passes on what GitHub left out', async () => {
    const { deps: d, github } = deps();
    github.openIssuesWithLabel.mockResolvedValueOnce({ issues: [], truncated: true });
    expect(await createTeamRunCatalog(d)('owner/app')).toMatchObject({ repository: 'owner/app', issues: [], issuesTruncated: true });
  });

  it('answers as a team run does when there is nothing to start from', async () => {
    const inactive = deps({ store: { getTenant: vi.fn(async () => ({ status: 'suspended' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createTeamRunCatalog(inactive.deps)()).toEqual({ status: 404, disposition: 'team_runs_unavailable' });

    const unpublished = deps({ store: { getTenant: vi.fn(async () => ({ status: 'active' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createTeamRunCatalog(unpublished.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const unreadable = deps({ readConfig: vi.fn(async () => null) });
    expect(await createTeamRunCatalog(unreadable.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const elsewhere = deps();
    expect(await createTeamRunCatalog(elsewhere.deps)('owner/none')).toEqual({ status: 404, disposition: 'repository_not_found' });
    expect(elsewhere.github.openIssuesWithLabel).not.toHaveBeenCalled();
  });

  it('lists every workflow of the repository, and every team, one with no enabled agent too', () => {
    expect(catalogWorkflows(config(), 'owner/app').map((w) => w.id)).toEqual(['app']);
    expect(catalogWorkflows(config(), 'owner/none')).toEqual([]);
    expect(catalogTeams(config()).map((t) => t.name)).toEqual(['builders', 'reviewers', 'idle']);
  });
});

describe('the catalog of published settings', () => {
  /** Settings as the console and get_teams hold them: only builders and reviewers have a workflow. */
  const settings = (arms: boolean) => {
    const base = defaultConsoleConfig({ offered: ['claude', 'codex'], login: 'pat' });
    return {
      ...base,
      agents: {
        ...base.agents,
        ...(arms ? {
          'mistral-flash': { adapter: 'vibe', model: 'mistral-5-flash', effort: 'high', enabled: true },
          'kiro-ergo': { adapter: 'kiro', enabled: false },
        } : {}),
      },
      pools: { ...base.pools, ...(arms ? { 'arm-mistral-flash': { agents: ['mistral-flash'] }, 'arm-kiro-ergo': { agents: ['kiro-ergo'] } } : {}) },
      repositories: { 'acme/web': { enabled: true, workflows: ['implement'], publish: 'draft-pr', commentOnFailure: true, verify: [] } },
      // Upgraded from version 1: its old pool names still resolve.
      legacy: { pools: { implement: 'builders', 'implement.review': 'reviewers' }, workflows: {} },
    };
  };

  /** Publishes them as the console does, and reads the catalog from what was stored. */
  async function published(arms: boolean) {
    const parsed = parseConsoleConfig(settings(arms));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    const store = createMemoryStore();
    await store.putTenantWithMember(
      { installationId: 42, accountId: 1, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: 's' },
      { installationId: 42, sub: 's', role: 'owner', githubUserId: 1, githubLogin: 'pat', addedAt: '' },
    );
    const objects = new Map<string, string>();
    const out = await publishTenantConfig(
      { installationId: 42, submission: toTenantSubmission(parsed.config), platform: { appId: 1 }, repositoryIds: new Map([['acme/web', 9]]), publishedBy: 'pat' },
      { store, putObject: async (key, body) => void objects.set(key, body) },
    );
    if (!out.ok) throw new Error(JSON.stringify(out));
    const catalog = await createTeamRunCatalog({
      installationId: 42, store,
      readConfig: async (id, version) => objects.get(`${configPrefix(id, version)}config.yaml`) ?? null,
      github: { openIssuesWithLabel: async () => ({ issues: [], truncated: false }) },
    })();
    if (!('teams' in catalog)) throw new Error(JSON.stringify(catalog));
    return { catalog, config: configSchema.parse(parse(out.yaml)), pools: Object.keys(parsed.config.pools) };
  }

  it('lists a pool no workflow uses, with its agent, and one whose agent is off as off', async () => {
    const { catalog } = await published(true);
    expect(catalog.teams).toContainEqual({ name: 'arm-mistral-flash', agents: [{ name: 'mistral-flash', adapter: 'vibe', model: 'mistral-5-flash', effort: 'high', enabled: true }] });
    expect(catalog.teams).toContainEqual({ name: 'arm-kiro-ergo', agents: [{ name: 'kiro-ergo', adapter: 'kiro', enabled: false }] });
  });

  it('lists every pool of the settings, and a team run accepts exactly those with an agent on', async () => {
    const { catalog, config: compiled, pools } = await published(true);
    expect(catalog.teams.map((t) => t.name).sort()).toEqual([...pools, 'implement', 'implement.review'].sort());
    for (const team of catalog.teams) {
      const pin = () => pinTeamRunConfig(compiled, { repository: 'acme/web', workflowId: 'implement', team: team.name });
      if (team.agents.some((a) => a.enabled)) expect(pin().repositories['acme/web']!.workflows[0]!.pool).toBe(team.name);
      else expect(pin).toThrow(TeamRunError);
    }
  });

  it('changes nothing about the pools and repositories workflows use', async () => {
    const [without, withArms] = [await published(false), await published(true)];
    expect(withArms.catalog.teams.filter((t) => !t.name.startsWith('arm-'))).toEqual(without.catalog.teams);
    expect(withArms.catalog.repositories).toEqual(without.catalog.repositories);
    expect(withArms.config.repositories).toEqual(without.config.repositories);
  });
});
