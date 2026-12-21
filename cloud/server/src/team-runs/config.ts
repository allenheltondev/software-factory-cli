import { workflowId, type UpdraftConfig } from '../../../../src/config/schema.js';
import { createHash } from 'node:crypto';

/**
 * The label an issue carries to be run by team runs. It starts no ordinary job (flows/webhook.ts):
 * the worker reads its application by an allowed actor as the job's authorization, as it reads a
 * trigger label's (src/poller/webhook.ts).
 */
export const TEAM_RUN_LABEL = 'updraft:team-run';

export function isTeamRunLabel(label: unknown): boolean {
  return typeof label === 'string' && label.toLowerCase() === TEAM_RUN_LABEL;
}

/** A tag's value: a short string or a whole number. */
export type TeamRunTagValue = string | number;
export type TeamRunTags = Record<string, TeamRunTagValue>;

/** What makes a job a team run's: the run it belongs to, the team that writes its code and the caller's tags. */
export interface TeamRunIdentity {
  /** The caller's name for the run: one job per run key and team. */
  runKey: string;
  /** The pool its agents came from. */
  team: string;
  /** The caller's tags, kept as given and reported by Job Finished. Updraft reads none of them. */
  tags: TeamRunTags;
  /**
   * A job started as a benchmark job, before team runs: its stored identity, as it was. Such a job
   * keeps the state, config and event tags it was started with (storedTeamRunOf).
   */
  legacy?: LegacyBenchmarkIdentity;
}

/** The identity benchmark jobs were stored under before team runs. Read, never written. */
export interface LegacyBenchmarkIdentity {
  runId: string;
  caseId: string;
  arm: string;
  trial?: number;
  team?: string;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const RUN_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const TAG_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TAG_TEXT = /^[\x20-\x7e]{1,128}$/;
export const MAX_TEAM_RUN_TAGS = 16;

/** Whether a string can name a team: what job identities are built from. */
export const isTeamRunId = (raw: unknown): raw is string => typeof raw === 'string' && ID.test(raw);
export const isRunKey = (raw: unknown): raw is string => typeof raw === 'string' && RUN_KEY.test(raw);

/**
 * A team run's tags as given, or undefined when they are not tags: up to 16 names, each a short
 * string or a whole number. `team` is Updraft's own (teamRunTagsOf), so it is not a caller's tag.
 */
export function teamRunTagsOf(raw: unknown): TeamRunTags | undefined {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_TEAM_RUN_TAGS) return undefined;
  const tags: TeamRunTags = {};
  for (const [name, value] of entries) {
    if (!TAG_NAME.test(name) || name === 'team') return undefined;
    if (typeof value === 'string' ? !TAG_TEXT.test(value) : typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
    tags[name] = value as TeamRunTagValue;
  }
  return tags;
}

export function teamRunIdentityOf(raw: unknown): TeamRunIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { runKey, team, tags } = raw as Record<string, unknown>;
  const kept = teamRunTagsOf(tags);
  if (!isRunKey(runKey) || !isTeamRunId(team) || !kept) return undefined;
  return { runKey, team, tags: kept };
}

const LEGACY_MAX_TRIAL = 20;

function legacyIdentityOf(raw: unknown): LegacyBenchmarkIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { runId, caseId, arm, trial, team } = raw as Record<string, unknown>;
  if (!isTeamRunId(runId) || !isTeamRunId(caseId) || !isTeamRunId(arm)) return undefined;
  if (team !== undefined && !isTeamRunId(team)) return undefined;
  if (trial !== undefined && (typeof trial !== 'number' || !Number.isInteger(trial) || trial < 1 || trial > LEGACY_MAX_TRIAL)) return undefined;
  return { runId, caseId, arm, ...(trial !== undefined ? { trial } : {}), ...(team !== undefined ? { team } : {}) };
}

/**
 * The team run a stored job or job summary belongs to. A row written before team runs has a
 * `benchmark` identity and no `teamRun`: it is read as the team run it was, so a job queued or
 * retained across the change keeps its private state, its pinned commit and its event tags.
 */
export function storedTeamRunOf(item: { teamRun?: unknown; benchmark?: unknown }): TeamRunIdentity | undefined {
  const current = teamRunIdentityOf(item.teamRun);
  if (current) return current;
  const legacy = legacyIdentityOf(item.benchmark);
  if (!legacy) return undefined;
  return {
    runKey: `${legacy.runId}:${legacy.caseId}:${legacy.trial ?? 1}`,
    team: legacy.team ?? legacy.arm,
    tags: { benchmarkId: legacy.runId, taskId: legacy.caseId, ...(legacy.trial !== undefined ? { trial: legacy.trial } : {}) },
    legacy,
  };
}

/** The commit a stored job is pinned to, under its name now or its name before team runs. */
export function storedPinnedBaseShaOf(item: { pinnedBaseSha?: unknown; benchmarkBaseSha?: unknown }): string | undefined {
  if (typeof item.pinnedBaseSha === 'string') return item.pinnedBaseSha;
  return typeof item.benchmarkBaseSha === 'string' ? item.benchmarkBaseSha : undefined;
}

/**
 * A team run job's tags as Job Finished reports them: the caller's, and the team that wrote the
 * code. A job of the per-agent benchmark dispatch of old had an `arm` and no team.
 */
export function jobTagsOf(identity: TeamRunIdentity): TeamRunTags {
  if (identity.legacy && identity.legacy.team === undefined) return { ...identity.tags, arm: identity.legacy.arm };
  return { ...identity.tags, team: identity.team };
}

/** A team run's job ids: one job per run key and team. */
export function teamRunJobIds(installationId: number, run: { runKey: string; team: string }) {
  const hash = createHash('sha256').update(JSON.stringify(['team-run', installationId, run.runKey, run.team])).digest();
  return { jobId: `job_${hash.subarray(0, 12).toString('base64url')}`, deliveryId: `team-${hash.toString('hex').slice(0, 40)}` };
}

/** The published config cannot run a team run with this team. */
export class TeamRunError extends Error {}

/**
 * A team run's private execution copy of a validated, immutable tenant config: the workflow's
 * code is written by `team` (a pool of the published config), and the rest of the repository's
 * review loop runs as published: its review, revisions and acceptance criteria. Only what would
 * reach past the job is turned off: auto-merge (a team run is never merged), CI follow-ups (they
 * would run as later jobs, outside the run's private state) and dependency waits. Its trigger
 * becomes the team run label. The caller uses separate state and branch identities per team.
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
  // The job is matched to the team run label's application on the issue, which starts no ordinary
  // job, so any of the repository's workflows can be a team run's.
  workflow.trigger = { ...workflow.trigger, label: TEAM_RUN_LABEL };
  delete repository.autoMerge;
  delete repository.autoMergeRequiredChecks;
  delete repository.autoMergeWaitMinutes;
  delete repository.ciFix;
  delete repository.dependencies;
  repository.workflows = [workflow];
  return { ...config, maxConcurrent: 1, repositories: { [request.repository]: repository } };
}
