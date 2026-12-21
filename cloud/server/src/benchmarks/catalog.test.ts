import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import type { ConfigVersion, Tenant } from '../store/store.js';
import { CATALOG_LIMITS, benchmarkTeams, benchmarkWorkflows, createBenchmarkCatalog } from './catalog.js';
import { BENCHMARK_LABEL } from './config.js';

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

function deps(overrides: Partial<Parameters<typeof createBenchmarkCatalog>[0]> = {}) {
  const github = {
    openIssuesWithLabel: vi.fn(async () => ({ issues: [{ number: 17, title: 'Add retry backoff' }], truncated: false })),
  };
  return {
    github,
    deps: {
      installationId: 42,
      repositoryId: 1,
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

describe('benchmark catalog', () => {
  it('lists the workflows, teams and open benchmark issues of the benchmark repository', async () => {
    const { deps: d, github } = deps();
    expect(await createBenchmarkCatalog(d)()).toEqual({
      status: 200,
      repository: 'owner/sandbox',
      configVersion: 3,
      workflows: [{ id: 'build', actors: ['alice'] }, { id: 'triaged', actors: ['bob'] }],
      teams: [
        { name: 'builders', agents: [
          { name: 'fast', adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low' },
          { name: 'deep', adapter: 'claude', model: 'deep-2' },
          { name: 'nomodel', adapter: 'codex' },
        ] },
        { name: 'reviewers', agents: [{ name: 'judge', adapter: 'codex', model: 'judge-1' }] },
      ],
      issues: [{ number: 17, title: 'Add retry backoff' }],
      issuesTruncated: false,
    });
    expect(github.openIssuesWithLabel).toHaveBeenCalledWith('owner/sandbox', BENCHMARK_LABEL, CATALOG_LIMITS.issues);
  });

  it('passes on what GitHub left out', async () => {
    const { deps: d, github } = deps();
    github.openIssuesWithLabel.mockResolvedValueOnce({ issues: [], truncated: true });
    expect(await createBenchmarkCatalog(d)()).toMatchObject({ issues: [], issuesTruncated: true });
  });

  it('answers as a team run does when there is nothing to build from', async () => {
    const inactive = deps({ store: { getTenant: vi.fn(async () => ({ status: 'suspended' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createBenchmarkCatalog(inactive.deps)()).toEqual({ status: 404, disposition: 'benchmark_unavailable' });

    const unpublished = deps({ store: { getTenant: vi.fn(async () => ({ status: 'active' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createBenchmarkCatalog(unpublished.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const unreadable = deps({ readConfig: vi.fn(async () => null) });
    expect(await createBenchmarkCatalog(unreadable.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const elsewhere = deps({ repositoryId: 99 });
    expect(await createBenchmarkCatalog(elsewhere.deps)()).toEqual({ status: 404, disposition: 'benchmark_repository_not_configured' });
    expect(elsewhere.github.openIssuesWithLabel).not.toHaveBeenCalled();
  });

  it('lists every workflow of the repository, and only teams with an enabled agent', () => {
    expect(benchmarkWorkflows(config(), 'owner/app').map((w) => w.id)).toEqual(['app']);
    expect(benchmarkWorkflows(config(), 'owner/none')).toEqual([]);
    expect(benchmarkTeams(config()).map((t) => t.name)).toEqual(['builders', 'reviewers']);
  });
});
