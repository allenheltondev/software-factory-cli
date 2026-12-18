import { parse, stringify } from 'yaml';
import { allowedActorsFor, configSchema, workflowId } from '../../../../src/config/schema.js';
import { isAllowedActor } from '../../../../src/poller/review-trigger.js';
import type { Launcher, LaunchResult } from '../jobs/launch.js';
import type { Store } from '../store/store.js';
import { AGENT_KEY_ENV, type CloudAgent } from '../tenants/agents.js';
import { BENCHMARK_LABEL, BenchmarkJudgeError, benchmarkIdentityOf, benchmarkJobIds, benchmarkJudgeOf, pinBenchmarkConfig } from './config.js';
import { JOB_OF_VALIDATION, VALIDATION_ID } from './validation.js';
import { hiddenTestsSpecOf } from './hidden-tests.js';

export interface BenchmarkDispatchDeps {
  installationId: number;
  repositoryId: number;
  store: Pick<Store, 'getTenant' | 'getJob' | 'getConfigVersion' | 'pinBenchmarkCase' | 'getJobSummary'>;
  commitAvailable: (installation: number, repository: string, id: number, sha: string) => Promise<boolean>;
  readConfig: (installationId: number, version: number) => Promise<string | null>;
  issueOpenWithMarker: (installationId: number, repository: string, repositoryId: number, issue: number) => Promise<boolean>;
  /**
   * Whether GitHub says the repository (by id) is private. Asked only for a dispatch with hidden tests,
   * which are hidden by the sandbox boundary and so need a repository no agent can read anonymously
   * (#224). Absent, false or a failure: the dispatch is refused.
   */
  repositoryIsPrivate?: (installationId: number, repository: string, repositoryId: number) => Promise<boolean>;
  launch: Launcher;
}

