import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { issueBodyText } from '../../../../src/agents/prompt.js';
import { allowedActorsFor, configSchema, workflowId, type UpdraftConfig } from '../../../../src/config/schema.js';
import type { Store } from '../store/store.js';
import { BENCHMARK_LABEL, builderPools } from './config.js';

/** Where hidden-test suites live in the benchmark repository (cloud/README.md#benchmark-hidden-tests). */
export const HIDDEN_REF_PREFIX = 'updraft/hidden/';
/** At most this many of each, so one answer stays small. */
export const CATALOG_LIMITS = { issues: 300, refs: 500 } as const;

export interface CatalogAgent {
  name: string;
  adapter: string;
  model: string;
  effort?: string;
}

export interface CatalogWorkflow {
  id: string;
  /** Agents that can be an arm: enabled, with an explicit model, in one of the workflow's builder pools. */
  builders: CatalogAgent[];
  /** Agents that can judge: enabled with an explicit model; none when the action has no review prompt. */
  judges: CatalogAgent[];
  /**
   * GitHub logins allowed to dispatch it. A dispatch names one, and the runner checks that
   * login applied the benchmark label to the issue.
   */
  actors: string[];
}

export interface BenchmarkCatalog {
  status: 200;
  repository: string;
  /** Hidden tests are refused unless GitHub says the repository is private. */
  private: boolean;
  /** The active published config version: what a new benchmark should pin. */
  configVersion: number;
  workflows: CatalogWorkflow[];
  /**
   * `bodySha256`: lowercase hex SHA-256 of the issue body as the implementing agent is given it
   * (issueBodyText: trimmed, line endings normalised); an empty body is the digest of "".
   */
  issues: { number: number; title: string; bodySha256: string }[];
  issuesTruncated: boolean;
  hiddenRefs: { ref: string; sha: string }[];
  hiddenRefsTruncated: boolean;
}

export interface BenchmarkCatalogDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getConfigVersion'>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  /** GitHub, read with a token scoped to the benchmark repository. */
  github: {
    repositoryIsPrivate(repository: string): Promise<boolean>;
    openIssuesWithLabel(repository: string, label: string, limit: number): Promise<{ issues: { number: number; title: string; body: string }[]; truncated: boolean }>;
    matchingRefs(repository: string, prefix: string, limit: number): Promise<{ refs: { ref: string; sha: string }[]; truncated: boolean }>;
  };
}

/**
 * What the benchmark installation can run, for a tool that builds benchmarks (Nimbus's
 * Benchmarks tab, #235): the benchmark repository's benchmark workflows with the agents that
 * can be an arm or the judge of each, the open issues a case can be, and the hidden-test refs a
 * case can be graded by, each with the commit to pin. Nothing here starts work.
 */
export function createBenchmarkCatalog(deps: BenchmarkCatalogDeps) {
  const deny = (status: number, disposition: string) => ({ status, disposition });
  return async (): Promise<BenchmarkCatalog | { status: number; disposition: string }> => {
    const tenant = await deps.store.getTenant(deps.installationId, { consistent: true });
    if (tenant?.status !== 'active') return deny(404, 'benchmark_unavailable');
    const version = tenant.activeConfigVersion;
    if (!version || !(await deps.store.getConfigVersion(deps.installationId, version, { consistent: true }))) return deny(404, 'no_config');
    const yaml = await deps.readConfig(deps.installationId, version);
    if (!yaml) return deny(404, 'no_config');
    const config = configSchema.parse(parse(yaml));
    const repository = Object.keys(config.repositories).find((name) => config.repositories[name]!.id === deps.repositoryId);
    if (!repository) return deny(404, 'benchmark_repository_not_configured');

    const [isPrivate, issues, refs] = await Promise.all([
      deps.github.repositoryIsPrivate(repository),
      deps.github.openIssuesWithLabel(repository, BENCHMARK_LABEL, CATALOG_LIMITS.issues),
      deps.github.matchingRefs(repository, HIDDEN_REF_PREFIX, CATALOG_LIMITS.refs),
    ]);
    return {
      status: 200,
      repository,
      private: isPrivate,
      configVersion: version,
      workflows: benchmarkWorkflows(config, repository),
      issues: issues.issues.map(({ number, title, body }) => ({ number, title, bodySha256: bodySha256(body) })),
      issuesTruncated: issues.truncated,
      hiddenRefs: refs.refs,
      hiddenRefsTruncated: refs.truncated,
    };
  };
}

/** The digest a benchmark tool compares to tell whether a case's task text changed (#243). */
export function bodySha256(body: string): string {
  return createHash('sha256').update(issueBodyText(body)).digest('hex');
}

function describe(config: UpdraftConfig, name: string): CatalogAgent | null {
  const agent = Object.hasOwn(config.agents, name) ? config.agents[name] : undefined;
  if (!agent?.enabled || !agent.model) return null;
  return { name, adapter: agent.adapter ?? name, model: agent.model, ...(agent.effort ? { effort: agent.effort } : {}) };
}

/** The repository's workflows a benchmark can dispatch, each with who can build and who can judge (pinBenchmarkConfig's own rules). */
export function benchmarkWorkflows(config: UpdraftConfig, repository: string): CatalogWorkflow[] {
  const repo = config.repositories[repository];
  if (!repo) return [];
  return repo.workflows
    // Exactly the label dispatch requires (dispatch.ts), so every workflow listed can be dispatched.
    .filter((workflow) => workflow.trigger.label === BENCHMARK_LABEL)
    .map((workflow) => {
      const pools = builderPools(workflow);
      const builderNames = [...new Set(pools.flatMap((pool) => config.pools[pool]?.agents ?? []))];
      const action = Object.hasOwn(config.actions, workflow.action) ? config.actions[workflow.action] : undefined;
      const judgeNames = action?.reviewPrompt ? Object.keys(config.agents) : [];
      return {
        id: workflowId(workflow),
        builders: builderNames.map((name) => describe(config, name)).filter((agent): agent is CatalogAgent => agent !== null),
        judges: judgeNames.map((name) => describe(config, name)).filter((agent): agent is CatalogAgent => agent !== null),
        actors: allowedActorsFor(config, workflow),
      };
    });
}
