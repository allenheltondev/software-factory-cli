import { parse, stringify } from 'yaml';
import { allowedActorsFor, configSchema, workflowId } from '../../../../src/config/schema.js';
import { isAllowedActor } from '../../../../src/poller/review-trigger.js';
import type { Launcher, LaunchResult } from '../jobs/launch.js';
import type { Store } from '../store/store.js';
import { workflowKeys } from '../tenants/key-needs.js';
import { BENCHMARK_LABEL, MAX_BENCHMARK_TRIAL, TeamRunError, isBenchmarkId, pinTeamRunConfig, teamRunJobIds } from './config.js';

/** At most this many teams per request: one job each. */
export const MAX_TEAMS = 16;

export interface TeamRunDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getJob' | 'getConfigVersion'>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  /** The commit a ref (a branch, or `HEAD` for the default branch) is at now, or null when there is none. */
  resolveCommit: (installationId: number, repository: string, repositoryId: number, ref: string) => Promise<string | null>;
  commitAvailable: (installationId: number, repository: string, repositoryId: number, sha: string) => Promise<boolean>;
  issueOpenWithMarker: (installationId: number, repository: string, repositoryId: number, issue: number) => Promise<boolean>;
  launch: Launcher;
}

/** One team's job: launched, already there (`duplicate`), or refused, as the launcher says. */
export interface TeamRunResult extends LaunchResult {
  team: string;
}

/** The answer: refused as a whole (nothing started), or one result per team, in the order asked. */
export type TeamRunsResult =
  | { status: number; disposition: string; team?: string }
  | { status: 200; disposition: 'dispatched'; baseSha: string; runs: TeamRunResult[] };

/**
 * Team runs (docs/benchmark-dispatch.md): one job per team on one issue, each a normal run of the
 * workflow's review loop with its code written by that team, stamped with the run's tags
 * (benchmarkId, taskId, team, trial) that Job Finished reports. Every team starts from the same
 * commit: `baseSha` when given, else where the repository's base branch is now.
 *
 * Idempotent: a team whose job exists answers `duplicate` with its job, whatever else the request
 * says, so a request that was throttled for some teams is sent again as it was.
 */
