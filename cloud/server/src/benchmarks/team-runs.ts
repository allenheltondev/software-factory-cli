import { parse, stringify } from 'yaml';
import { allowedActorsFor, configSchema, workflowId } from '../../../../src/config/schema.js';
import { isAllowedActor } from '../../../../src/poller/review-trigger.js';
import type { Launcher, LaunchResult } from '../jobs/launch.js';
import type { Store } from '../store/store.js';
import { workflowKeys } from '../tenants/key-needs.js';
import { BENCHMARK_LABEL, MAX_BENCHMARK_TRIAL, TeamRunError, isBenchmarkId, pinTeamRunConfig, teamRunJobIds } from './config.js';

/** What every team of one task and trial runs on, pinned by its first request (Store.pinTeamRun). */
interface TeamRunPin {
  repositoryId: number;
  issue: number;
  workflow: string;
  baseSha: string;
  configVersion: number;
}

function pinOf(raw: string | null): TeamRunPin | null {
  if (raw === null) return null;
  const p = JSON.parse(raw) as Partial<TeamRunPin>;
  if (typeof p.repositoryId !== 'number' || typeof p.issue !== 'number' || typeof p.workflow !== 'string' ||
    typeof p.baseSha !== 'string' || typeof p.configVersion !== 'number') throw new Error('Team run pin is malformed');
  return p as TeamRunPin;
}

/** At most this many teams per request: one job each. */
export const MAX_TEAMS = 16;

export interface TeamRunDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getJob' | 'getConfigVersion' | 'pinTeamRun' | 'getTeamRunPin'>;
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

  /**
   * A config version's repository and workflow for this request, with each team's private config,
   * or the refusal. Every team is checked before any starts: a misspelt team launches nothing.
   */
  async function planFor(request: { repository: string; workflow: string; actor: string; teams: string[]; benchmarkId: string; taskId: string; trial?: number }, version: number | undefined) {
    if (!version || !(await deps.store.getConfigVersion(deps.installationId, version, { consistent: true }))) return deny(404, 'no_config');
    const yaml = await deps.readConfig(deps.installationId, version);
    if (!yaml) return deny(404, 'no_config');
    const config = configSchema.parse(parse(yaml));
    const name = Object.keys(config.repositories).find((entry) => entry.toLowerCase() === request.repository.toLowerCase());
    const repo = name ? config.repositories[name] : undefined;
    const picked = repo?.workflows.find((entry) => workflowId(entry) === request.workflow);
    if (!name || !repo || repo.id !== deps.repositoryId || !picked) return deny(404, 'benchmark_workflow_not_found');
    if (!isAllowedActor(allowedActorsFor(config, picked), request.actor)) return deny(403, 'actor_not_allowed');
    const planned: { team: string; ids: ReturnType<typeof teamRunJobIds>; configYaml: string; keys: string[] }[] = [];
    for (const team of request.teams) {
      const ids = teamRunJobIds(deps.installationId, { benchmarkId: request.benchmarkId, taskId: request.taskId, team, ...(request.trial !== undefined ? { trial: request.trial } : {}) });
      let pinned;
      try {
        pinned = pinTeamRunConfig(config, { repository: name, workflowId: request.workflow, team, executionId: ids.deliveryId });
      } catch (err) {
        if (err instanceof TeamRunError) return deny(400, 'invalid_team', team);
        throw err;
      }
      const pinnedRepo = pinned.repositories[name]!;
      const keys = workflowKeys(pinned, pinnedRepo as unknown as Record<string, unknown>, pinnedRepo.workflows[0] as unknown as Record<string, unknown>);
      planned.push({ team, ids, configYaml: stringify(pinned), keys });
    }
    return { name, repo, version, planned, triggerLabel: picked.trigger.label };
  }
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

    // What every team of this task and trial runs on is pinned by its first request: a retry after
    // a throttle, or a team added later, starts from the same commit under the same config, even
    // after the branch moved or a new version was published. Explicit inputs that differ are refused.
    const request = { repository, workflow, actor, teams: teams as string[], benchmarkId, taskId, ...(trial !== undefined ? { trial: trial as number } : {}) };
    const load = (version: number | undefined) => planFor(request, version);
    const task = `${taskId}#${trial ?? 0}`;
    const conflicts = (pin: TeamRunPin) => pin.repositoryId !== deps.repositoryId || pin.issue !== issue || pin.workflow !== workflow ||
      (baseSha !== undefined && baseSha !== pin.baseSha) || (configVersion !== undefined && configVersion !== pin.configVersion);
    let pin = pinOf(await deps.store.getTeamRunPin(deps.installationId, benchmarkId, task));
    if (pin && conflicts(pin)) return deny(409, 'team_run_conflict');
    const version = pin?.configVersion ?? configVersion ?? tenant.activeConfigVersion;
    let loaded = await load(version);
    if ('status' in loaded) return loaded;
    if (!(await deps.issueOpenWithMarker(deps.installationId, loaded.name, deps.repositoryId, issue))) return deny(409, 'issue_needs_benchmark_label');
    if (!pin) {
      let base = baseSha as string | undefined;
      if (base === undefined) {
        base = (await deps.resolveCommit(deps.installationId, loaded.name, deps.repositoryId, loaded.repo.baseBranch ?? 'HEAD').catch(() => null)) ?? undefined;
        if (!base) return deny(409, 'base_unavailable');
      } else if (!(await deps.commitAvailable(deps.installationId, loaded.name, deps.repositoryId, base).catch(() => false))) {
        return deny(409, 'base_unavailable');
      }
      const ours: TeamRunPin = { repositoryId: deps.repositoryId, issue, workflow, baseSha: base, configVersion: loaded.version };
      // A concurrent first request may have pinned it a moment ago: then its pin is the one.
      pin = pinOf(await deps.store.pinTeamRun(deps.installationId, benchmarkId, task, JSON.stringify(ours)));
      if (!pin) throw new Error('Team run pin is not readable');
      if (conflicts(pin)) return deny(409, 'team_run_conflict');
      if (pin.configVersion !== loaded.version) {
        loaded = await load(pin.configVersion);
        if ('status' in loaded) return loaded;
      }
    }
    const { name, repo, version: pinnedVersion, planned, triggerLabel } = loaded;
    const base = pin.baseSha;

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
        benchmark: { baseSha: base, identity, configVersion: pinnedVersion, configYaml: plan.configYaml, triggerLabel, agentKeys: plan.keys },
      });
      if (result.disposition === 'duplicate') {
        // The launcher found the delivery claimed: by a concurrent request that may still be
        // throttled and give it back. Only a job on record is a duplicate; else try again shortly.
        runs.push(await deps.store.getJob(plan.ids.jobId)
          ? { team: plan.team, status: 200, disposition: 'duplicate', jobId: plan.ids.jobId }
          : { team: plan.team, status: 409, disposition: 'benchmark_dispatch_in_progress' });
        continue;
      }
      const status = result.disposition === 'throttled' ? 429 : result.status === 200 && !result.jobId ? 409 : result.status;
      runs.push({ ...result, status, team: plan.team });
    }
    return { status: 200, disposition: 'dispatched', baseSha: base, runs };
  };
}
