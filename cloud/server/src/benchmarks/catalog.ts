import { parse } from 'yaml';
import { allowedActorsFor, configSchema, workflowId, type UpdraftConfig } from '../../../../src/config/schema.js';
import type { Store } from '../store/store.js';
import { BENCHMARK_LABEL } from './config.js';

/** At most this many issues, so one answer stays small. */
export const CATALOG_LIMITS = { issues: 300 } as const;

export interface CatalogAgent {
  name: string;
  adapter: string;
  model?: string;
  effort?: string;
}

export interface CatalogWorkflow {
  id: string;
  /**
   * GitHub logins allowed to start it. A team run names one, and the job checks that login
   * applied the benchmark label to the issue.
   */
  actors: string[];
}

export interface CatalogTeam {
  name: string;
  /** Its enabled agents: a team run's code is written by these, taken in turn. */
  agents: CatalogAgent[];
}

export interface BenchmarkCatalog {
  status: 200;
  repository: string;
  /** The active published config version: what a team run uses unless it names another. */
  configVersion: number;
  /** The repository's workflows: any of them can be a team run's. */
  workflows: CatalogWorkflow[];
  /** The pools of the active config with an enabled agent: what a team run's `teams` can name. */
  teams: CatalogTeam[];
  /** The open issues labeled `updraft:benchmark`: the issues a team run can start on. */
  issues: { number: number; title: string }[];
  issuesTruncated: boolean;
}

export interface BenchmarkCatalogDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getConfigVersion'>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  /** GitHub, read with a token scoped to the benchmark repository. */
  github: {
    openIssuesWithLabel(repository: string, label: string, limit: number): Promise<{ issues: { number: number; title: string }[]; truncated: boolean }>;
  };
}

/**
 * What the benchmark repository can run, for a tool that builds benchmarks (Nimbus): its
 * workflows, the teams that can write the code, and the open issues a task can be. Nothing here
 * starts work.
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
    const issues = await deps.github.openIssuesWithLabel(repository, BENCHMARK_LABEL, CATALOG_LIMITS.issues);
    return {
      status: 200,
      repository,
      configVersion: version,
      workflows: benchmarkWorkflows(config, repository),
      teams: benchmarkTeams(config),
      issues: issues.issues.map(({ number, title }) => ({ number, title })),
      issuesTruncated: issues.truncated,
    };
  };
}

function describe(config: UpdraftConfig, name: string): CatalogAgent | null {
  const agent = Object.hasOwn(config.agents, name) ? config.agents[name] : undefined;
  if (!agent?.enabled) return null;
  return { name, adapter: agent.adapter ?? name, ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}) };
}

/** The repository's workflows a team run can use: every one (pinTeamRunConfig's own rule). */
export function benchmarkWorkflows(config: UpdraftConfig, repository: string): CatalogWorkflow[] {
  const repo = config.repositories[repository];
  if (!repo) return [];
  return repo.workflows.map((workflow) => ({ id: workflowId(workflow), actors: allowedActorsFor(config, workflow) }));
}

/** The pools a team run can name: those with an enabled agent (pinTeamRunConfig's own rule). */
export function benchmarkTeams(config: UpdraftConfig): CatalogTeam[] {
  return Object.entries(config.pools)
    .map(([name, pool]) => ({ name, agents: pool.agents.map((agent) => describe(config, agent)).filter((agent): agent is CatalogAgent => agent !== null) }))
    .filter((team) => team.agents.length > 0);
}
