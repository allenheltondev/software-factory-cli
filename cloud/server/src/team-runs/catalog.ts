import { parse } from 'yaml';
import { allowedActorsFor, configSchema, workflowId, type UpdraftConfig } from '../../../../src/config/schema.js';
import type { Store } from '../store/store.js';
import { TEAM_RUN_LABEL } from './config.js';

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
   * applied the team run label to the issue.
   */
  actors: string[];
}

export interface CatalogTeam {
  name: string;
  /** Its enabled agents: a team run's code is written by these, taken in turn. */
  agents: CatalogAgent[];
}

export interface CatalogPool {
  name: string;
  /** Every agent it holds, on or off. */
  agents: (CatalogAgent & { enabled: boolean })[];
}

export interface TeamRunCatalog {
  status: 200;
  /** The active published config version: what a team run uses unless it names another. */
  configVersion: number;
  /** The pools of the active config with an enabled agent: what a team run's `teams` can name. */
  teams: CatalogTeam[];
  /**
   * Every pool of the active config with every agent it holds, those that are off marked so: why a
   * pool is not among `teams`, or runs fewer agents than it holds. Not what can be run: `teams` is.
   */
  pools: CatalogPool[];
  /** Every repository of the active config with its workflows: where a team run can start. */
  repositories: { repository: string; workflows: CatalogWorkflow[] }[];
  /** The repository asked for (`?repository=`), or the only one of the config. Absent otherwise, with what follows. */
  repository?: string;
  /** That repository's workflows: any of them can be a team run's. */
  workflows?: CatalogWorkflow[];
  /** Its open issues labeled `updraft:team-run`: the issues a team run can start on. */
  issues?: { number: number; title: string }[];
  issuesTruncated?: boolean;
}

export interface TeamRunCatalogDeps {
  installationId: number;
  store: Pick<Store, 'getTenant' | 'getConfigVersion'>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  /** GitHub, read with a token scoped to the one repository. */
  github: {
    openIssuesWithLabel(repository: string, repositoryId: number, label: string, limit: number): Promise<{ issues: { number: number; title: string }[]; truncated: boolean }>;
  };
}

/**
 * What the installation can run as team runs, for a tool that starts them (Nimbus): its
 * repositories and their workflows, the teams that can write the code, and for one repository the
 * open issues a run can be started on. Nothing here starts work.
 */
export function createTeamRunCatalog(deps: TeamRunCatalogDeps) {
  const deny = (status: number, disposition: string) => ({ status, disposition });
  return async (wanted?: string): Promise<TeamRunCatalog | { status: number; disposition: string }> => {
    const tenant = await deps.store.getTenant(deps.installationId, { consistent: true });
    if (tenant?.status !== 'active') return deny(404, 'team_runs_unavailable');
    const version = tenant.activeConfigVersion;
    if (!version || !(await deps.store.getConfigVersion(deps.installationId, version, { consistent: true }))) return deny(404, 'no_config');
    const yaml = await deps.readConfig(deps.installationId, version);
    if (!yaml) return deny(404, 'no_config');
    const config = configSchema.parse(parse(yaml));
    const names = Object.keys(config.repositories);
    const catalog: TeamRunCatalog = {
      status: 200,
      configVersion: version,
      teams: catalogTeams(config),
      pools: catalogPools(config),
      repositories: names.map((repository) => ({ repository, workflows: catalogWorkflows(config, repository) })),
    };
    const repository = wanted === undefined ? (names.length === 1 ? names[0] : undefined) : names.find((name) => name.toLowerCase() === wanted.toLowerCase());
    if (wanted !== undefined && !repository) return deny(404, 'repository_not_found');
    if (!repository) return catalog;
    const issues = await deps.github.openIssuesWithLabel(repository, config.repositories[repository]!.id, TEAM_RUN_LABEL, CATALOG_LIMITS.issues);
    return {
      ...catalog,
      repository,
      workflows: catalogWorkflows(config, repository),
      issues: issues.issues.map(({ number, title }) => ({ number, title })),
      issuesTruncated: issues.truncated,
    };
  };
}

function describe(config: UpdraftConfig, name: string): (CatalogAgent & { enabled: boolean }) | null {
  const agent = Object.hasOwn(config.agents, name) ? config.agents[name] : undefined;
  if (!agent) return null;
  return { name, adapter: agent.adapter ?? name, ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}), enabled: agent.enabled };
}

/** The repository's workflows a team run can use: every one (pinTeamRunConfig's own rule). */
export function catalogWorkflows(config: UpdraftConfig, repository: string): CatalogWorkflow[] {
  const repo = config.repositories[repository];
  if (!repo) return [];
  return repo.workflows.map((workflow) => ({ id: workflowId(workflow), actors: allowedActorsFor(config, workflow) }));
}

/** Every pool of the config, whether or not a workflow routes to it, with every agent it holds. */
export function catalogPools(config: UpdraftConfig): CatalogPool[] {
  return Object.entries(config.pools)
    .map(([name, pool]) => ({ name, agents: pool.agents.map((agent) => describe(config, agent)).filter((agent) => agent !== null) }));
}

/**
 * The pools a team run can name, whether or not a workflow routes to them: those with an enabled
 * agent (pinTeamRunConfig's own rule), with those agents only. Callers count on both.
 */
export function catalogTeams(config: UpdraftConfig): CatalogTeam[] {
  return catalogPools(config)
    .map(({ name, agents }) => ({ name, agents: agents.filter((agent) => agent.enabled).map(({ enabled: _enabled, ...agent }) => agent) }))
    .filter((team) => team.agents.length > 0);
}