export function createTeamRunDispatch(deps: TeamRunDeps) {
  const deny = (status: number, disposition: string, team?: string): TeamRunsResult => ({ status, disposition, ...(team ? { team } : {}) });
  return async (raw: unknown): Promise<TeamRunsResult> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny(400, 'invalid_team_run');
    const { repository, issue, workflow, actor, teams, tags, baseSha, configVersion } = raw as Record<string, unknown>;
    const t = tags && typeof tags === 'object' && !Array.isArray(tags) ? (tags as Record<string, unknown>) : undefined;
    const trial = t?.trial;
    if (typeof repository !== 'string' || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repository) ||
      typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1 ||
      typeof workflow !== 'string' || workflow.length < 1 || workflow.length > 160 ||
      typeof actor !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(actor) ||
      !t || !isBenchmarkId(t.benchmarkId) || !isBenchmarkId(t.taskId) ||
      (trial !== undefined && (typeof trial !== 'number' || !Number.isInteger(trial) || trial < 1 || trial > MAX_BENCHMARK_TRIAL)) ||
      Object.keys(t).some((key) => !['benchmarkId', 'taskId', 'trial'].includes(key)) ||
      !Array.isArray(teams) || teams.length < 1 || teams.length > MAX_TEAMS || !teams.every(isBenchmarkId) || new Set(teams).size !== teams.length ||
      (configVersion !== undefined && (typeof configVersion !== 'number' || !Number.isSafeInteger(configVersion) || configVersion < 1))) {
      return deny(400, 'invalid_team_run');
    }
    if (baseSha !== undefined && (typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(baseSha))) return deny(400, 'invalid_base_sha');
    const benchmarkId = t.benchmarkId as string;
    const taskId = t.taskId as string;
    const tenant = await deps.store.getTenant(deps.installationId, { consistent: true });
    if (tenant?.status !== 'active') return deny(404, 'benchmark_unavailable');

    const version = configVersion ?? tenant.activeConfigVersion;
    if (!version || !(await deps.store.getConfigVersion(deps.installationId, version, { consistent: true }))) return deny(404, 'no_config');
    const yaml = await deps.readConfig(deps.installationId, version);
    if (!yaml) return deny(404, 'no_config');
    const config = configSchema.parse(parse(yaml));
    const name = Object.keys(config.repositories).find((entry) => entry.toLowerCase() === repository.toLowerCase());
    const repo = name ? config.repositories[name] : undefined;
    const picked = repo?.workflows.find((entry) => workflowId(entry) === workflow);
    if (!name || repo?.id !== deps.repositoryId || picked?.trigger.label !== BENCHMARK_LABEL) return deny(404, 'benchmark_workflow_not_found');
    if (!isAllowedActor(allowedActorsFor(config, picked), actor)) return deny(403, 'actor_not_allowed');

    // Every team is checked before any starts: a misspelt team launches nothing.
    const planned: { team: string; ids: ReturnType<typeof teamRunJobIds>; configYaml: string; keys: string[] }[] = [];
    for (const team of teams as string[]) {
      const ids = teamRunJobIds(deps.installationId, { benchmarkId, taskId, team, ...(trial !== undefined ? { trial: trial as number } : {}) });
      let pinned;
      try {
        pinned = pinTeamRunConfig(config, { repository: name, workflowId: workflow, team, executionId: ids.deliveryId });
      } catch (err) {
        if (err instanceof TeamRunError) return deny(400, 'invalid_team', team);
        throw err;
      }
      const pinnedRepo = pinned.repositories[name]!;
      const keys = workflowKeys(pinned, pinnedRepo as unknown as Record<string, unknown>, pinnedRepo.workflows[0] as unknown as Record<string, unknown>);
      planned.push({ team, ids, configYaml: stringify(pinned), keys });
    }

    if (!(await deps.issueOpenWithMarker(deps.installationId, name, repo.id, issue))) return deny(409, 'issue_needs_benchmark_label');
    let base = baseSha as string | undefined;
    if (base === undefined) {
      base = (await deps.resolveCommit(deps.installationId, name, repo.id, repo.baseBranch ?? 'HEAD').catch(() => null)) ?? undefined;
      if (!base) return deny(409, 'base_unavailable');
    } else if (!(await deps.commitAvailable(deps.installationId, name, repo.id, base).catch(() => false))) {
      return deny(409, 'base_unavailable');
    }

    const runs: TeamRunResult[] = [];
    for (const plan of planned) {
      const existing = await deps.store.getJob(plan.ids.jobId);
      if (existing) {
        runs.push({ team: plan.team, status: 200, disposition: 'duplicate', jobId: plan.ids.jobId });
        continue;
      }
      const payload = { action: 'labeled', repository: { id: repo.id, full_name: name }, issue: { number: issue },
        label: { name: BENCHMARK_LABEL }, sender: { login: actor } };
      const identity = { runId: benchmarkId, caseId: taskId, arm: plan.team, team: plan.team, ...(trial !== undefined ? { trial: trial as number } : {}) };
      const result = await deps.launch({
        ...plan.ids, installationId: deps.installationId, body: JSON.stringify(payload), payload,
        benchmark: { baseSha: base, identity, configVersion: version, configYaml: plan.configYaml, agent: plan.team, workflow, agentKeys: plan.keys },
      });
      if (result.disposition === 'duplicate') {
        runs.push({ team: plan.team, status: 200, disposition: 'duplicate', jobId: plan.ids.jobId });
        continue;
      }
      const status = result.disposition === 'throttled' ? 429 : result.status === 200 && !result.jobId ? 409 : result.status;
      runs.push({ ...result, status, team: plan.team });
    }
    return { status: 200, disposition: 'dispatched', baseSha: base, runs };
  };
}
