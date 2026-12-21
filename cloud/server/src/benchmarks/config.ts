import { workflowId, type UpdraftConfig, type WorkflowConfig } from '../../../../src/config/schema.js';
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
 * for a team run, its team. For a job of the older per-agent dispatch, `arm` is its arm.
 */
export function benchmarkTagsOf(identity: BenchmarkIdentity) {
  return {
    benchmarkId: identity.runId,
    taskId: identity.caseId,
    ...(identity.team !== undefined ? { team: identity.team } : { arm: identity.arm }),
    ...(identity.trial !== undefined ? { trial: identity.trial } : {}),
  };
}

export function benchmarkJobIds(installationId: number, benchmark: BenchmarkIdentity) {
  // A request without `trial` hashes exactly what it did before trials existed, so its ids do not change.
  const identity = [installationId, benchmark.runId, benchmark.caseId, benchmark.arm, ...(benchmark.trial === undefined ? [] : [benchmark.trial])];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest();
  return { jobId: `job_${hash.subarray(0, 12).toString('base64url')}`, deliveryId: `bench-${hash.toString('hex').slice(0, 40)}` };
}

/**
 * A team run's job ids: one job per benchmarkId, taskId, team and trial. Hashed apart from the
 * per-agent dispatch's ids (benchmarkJobIds), so the two never name the same job.
 */
export function teamRunJobIds(installationId: number, run: { benchmarkId: string; taskId: string; team: string; trial?: number }) {
  const identity = ['team', installationId, run.benchmarkId, run.taskId, run.team, ...(run.trial === undefined ? [] : [run.trial])];
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest();
  return { jobId: `job_${hash.subarray(0, 12).toString('base64url')}`, deliveryId: `bench-${hash.toString('hex').slice(0, 40)}` };
}

/** The pools a workflow can take its builder from: its default and rule pools, and its tier pools. */
export function builderPools(workflow: WorkflowConfig): string[] {
  const normal = typeof workflow.pool === 'string' ? [workflow.pool] :
    [workflow.pool.default, ...workflow.pool.rules.map((rule) => rule.use)];
  const tiers = workflow.tiers;
  return [...normal, ...(tiers ? Object.values(tiers.pools) : []), ...(tiers?.highRisk ? [tiers.highRisk.pool] : [])];
}

/** The dispatch body's `judge` (#228): one fixed agent that reviews the arm's final head. */
export interface BenchmarkJudge {
  agent: string;
}

/**
 * The dispatch body's `judge`: undefined when absent, null when present and not valid
 * (the dispatch is then refused as `invalid_benchmark`).
 */
export function benchmarkJudgeOf(raw: unknown): BenchmarkJudge | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { agent, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length || typeof agent !== 'string' || !/^[\w.-]{1,64}$/.test(agent)) return null;
  return { agent };
}

/** The published config cannot run the judge a dispatch asked for. */
export class BenchmarkJudgeError extends Error {}

/** The pool of a judged benchmark job's one reviewer. */
export const BENCHMARK_JUDGE_POOL = 'benchmark-judge';

/**
 * Build a private execution copy from a validated, immutable tenant config. The caller must
 * authorize the benchmark repository and use separate state and branch identities per arm.
 *
 * With `judge` (#228): that agent reviews the arm's pull request head once, with the issue's
 * acceptance criteria. Nothing acts on its verdict: no revision (`revise` stays off, and
 * `suggestions: ignore` queues none for a ready head), no CI step and no merge.
 */
export function pinBenchmarkConfig(
  published: UpdraftConfig,
  request: { repository: string; workflowId: string; agent: string; executionId?: string; judge?: string },
): UpdraftConfig {
  const config = structuredClone(published);
  const repository = Object.hasOwn(config.repositories, request.repository) ? config.repositories[request.repository] : undefined;
  const workflow = repository?.workflows.find((candidate) => workflowId(candidate) === request.workflowId);
  if (!repository || !workflow) throw new Error('Benchmark workflow is not published for this repository');
  const agent = Object.hasOwn(config.agents, request.agent) ? config.agents[request.agent] : undefined;
  if (!agent?.enabled || !agent.model || !builderPools(workflow).some((pool) => config.pools[pool]?.agents.includes(request.agent))) {
    throw new Error('Benchmark agent must be an enabled builder with an explicit model');
  }
  const judge = request.judge !== undefined && Object.hasOwn(config.agents, request.judge) ? config.agents[request.judge] : undefined;
  if (request.judge !== undefined) {
    if (request.judge === request.agent) throw new BenchmarkJudgeError('Benchmark judge must not be the arm\'s own agent');
    if (!judge?.enabled || !judge.model) throw new BenchmarkJudgeError('Benchmark judge must be an enabled agent with an explicit model');
    const action = Object.hasOwn(config.actions, workflow.action) ? config.actions[workflow.action] : undefined;
    if (!action?.reviewPrompt) throw new BenchmarkJudgeError('Benchmark judge needs a reviewPrompt on the workflow\'s action');
  }

  delete workflow.tiers;
  delete workflow.reviewPool;
  if (request.executionId) workflow.id = request.executionId;
  workflow.pool = 'benchmark';
  delete repository.autoMerge;
  delete repository.autoMergeRequiredChecks;
  delete repository.autoMergeWaitMinutes;
  delete repository.dependencies;
  delete repository.maxRevisions;
  if (judge) delete repository.ciFix;
  repository.review = judge ? { pool: BENCHMARK_JUDGE_POOL, allowSameAgent: false, acceptance: 'enforce', suggestions: 'ignore' } : false;
  repository.revise = false;
  repository.commentOnFailure = false;
  repository.publish = 'draft-pr';
  repository.workflows = [workflow];
  return {
    ...config,
    maxConcurrent: 1,
    agents: { [request.agent]: agent, ...(judge ? { [request.judge!]: judge } : {}) },
    pools: {
      benchmark: { agents: [request.agent], strategy: 'round-robin' },
      ...(judge ? { [BENCHMARK_JUDGE_POOL]: { agents: [request.judge!], strategy: 'round-robin' as const } } : {}),
    },
    repositories: { [request.repository]: repository },
  };
}

/** The published config cannot run a team run with this team. */
export class TeamRunError extends Error {}

/**
 * A team run's private execution copy of a validated, immutable tenant config: the workflow's
 * code is written by `team` (a pool of the published config), and the rest of the repository's
 * review loop runs as published: its review, revisions and acceptance criteria. Only what would
 * reach past the job is turned off: auto-merge (a team run is never merged), CI follow-ups (they
 * would run as later jobs, outside the run's private state) and dependency waits. The caller uses
 * separate state and branch identities per team, as for a benchmark arm.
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
  delete repository.autoMerge;
  delete repository.autoMergeRequiredChecks;
  delete repository.autoMergeWaitMinutes;
  delete repository.ciFix;
  delete repository.dependencies;
  repository.workflows = [workflow];
  return { ...config, maxConcurrent: 1, repositories: { [request.repository]: repository } };
}
