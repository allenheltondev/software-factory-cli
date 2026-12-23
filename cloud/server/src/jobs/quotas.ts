import type { CapacityCount, DispatchRules, Job, QuotaLimit, Quotas, TenantLimits } from '../store/store.js';
import { QUEUE_MAX_PER_TENANT } from './queue.js';

/**
 * Quotas and abuse controls (#68). Per tenant: concurrent jobs, jobs per day and microVM minutes
 * per month; for the platform: a ceiling on concurrent jobs, and the kill switch (kill-switch.ts).
 *
 * The stack sets the defaults (template parameters); an admin overrides them per tenant
 * (`limits` on the tenant record, scripts/tenant-admin.ts). The launcher checks them all in one
 * transaction (Store.reserveJob):
 *
 *   concurrent jobs     a slot per running job, the tenant's and the platform's,
 *                       taken at launch for the job's lifetime, before its microVM exists, and
 *                       freed once Lambda shows that microVM terminated (reconciliation), or when
 *                       the launch fails.
 *   jobs per day        counted at launch (UTC days), whatever becomes of the job
 *   microVM minutes     checked at launch, and again by the broker's start in the transaction that
 *                       charges the job its maximum duration, so launches that pass together are
 *                       not all charged on one remainder. A job starts while the month is under its
 *                       quota, so the last one can end over it. What it did not use is refunded
 *                       once Lambda shows its microVM terminated (the broker's terminate, or
 *                       reconciliation every five minutes: reconcile.ts).
 *
 * Within its concurrent jobs, a tenant may set limits of its own in its configuration
 * (`maxConcurrent`, and one per agent: DispatchRules.concurrency), read from the version active at
 * launch, for team runs too. They lower the quota, never raise it: the quota is what an admin
 * granted. A job counts against the limit of every agent it can run, as coder or reviewer, since
 * which one runs is decided inside the job.
 *
 * A delivery that finds the concurrency taken is not refused: it waits in the admission queue
 * (queue.ts) and starts once a slot frees, with nothing counted while it waits. A delivery over a
 * budget (the day's jobs, the month's minutes), or one the queue has no room for, starts nothing:
 * it is recorded as throttled, and the issue gets one comment a day saying why. Re-applying the
 * label is how to try again then. (Without a queue configured, concurrency throttles the same way.)
 */

/** An over-quota comment to post on the issue whose label started nothing, or the pull request whose event did. */
export interface ThrottleNotice {
  installationId: number;
  repository: string;
  repositoryId: number;
  /** The issue's number, or the pull request's (`pullRequest`). */
  issue: number;
  /** The event was its pull request's (a review, a push): the comment says how to try again there. */
  pullRequest?: boolean;
  /** The quota, or the admission queue's own bound (`queue_full`). */
  limit: QuotaLimit | 'queue_full';
  quotas: Quotas;
}

/** The installation token's permissions for an over-quota comment: a pull request's conversation needs pull_requests too. */
export const throttleCommentPermissions = (pullRequest?: boolean): Record<string, 'write'> => (pullRequest ? { issues: 'write', pull_requests: 'write' } : { issues: 'write' });

export const DEFAULT_QUOTAS: Quotas = {
  concurrentJobs: 1,
  jobsPerDay: 20,
  microvmMinutesPerMonth: 1200,
  platformConcurrentJobs: 20,
};

/** The largest value an admin may set; a typo should not lift a tenant's limits for good. */
export const LIMIT_CEILING: Required<TenantLimits> = { concurrentJobs: 20, jobsPerDay: 1000, microvmMinutesPerMonth: 100_000 };

const positive = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(n) && n > 0 ? n : fallback;
};

/** The stack's defaults, from the webhook function's environment. */
export function quotasFromEnv(env: Record<string, string | undefined>): Quotas {
  return {
    concurrentJobs: positive(env.QUOTA_CONCURRENT_JOBS, DEFAULT_QUOTAS.concurrentJobs),
    jobsPerDay: positive(env.QUOTA_JOBS_PER_DAY, DEFAULT_QUOTAS.jobsPerDay),
    microvmMinutesPerMonth: positive(env.QUOTA_MICROVM_MINUTES_PER_MONTH, DEFAULT_QUOTAS.microvmMinutesPerMonth),
    platformConcurrentJobs: positive(env.PLATFORM_CONCURRENT_JOBS, DEFAULT_QUOTAS.platformConcurrentJobs),
  };
}

/** A tenant's quotas: the defaults, with its overrides. */
export function tenantQuotas(defaults: Quotas, limits: TenantLimits | undefined): Quotas {
  return { ...defaults, ...Object.fromEntries(Object.entries(limits ?? {}).filter(([, v]) => typeof v === 'number')) };
}