export function createBenchmarkDispatch(deps: BenchmarkDispatchDeps) {
  const deny = (status: number, disposition: string): LaunchResult => ({ status, disposition });
  return async (raw: unknown): Promise<LaunchResult> => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny(400, 'invalid_benchmark');
    const { baseSha, validationId, repository, issue, workflow, agent, actor, configVersion, benchmark: identity, hiddenTests: hidden, judge: judged } = raw as Record<string, unknown>;
    const benchmark = benchmarkIdentityOf(identity);
    const hiddenTests = hiddenTestsSpecOf(hidden);
    const judge = benchmarkJudgeOf(judged);
    if (!benchmark || hiddenTests === null || judge === null || typeof repository !== 'string' || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repository) ||
      typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1 ||
      typeof workflow !== 'string' || workflow.length < 1 || workflow.length > 160 ||
      typeof agent !== 'string' || !/^[\w.-]{1,64}$/.test(agent) ||
      typeof actor !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(actor) ||
      (configVersion !== undefined && (typeof configVersion !== 'number' || !Number.isSafeInteger(configVersion) || configVersion < 1))) {
      return deny(400, 'invalid_benchmark');
    }
    if (baseSha !== undefined && (typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(baseSha))) return deny(400, 'invalid_base_sha');
    if (validationId !== undefined && (!baseSha || !hiddenTests || typeof validationId !== 'string' || !VALIDATION_ID.test(validationId))) {
      return deny(400, 'invalid_validation');
    }
    const ids = benchmarkJobIds(deps.installationId, benchmark);
    const tenant = await deps.store.getTenant(deps.installationId, { consistent: true });
    if (tenant?.status !== 'active') return deny(404, 'benchmark_unavailable');
    const existingResult = async (): Promise<LaunchResult | undefined> => {
      const existing = await deps.store.getJob(ids.jobId);
      if (!existing) return undefined;
      if (existing.installationId !== deps.installationId || existing.repositoryId !== deps.repositoryId ||
        existing.repository.toLowerCase() !== repository.toLowerCase() || existing.issue !== issue ||
        existing.sender?.toLowerCase() !== actor.toLowerCase() || existing.benchmark?.runId !== benchmark.runId ||
        existing.benchmark.caseId !== benchmark.caseId || existing.benchmark.arm !== benchmark.arm ||
        existing.benchmark.trial !== benchmark.trial ||
        existing.benchmarkBaseSha !== baseSha || existing.benchmarkValidationId !== validationId ||
        existing.benchmarkAgent !== agent || existing.benchmarkWorkflow !== workflow ||
        JSON.stringify(existing.benchmarkHiddenTests ?? null) !== JSON.stringify(hiddenTests ?? null) ||
        existing.benchmarkJudge !== judge?.agent ||
        (configVersion !== undefined && existing.configVersion !== configVersion)) return deny(409, 'benchmark_identity_conflict');
      return { status: 200, disposition: 'duplicate', jobId: ids.jobId };
    };
    const existing = await existingResult();
    if (existing) return existing;
    // Legacy jobs can still be looked up idempotently, but never launch a floating arm.
    if (!baseSha) return deny(400, 'invalid_base_sha');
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
    let pinned;
    try {
      pinned = pinBenchmarkConfig(config, { repository: name, workflowId: workflow, agent, executionId: ids.deliveryId, ...(judge ? { judge: judge.agent } : {}) });
    } catch (err) {
      return deny(400, err instanceof BenchmarkJudgeError ? 'invalid_benchmark_judge' : 'invalid_benchmark_agent');
    }
    const keyOf = (profile: string) => {
      const adapter = pinned.agents[profile]?.adapter ?? profile;
      return Object.hasOwn(AGENT_KEY_ENV, adapter) ? AGENT_KEY_ENV[adapter as CloudAgent] : undefined;
    };
    const agentKey = keyOf(agent);
    if (!agentKey) return deny(400, 'invalid_benchmark_agent');
    const judgeKey = judge ? keyOf(judge.agent) : undefined;
    if (judge) {
      if (!judgeKey) return deny(400, 'invalid_benchmark_judge');
      // The job is handed both keys, as any job with a reviewer is (cloud/README.md, "Handed to a
      // job"). What keeps each from the other's step is the sandbox the published config runs every
      // agent in, which passes it only the variables its profile names. Fail closed: a profile
      // with no sandbox, or one that names the other's key, launches nothing.
      const passes = (profile: string) => {
        const entry = pinned.agents[profile];
        return entry?.container ? [...entry.container.env, ...Object.keys(entry.env ?? {})] : undefined;
      };
      const [armPasses, judgePasses] = [passes(agent), passes(judge.agent)];
      if (!armPasses || !judgePasses || (judgeKey !== agentKey && (armPasses.includes(judgeKey) || judgePasses.includes(agentKey)))) {
        return deny(400, 'invalid_benchmark_judge');
      }
    }
    if (!(await deps.issueOpenWithMarker(deps.installationId, name, repo.id, issue))) return deny(409, 'issue_needs_benchmark_label');
    if (hiddenTests) {
      // Fail closed: public, internal, unknown visibility or a failed lookup all refuse; nothing launches.
      const isPrivate = await deps.repositoryIsPrivate?.(deps.installationId, name, repo.id).catch(() => false);
      if (isPrivate !== true) return deny(409, 'hidden_tests_need_private_repo');
    }
    if (!(await deps.commitAvailable(deps.installationId, name, repo.id, baseSha).catch(() => false))) {
      return deny(409, 'base_unavailable');
    }
    if (validationId) {
      const job = await deps.store.getJob(JOB_OF_VALIDATION(validationId));
      if (!job || job.installationId !== deps.installationId || job.repositoryId !== repo.id ||
          job.repository.toLowerCase() !== name.toLowerCase() || job.issue !== issue || job.benchmarkValidation?.base !== baseSha ||
          JSON.stringify(job.benchmarkHiddenTests) !== JSON.stringify(hiddenTests) ||
          (await deps.store.getJobSummary(deps.installationId, job.jobId))?.detail?.validation?.status !== 'valid') {
        return deny(409, 'validation_mismatch');
      }
    }
    const pin = JSON.stringify([repo.id, issue, baseSha]);
    if (!(await deps.store.pinBenchmarkCase(deps.installationId, benchmark.runId, benchmark.caseId, pin))) {
      return deny(409, 'benchmark_base_conflict');
    }
    const payload = { action: 'labeled', repository: { id: repo.id, full_name: name }, issue: { number: issue },
      label: { name: BENCHMARK_LABEL }, sender: { login: actor } };
    const result = await deps.launch({
      ...ids, installationId: deps.installationId, body: JSON.stringify(payload), payload,
      benchmark: { baseSha, ...(validationId ? { validationId } : {}), identity: benchmark, configVersion: version, configYaml: stringify(pinned), agentKey, agent, workflow, ...(hiddenTests ? { hiddenTests } : {}),
        ...(judge && judgeKey ? { judge: { agent: judge.agent, agentKey: judgeKey } } : {}) },
    });
    if (result.disposition === 'duplicate') return (await existingResult()) ?? deny(409, 'benchmark_dispatch_in_progress');
    if (result.disposition === 'throttled') return { ...result, status: 429 };
    if (result.status === 200 && !result.jobId) return { ...result, status: 409 };
    return result;
  };
}
