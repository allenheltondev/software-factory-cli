import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import type { ConfigVersion, Tenant } from '../store/store.js';
import { CATALOG_LIMITS, catalogTeams, catalogWorkflows, createTeamRunCatalog } from './catalog.js';
import { TEAM_RUN_LABEL } from './config.js';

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
    { name: 'fast', adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low' },
    { name: 'deep', adapter: 'claude', model: 'deep-2' },
    { name: 'nomodel', adapter: 'codex' },
  ] },
  { name: 'reviewers', agents: [{ name: 'judge', adapter: 'codex', model: 'judge-1' }] },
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

  it('lists every workflow of the repository, and only teams with an enabled agent', () => {
    expect(catalogWorkflows(config(), 'owner/app').map((w) => w.id)).toEqual(['app']);
    expect(catalogWorkflows(config(), 'owner/none')).toEqual([]);
    expect(catalogTeams(config()).map((t) => t.name)).toEqual(['builders', 'reviewers']);
  });
});
