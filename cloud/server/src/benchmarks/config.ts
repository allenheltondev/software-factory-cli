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
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_TRIAL = 20;

export function benchmarkIdentityOf(raw: unknown): BenchmarkIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { runId, caseId, arm, trial } = raw as Record<string, unknown>;
  if (typeof runId !== 'string' || !ID.test(runId) || typeof caseId !== 'string' || !ID.test(caseId) ||
      typeof arm !== 'string' || !ID.test(arm)) return undefined;
  if (trial === undefined) return { runId, caseId, arm };
  if (typeof trial !== 'number' || !Number.isInteger(trial) || trial < 1 || trial > MAX_TRIAL) return undefined;
  return { runId, caseId, arm, trial };
}

export function benchmarkJobIds(installationId: number, benchmark: BenchmarkIdentity) {
  // A request without `trial` hashes exactly what it did before trials existed, so its ids do not change.
  const identity = [installationId, benchmark.runId, benchmark.caseId, benchmark.arm, ...(benchmark.trial === undefined ? [] : [benchmark.trial])];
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
