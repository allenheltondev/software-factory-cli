import { describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { configSchema } from '../../../../src/config/schema.js';
import type { ConfigVersion, Tenant } from '../store/store.js';
import { CATALOG_LIMITS, HIDDEN_REF_PREFIX, benchmarkWorkflows, createBenchmarkCatalog } from './catalog.js';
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
  pools: { builders: { agents: ['fast', 'deep', 'off', 'nomodel'] }, reviewers: { agents: ['judge'] } },
  actions: { build: { prompt: 'prompts/build.md', reviewPrompt: 'prompts/review.md' }, plain: { prompt: 'prompts/plain.md' } },
  repositories: {
    'owner/sandbox': {
      id: 1,
      workflows: [
        { id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } },
        { id: 'plain', action: 'plain', pool: 'builders', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } },
        { id: 'normal', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'ready' } },
      ],
    },
    'owner/app': { id: 2, workflows: [{ id: 'app', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'ready' } }] },
  },
});

function deps(overrides: Partial<Parameters<typeof createBenchmarkCatalog>[0]> = {}) {
  const github = {
    repositoryIsPrivate: vi.fn(async () => true),
    openIssuesWithLabel: vi.fn(async () => ({ issues: [{ number: 17, title: 'Add retry backoff' }], truncated: false })),
    matchingRefs: vi.fn(async () => ({ refs: [{ ref: 'refs/updraft/hidden/retry', sha: 'a'.repeat(40) }], truncated: false })),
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
  it('lists what a benchmark can be built from in the benchmark repository', async () => {
    const { deps: d, github } = deps();
    const catalog = await createBenchmarkCatalog(d)();

    expect(catalog).toEqual({
      status: 200,
      repository: 'owner/sandbox',
      private: true,
      configVersion: 3,
      workflows: [
        {
          id: 'build',
          builders: [
            { name: 'fast', adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low' },
            { name: 'deep', adapter: 'claude', model: 'deep-2' },
          ],
          judges: [
            { name: 'fast', adapter: 'vibe', model: 'mistral-5-0-flash', effort: 'low' },
            { name: 'deep', adapter: 'claude', model: 'deep-2' },
            { name: 'judge', adapter: 'codex', model: 'judge-1' },
          ],
          actors: ['alice'],
        },
        // No review prompt on its action: nothing can judge it.
        { id: 'plain', builders: expect.any(Array), judges: [], actors: ['alice'] },
      ],
      issues: [{ number: 17, title: 'Add retry backoff' }],
      issuesTruncated: false,
      hiddenRefs: [{ ref: 'refs/updraft/hidden/retry', sha: 'a'.repeat(40) }],
      hiddenRefsTruncated: false,
    });
    expect(d.store.getConfigVersion).toHaveBeenCalledWith(42, 3, { consistent: true });
    expect(d.readConfig).toHaveBeenCalledWith(42, 3);
    expect(github.repositoryIsPrivate).toHaveBeenCalledWith('owner/sandbox');
    expect(github.openIssuesWithLabel).toHaveBeenCalledWith('owner/sandbox', BENCHMARK_LABEL, CATALOG_LIMITS.issues);
    expect(github.matchingRefs).toHaveBeenCalledWith('owner/sandbox', HIDDEN_REF_PREFIX, CATALOG_LIMITS.refs);
  });

  it('passes on what GitHub left out', async () => {
    const { deps: d, github } = deps();
    github.openIssuesWithLabel.mockResolvedValueOnce({ issues: [], truncated: true });
    github.matchingRefs.mockResolvedValueOnce({ refs: [], truncated: true });
    github.repositoryIsPrivate.mockResolvedValueOnce(false);
    expect(await createBenchmarkCatalog(d)()).toMatchObject({ private: false, issuesTruncated: true, hiddenRefsTruncated: true });
  });

  it('answers as dispatch does when there is nothing to build from', async () => {
    const inactive = deps({ store: { getTenant: vi.fn(async () => ({ status: 'suspended' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createBenchmarkCatalog(inactive.deps)()).toEqual({ status: 404, disposition: 'benchmark_unavailable' });

    const unpublished = deps({ store: { getTenant: vi.fn(async () => ({ status: 'active' }) as unknown as Tenant), getConfigVersion: vi.fn() } });
    expect(await createBenchmarkCatalog(unpublished.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const missing = deps({
      store: {
        getTenant: vi.fn(async () => ({ status: 'active', activeConfigVersion: 3 }) as unknown as Tenant),
        getConfigVersion: vi.fn(async () => null),
      },
    });
    expect(await createBenchmarkCatalog(missing.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const unreadable = deps({ readConfig: vi.fn(async () => null) });
    expect(await createBenchmarkCatalog(unreadable.deps)()).toEqual({ status: 404, disposition: 'no_config' });

    const elsewhere = deps({ repositoryId: 99 });
    expect(await createBenchmarkCatalog(elsewhere.deps)()).toEqual({ status: 404, disposition: 'benchmark_repository_not_configured' });
    expect(elsewhere.github.openIssuesWithLabel).not.toHaveBeenCalled();
  });

  it('lists only workflows the benchmark label triggers, and nothing for an unknown repository', () => {
    expect(benchmarkWorkflows(config(), 'owner/sandbox').map((w) => w.id)).toEqual(['build', 'plain']);
    expect(benchmarkWorkflows(config(), 'owner/app')).toEqual([]);
    expect(benchmarkWorkflows(config(), 'owner/none')).toEqual([]);
  });
});