/** The quotas a launch is held to: the tenant's, with its own `maxConcurrent` where that is lower. */
export function launchQuotas(defaults: Quotas, limits: TenantLimits | undefined, concurrency: DispatchRules['concurrency']): Quotas {
  const quotas = tenantQuotas(defaults, limits);
  return concurrency?.jobs === undefined ? quotas : { ...quotas, concurrentJobs: Math.min(quotas.concurrentJobs, concurrency.jobs) };
}

const AGENT_LIMIT = 'agent:';
const WORKER_LIMIT = 'worker:';

/** The named limits (Store.reserveJob) of the agents a job can run that have one of their own. */
export function agentLimits(concurrency: DispatchRules['concurrency'], agents: readonly string[]): Record<string, number> {
  const set = concurrency?.agents ?? {};
  return Object.fromEntries(agents.filter((a) => Object.hasOwn(set, a)).map((a) => [`${AGENT_LIMIT}${a}`, set[a]!]));
}

/**
 * The agents with a limit that a pull request's job can run: those of the workflows on its label,
 * or, when its workflow is not known (no label to go by, or one that may name another workflow
 * since a republish) or the label starts nothing now, every one, so a limit is never passed.
 */
export function pullRequestAgents(rules: DispatchRules | undefined, repository: string, label: string | undefined): string[] {
  const all = Object.keys(rules?.concurrency?.agents ?? {});
  const matching = label === undefined ? [] : (rules?.repositories[repository.toLowerCase()]?.triggers ?? []).filter((t) => t.label === label.toLowerCase());
  return matching.length ? [...new Set(matching.flatMap((t) => t.agents ?? []))] : all;
}

/**
 * A subscription worker runs one job at a time, and a job assigned to it but not started within
 * its maximum duration fails. So under a `maxConcurrent` the tenant set, one job at a time holds
 * a slot for the worker, and the rest wait in the admission queue instead. With none set, what the
 * quota admits is assigned to the worker, as before.
 */
export function workerLimit(concurrency: DispatchRules['concurrency'], workerId: string | undefined): Record<string, number> {
  return concurrency?.jobs !== undefined && workerId !== undefined ? { [`${WORKER_LIMIT}${workerId}`]: 1 } : {};
}

/**
 * The limit an entry in the queue counts against now, from the names recorded when it was queued
 * and the configuration active now. Only a hint: the launch works them out again.
 */
export function limitsOfHolds(concurrency: DispatchRules['concurrency'], holds: readonly string[]): Record<string, number> {
  const worker = holds.find((h) => h.startsWith(WORKER_LIMIT));
  return { ...agentLimits(concurrency, holds.filter((h) => h.startsWith(AGENT_LIMIT)).map((h) => h.slice(AGENT_LIMIT.length))), ...workerLimit(concurrency, worker?.slice(WORKER_LIMIT.length)) };
}

/** One full limit of a team run's refusal, as its caller is told it (docs/team-runs.md). */
export interface SaturatedLimit {
  /** `agent`: that agent's own maxConcurrent. `subscription`: the one worker a subscription's jobs share. */
  kind: 'agent' | 'subscription';
  /** The agent, or the subscription's worker. */
  name: string;
  /** Who in the refused job needs it: the team that writes the code, or only the workflow's reviewer. */
  neededBy: 'team' | 'reviewer';
  running: number;
  max: number;
  /** The jobs holding it. */
  jobIds: string[];
}

/** Why the installation's own concurrency refused a team run's job: what runs, and which limits are full. */
export interface CapacityRefusal {
  /** The version the job would run on, and so whose reviewer it has: its run's pinned one, not always the active one. */
  configVersion: number;
  running: number;
  max: number;
  saturated: SaturatedLimit[];
}

/** A refusal's count in the caller's terms. `neededBy` says who needs an agent (its name) or the subscription (undefined). */
export function capacityRefusal(count: CapacityCount, configVersion: number, neededBy: (agent: string | undefined) => 'team' | 'reviewer'): CapacityRefusal {
  return {
    configVersion,
    running: count.running,
    max: count.max,
    saturated: count.full.map(({ name, running, max, jobIds }) => {
      const worker = name.startsWith(WORKER_LIMIT);
      const own = name.slice((worker ? WORKER_LIMIT : AGENT_LIMIT).length);
      return { kind: worker ? 'subscription' as const : 'agent' as const, name: own, neededBy: neededBy(worker ? undefined : own), running, max, jobIds };
    }),
  };
}

