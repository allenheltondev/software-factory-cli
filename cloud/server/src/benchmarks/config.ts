import { workflowId, type UpdraftConfig } from '../../../../src/config/schema.js';
import { createHash } from 'node:crypto';

export const BENCHMARK_LABEL = 'updraft:benchmark';

export function isBenchmarkLabel(label: unknown): boolean {
  return typeof label === 'string' && label.toLowerCase() === BENCHMARK_LABEL;
}

export interface BenchmarkIdentity {
  runId: string;
  caseId: string;
  arm: string;
  /** A repeat of the same case and arm (#227), 1 to 20. Part of the job identity only when present. */
  trial?: number;
  /**
   * A team run's team (POST /api/benchmark/runs): the pool its agents came from. Then `runId` is
   * the run's benchmarkId, `caseId` its taskId and `arm` the team.
   */
  team?: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_TRIAL = 20;

export function benchmarkIdentityOf(raw: unknown): BenchmarkIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { runId, caseId, arm, trial, team } = raw as Record<string, unknown>;
  if (typeof runId !== 'string' || !ID.test(runId) || typeof caseId !== 'string' || !ID.test(caseId) ||
      typeof arm !== 'string' || !ID.test(arm)) return undefined;
  if (team !== undefined && (typeof team !== 'string' || !ID.test(team))) return undefined;
  if (trial !== undefined && (typeof trial !== 'number' || !Number.isInteger(trial) || trial < 1 || trial > MAX_TRIAL)) return undefined;
  return { runId, caseId, arm, ...(trial !== undefined ? { trial } : {}), ...(team !== undefined ? { team } : {}) };
}

/** Whether a string is a benchmark id (a benchmarkId, taskId or team): what job identities are built from. */
export const isBenchmarkId = (raw: unknown): raw is string => typeof raw === 'string' && ID.test(raw);
export const MAX_BENCHMARK_TRIAL = MAX_TRIAL;

/**
 * The tags of a benchmark job as Job Finished reports them: the run's benchmarkId, taskId and,
 * for a team run, its team. A job of the per-agent dispatch (removed) has its `arm` instead.
 */
export function benchmarkTagsOf(identity: BenchmarkIdentity) {
  return {
    benchmarkId: identity.runId,
    taskId: identity.caseId,
    ...(identity.team !== undefined ? { team: identity.team } : { arm: identity.arm }),
    ...(identity.trial !== undefined ? { trial: identity.trial } : {}),
  };
}

/**
 * A team run's job ids: one job per benchmarkId, taskId, team and trial. Hashed with a `team`
 * prefix, apart from the per-agent dispatch's ids of old, so the two never named the same job.
 */
export function teamRunJobIds(installationId: number, run: { benchmarkId: string; taskId: string; team: string; trial?: number }) {
  const identity = ['team', installationId, run.benchmarkId, run.taskId, run.team, ...(run.trial === undefined ? [] : [run.trial])];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest();
  return { jobId: `job_${hash.subarray(0, 12).toString('base64url')}`, deliveryId: `bench-${hash.toString('hex').slice(0, 40)}` };
}

/** The published config cannot run a team run with this team. */
export class TeamRunError extends Error {}

/**
 * A team run's private execution copy of a validated, immutable tenant config: the workflow's
 * code is written by `team` (a pool of the published config), and the rest of the repository's
 * review loop runs as published: its review, revisions and acceptance criteria. Only what would
 * reach past the job is turned off: auto-merge (a team run is never merged), CI follow-ups (they
 * would run as later jobs, outside the run's private state) and dependency waits. Its trigger
 * becomes the benchmark label. The caller uses separate state and branch identities per team.
 */
export function pinTeamRunConfig(
  published: UpdraftConfig,
  request: { repository: string; workflowId: string; team: string; executionId?: string },
): UpdraftConfig {
  const config = structuredClone(published);
  const repository = Object.hasOwn(config.repositories, request.repository) ? config.repositories[request.repository] : undefined;
  const workflow = repository?.workflows.find((candidate) => workflowId(candidate) === request.workflowId);
  if (!repository || !workflow) throw new Error('Team run workflow is not published for this repository');
  const pool = Object.hasOwn(config.pools, request.team) ? config.pools[request.team] : undefined;
  if (!pool?.agents.some((name) => Object.hasOwn(config.agents, name) && config.agents[name]!.enabled !== false)) {
    throw new TeamRunError('A team must be a pool of the published config with an enabled agent');
  }
  // The reviewer is routed as published: the workflow's reviewPool, else the repository's
  // review.pool, else the pool the code was written by, which is now the team.
  delete workflow.tiers;
  if (request.executionId) workflow.id = request.executionId;
  workflow.pool = request.team;
  // The job is matched to the benchmark label's application on the issue, which starts no ordinary
  // job, so any of the repository's workflows can be a team run's.
  workflow.trigger = { ...workflow.trigger, label: BENCHMARK_LABEL };
  delete repository.autoMerge;
  delete repository.autoMergeRequiredChecks;
  delete repository.autoMergeWaitMinutes;
  delete repository.ciFix;
  delete repository.dependencies;
  repository.workflows = [workflow];
  return { ...config, maxConcurrent: 1, repositories: { [request.repository]: repository } };
}