/** The same in words. `subscription`: whose the worker is, and the key that would run its jobs without it. */
export function capacityMessage(refusal: CapacityRefusal, subscription: { name: string; apiKey: string }): string {
  const total = `${refusal.running} of ${refusal.max} concurrent jobs are running`;
  if (refusal.saturated.length === 0) return `${total} for this installation: send the request again once one finishes`;
  const full = refusal.saturated.map((l) => {
    const who = l.neededBy === 'reviewer' ? "this team's reviewer" : 'this team';
    return l.kind === 'agent'
      ? `agent ${l.name}, which ${who} runs, is at its limit (${l.running} of ${l.max} running)`
      : `${who} runs on the ${subscription.name} subscription, whose one worker runs one job at a time (${l.running} of ${l.max} running); jobs that need ${subscription.name} run side by side only on an API key (${subscription.apiKey})`;
  });
  return `${full.join('; ')}. This run is on config version ${refusal.configVersion}. ${total} for this installation. Send the request again once one of the jobs named finishes`;
}

/** Checks an admin's overrides: whole numbers from 1 to the ceiling. Returns the problems. */
export function limitProblems(limits: TenantLimits): string[] {
  const problems: string[] = [];
  for (const [name, value] of Object.entries(limits) as [keyof TenantLimits, unknown][]) {
    if (!(name in LIMIT_CEILING)) problems.push(`${name} is not a limit`);
    else if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > LIMIT_CEILING[name]) {
      problems.push(`${name} must be a whole number from 1 to ${LIMIT_CEILING[name]}`);
    }
  }
  return problems;
}

/** Lambda's word that a microVM's resources are free: TERMINATED, or no such microVM (null). */
export const isTerminated = (state: string | null) => state === null || state === 'TERMINATED';

/** The microVM time a started job was charged and did not use, refunded when it is released. */
export function unusedTime(job: Job, now: number): { month: string; seconds: number } | undefined {
  if (job.startedAt === undefined || !job.reservedSeconds) return undefined;
  const used = Math.min(job.reservedSeconds, Math.max(0, Math.ceil((now - job.startedAt) / 1000)));
  return { month: job.createdAt.slice(0, 7), seconds: job.reservedSeconds - used };
}

/** The UTC day and month a time counts against: `2026-11-20`, `2026-11`. */
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

/** The comment on an issue whose label started nothing because of a quota, or on a pull request whose event did not. */
/** `link`: the installation's console page, when the deployment has one. */
export function throttledComment(limit: QuotaLimit | 'queue_full', quotas: Quotas, pullRequest = false, link?: string): string {
  const why: Record<QuotaLimit | 'queue_full', string> = {
    queue_full: `this account already has the most Updraft work queued that it may (${QUEUE_MAX_PER_TENANT} waiting)`,
    concurrent_jobs:
      quotas.concurrentJobs === 1
        ? 'another Updraft job is already running for this account, and it runs one at a time'
        : `${quotas.concurrentJobs} Updraft jobs are already running for this account, the most it runs at once`,
    jobs_per_day: `this account has started its ${quotas.jobsPerDay} Updraft jobs for today (UTC)`,
    microvm_minutes: `this account has used its ${quotas.microvmMinutesPerMonth} minutes of Updraft job time for this month (UTC)`,
    platform_concurrency: 'Updraft Cloud is running as many jobs as it can right now',
    agent_concurrency: 'an agent or subscription this work uses is already running as many jobs as it may at once',
  };
  const when: Record<QuotaLimit | 'queue_full', string> = {
    queue_full: 'once some of the queued work has started',
    concurrent_jobs: 'once the running job finishes',
    jobs_per_day: 'tomorrow',
    microvm_minutes: 'next month',
    platform_concurrency: 'in a few minutes',
    agent_concurrency: 'once one of those jobs finishes',
  };
  // A please-act comment (#173): what happened and what to do, in two sentences, with the console.
  const open = link ? ` [Open Updraft](${link})` : '';
  if (pullRequest) {
    return [
      `Updraft did not act on this pull request's latest review or push: ${why[limit]}. To try again ${when[limit]}, submit the review again or push a commit.${open}`,
      '',
      '<sub>Updraft posts this once a day per pull request.</sub>',
    ].join('\n');
  }
  return [
    `Updraft did not start a job for this label: ${why[limit]}. To try again ${when[limit]}, remove the label and add it again.${open}`,
    '',
    '<sub>Updraft posts this once a day per issue.</sub>',
  ].join('\n');
}

/** The installation's console page for a comment's link, or undefined without an https console origin. */
export function installationPage(consoleOrigin: string | undefined, installationId: number): string | undefined {
  if (!consoleOrigin) return undefined;
  try {
    const u = new URL(consoleOrigin);
    if (u.protocol !== 'https:' || u.username || u.password) return undefined;
    return new URL(`/installations/${installationId}`, u.origin).href;
  } catch {
    return undefined;
  }
}
