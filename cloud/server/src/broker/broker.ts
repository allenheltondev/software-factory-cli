import { createHash, timingSafeEqual } from 'node:crypto';
import { NATIVE_SLOT_HOLD_UNTIL } from '../native/route.js';
import { jobLogins, providerKeys } from '../native/provider.js';
import { GitHubError, type GitHubApi } from '../github/client.js';
import { appJwt } from '../github/jwt.js';
import type { LoadSettings } from '../github/settings.js';
import { OFF_SWITCH, type KillSwitch } from '../jobs/kill-switch.js';
import { workflowIsPaused } from '../jobs/stop.js';
import { STALLED_OUTCOME, activityOf } from '../jobs/activity.js';
import { dayOf, isTerminated, unusedTime, type ThrottleNotice } from '../jobs/quotas.js';
import { loopOf, qualityOf, routingOf, stepsOf, telemetryOf, type JobTelemetryDescriptor, type JobTelemetrySnapshot } from '../jobs/lifecycle.js';
import { isFailure, type AgentModels, type Job, type JobFinishDetail, type Store, type TelemetrySettings } from '../store/store.js';
import { AGENT_KEY_NAMES, UNCHECKED_AGENT_KEYS, agentKeyMetaSecretName, agentKeySecretName, agentKeySecretPrefix } from '../tenants/agent-keys.js';
import { SUPPORTED_AGENT_KEY_ENV } from '../tenants/agents.js';
// Not from publish.ts, which pulls in the CLI's validator.
import { configPrefix } from '../tenants/paths.js';
// Not the whole telemetry service: only the secret's name.
import { linkDestinationFor, linkDestinationOf, sentToMatches, telemetrySecretName, TELEMETRY_KEY_NAME } from '../tenants/telemetry-service.js';

/**
 * The job broker (#68, "Isolation between tenants"): what a job's microVM may have, handed out to
 * whoever holds that job's token and to nobody else.
 *
 * A microVM's execution role can do almost nothing but invoke this function. Every job of every
 * tenant runs with that one role, so the role itself must not be able to read any tenant's data:
 * a compromised runner (root in the microVM) could otherwise read every other tenant's config,
 * keys, state and results, and with the platform App's key reach every installation. Instead the
 * runner presents the single-use, unguessable job token from its run-hook payload, and gets:
 *
 *   start / credentials   the job's descriptor (bucket and keys) and AWS credentials for an hour,
 *                         from AssumeRole with a session policy that reaches only this tenant's
 *                         prefix (this job's event, config version and results; the tenant's
 *                         state) and only this tenant's agent key secrets. `start` also holds
 *                         the delivery's claim and the job's quota slots for its lifetime
 *                         (refused if another job holds one by then), and charges the month its
 *                         maximum duration in microVM time
 *   github-token          an installation token for the job's one repository with only the
 *                         permissions a job needs, as the CLI's token file (#77)
 *   progress              what the job is doing now (jobs/activity.ts), shown while it runs; it
 *                         serves nothing, and a job that shows no work for long is stopped
 *   finish                the job is over; nothing more is served for it. Whatever the job's state,
 *                         and safe to repeat: a retried finish redoes what a failed one left undone
 *   terminate            stop the job's own microVM (as the launcher recorded it), whatever the
 *                         job's state; the shared execution role cannot terminate microVMs. The job
 *                         is retired at once (nothing more is served, it can never start). Its
 *                         quota slots are freed and the microVM time it did not use refunded once
 *                         Lambda shows the microVM TERMINATED, here or by reconciliation
 *
 * `credentials` and `github-token` serve only a job whose `start` committed. A refused `start`
 * retires the job and asks Lambda to stop its microVM, but keeps its slots: the microVM holds
 * that capacity until it is seen terminated.
 *
 * Refused alike, so nothing can be probed: an unknown job, a wrong token, a finished or expired
 * job, a tenant that is no longer active, and anything but finish and terminate while the
 * platform's kill switch is on.
 */

/** What a job's installation token may do: the publication permissions, nothing administrative. */
export const JOB_PERMISSIONS: Record<string, string> = {
  metadata: 'read',
  contents: 'write',
  issues: 'write',
  pull_requests: 'write',
  checks: 'read',
  statuses: 'read',
};

/**
 * Read-only extras a CI fix's token (a job a check suite started) asks for when the
 * installation grants them: Actions read lets it read the failed job's log (docs/ci-fix.md).
 * Other jobs never get it. An installation that has not accepted it
 * yet still gets a token, with JOB_PERMISSIONS alone (GitHub refuses a request for more than
 * the installation grants), and the fix works from annotations and summaries.
 */
export const OPTIONAL_JOB_PERMISSIONS: Record<string, string> = { actions: 'read' };

/**
 * What every job's token asks for when the installation grants it: Workflows write, without
 * which GitHub refuses a push of a commit that creates or changes a file under
 * .github/workflows ("refusing to allow a GitHub App to create or update workflow ... without
 * `workflows` permission"). A token is minted with exactly the permissions named, so it has to
 * be named here even once the App has it. An installation that has not accepted it still gets a
 * token without it: its jobs run, and only a push that touches a workflow file is refused.
 */
export const WORKFLOW_FILE_PERMISSIONS: Record<string, string> = { workflows: 'write' };

/**
 * The permission sets to ask GitHub for, the fullest first: GitHub refuses (422) a request
 * that names anything the installation does not grant, and does not say which, so each optional
 * group is dropped in turn, then both.
 */
export function tokenPermissionAttempts(eventName: string | undefined): Array<Record<string, string>> {
  const ciFix = eventName === 'check_suite';
  return [
    ...(ciFix ? [{ ...JOB_PERMISSIONS, ...OPTIONAL_JOB_PERMISSIONS, ...WORKFLOW_FILE_PERMISSIONS }] : []),
    { ...JOB_PERMISSIONS, ...WORKFLOW_FILE_PERMISSIONS },
    ...(ciFix ? [{ ...JOB_PERMISSIONS, ...OPTIONAL_JOB_PERMISSIONS }] : []),
    JOB_PERMISSIONS,
  ];
}

/** Role chaining (the broker's own role assumes the data role) caps a session at an hour. */
export const SESSION_SECONDS = 3600;

export interface JobPaths {
  eventKey: string;
  configPrefix: string;
  resultKeyPrefix: string;
  stateKey: string;
  teamRunConfigKey?: string;
}

/** The same paths as the runner of before team runs named them: its config copy is `benchmarkConfigKey`. */
export function legacyRunnerPaths(job: Parameters<typeof jobPaths>[0]): Omit<JobPaths, 'teamRunConfigKey'> & { benchmarkConfigKey?: string } {
  const { teamRunConfigKey, ...paths } = jobPaths(job);
  return { ...paths, ...(teamRunConfigKey ? { benchmarkConfigKey: teamRunConfigKey } : {}) };
}

/** Where a job's data is, all under its tenant's prefix of the tenant bucket. */
export function jobPaths(job: Pick<Job, 'installationId' | 'configVersion' | 'deliveryId' | 'teamRun'>): JobPaths {
  const base = `tenants/${job.installationId}/`;
  return {
    eventKey: `${base}events/${job.deliveryId}/event.json`,
    configPrefix: configPrefix(job.installationId, job.configVersion),
    resultKeyPrefix: `${base}results/${job.deliveryId}/`,
    // A team run's job keeps its own state and reads its own copy of the config (team-runs/config.ts).
    // One started as a benchmark job, before team runs, has them where they were put then.
    stateKey: job.teamRun ? `${base}state/${job.teamRun.legacy ? 'benchmark' : 'team-runs'}/${job.deliveryId}/state.db` : `${base}state/state.db`,
    ...(job.teamRun ? { teamRunConfigKey: `${base}events/${job.deliveryId}/${job.teamRun.legacy ? 'benchmark' : 'team-run'}-config.yaml` } : {}),
  };
}

export interface PolicyContext {
  bucket: string;
  partition: string;
  region: string;
  accountId: string;
}

/**
 * The agent keys a job is handed, by variable name: what its workflow can need, as the launcher
 * recorded it (`agentKeys`: every enabled agent of every pool the workflow can route to, the
 * reviewer's included; a revision or CI fix inherits its origin's). A native job runs its
 * subscription logins' CLIs, so never those providers' keys (a job on Claude no ANTHROPIC_API_KEY,
 * on Codex no CODEX_API_KEY, #125: its `native.logins`, or its worker's provider); a native job with none
 * recorded gets none.
 * A team run's job is recorded with its team's keys and its reviewer's: handed to the job as a
 * reviewer's key is to any job, and kept to each agent's own step by its sandbox.
 * null: an ordinary job recorded without them (launched before keys were recorded, or a pull
 * request job whose workflow is not known here), handed every key the tenant may have set.
 */
export function jobAgentKeys(job: Pick<Job, 'native' | 'agentKeys' | 'teamRun'>): string[] | null {
  if (job.teamRun) return job.agentKeys ?? [];
  if (job.native) {
    // Every login the job runs on (a shared session's job may run both, docs/shared-subscription-worker.md).
    const own = new Set<string>(jobLogins(job.native).map((login) => providerKeys(login).apiKey));
    return (job.agentKeys ?? []).filter((k) => !own.has(k));
  }
  return job.agentKeys ?? null;
}

/**
 * The session policy for one job. AWS intersects it with the data role's own policy, so the
 * credentials can never reach more than this, whatever the role allows. The secrets are exactly
 * those the job is handed (`agentKeySecrets`: its keys that are set, each the value its row names)
 * and, when it sends telemetry, the telemetry key.
 */
export function jobSessionPolicy(
  job: Pick<Job, 'installationId' | 'configVersion' | 'deliveryId' | 'native' | 'agentKeys' | 'teamRun'>,
  ctx: PolicyContext,
  opts: { telemetry?: boolean; agentKeySecrets?: Record<string, string> } = {},
) {
  const p = jobPaths(job);
  const bucketArn = `arn:${ctx.partition}:s3:::${ctx.bucket}`;
  const statePrefix = p.stateKey.slice(0, p.stateKey.lastIndexOf('/') + 1);
  const keys = jobAgentKeys(job);
  const secretArn = (name: string) => `arn:${ctx.partition}:secretsmanager:${ctx.region}:${ctx.accountId}:secret:${name}`;
  const telemetrySecret = opts.telemetry ? [agentKeySecretName(job.installationId, TELEMETRY_KEY_NAME)] : [];
  return {
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: 's3:GetObject', Resource: [`${bucketArn}/${p.eventKey}`, `${bucketArn}/${p.configPrefix}*`, ...(p.teamRunConfigKey ? [`${bucketArn}/${p.teamRunConfigKey}`] : [])] },
      // Listing is how the runner learns the config's file names and whether a state database exists.
      { Effect: 'Allow', Action: 's3:ListBucket', Resource: bucketArn, Condition: { StringLike: { 's3:prefix': [`${p.configPrefix}*`, `${statePrefix}*`] } } },
      { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject'], Resource: `${bucketArn}/${statePrefix}*` },
      { Effect: 'Allow', Action: 's3:PutObject', Resource: `${bucketArn}/${p.resultKeyPrefix}*` },
      {
        Effect: 'Allow',
        Action: 'secretsmanager:GetSecretValue',
        // Secrets Manager appends a hyphen and six random characters to a secret's name in its ARN:
        // `-??????` is that one secret, never another whose name starts with this one's.
        // Given the secrets the job is handed (jobAgentKeySecrets, as the broker always does): exactly
        // those, whatever the job recorded, so a key with no row has no grant. Without them, each
        // recorded key's own name, or the whole key prefix for a job that recorded none.
        Resource: opts.agentKeySecrets
          ? [...Object.values(opts.agentKeySecrets), ...telemetrySecret].map((name) => secretArn(`${name}-??????`))
          : keys === null
            ? secretArn(`${agentKeySecretPrefix(job.installationId)}*`)
            : [...keys.map((k) => agentKeySecretName(job.installationId, k)), ...telemetrySecret].map((name) => secretArn(`${name}-??????`)),
      },
    ].filter((statement) => !Array.isArray(statement.Resource) || statement.Resource.length > 0),
  };
}

/**
 * The secret of each key that is set, by variable name: the value its row names. A key with no row
 * is left out, with no grant either: a secret no row names is never handed to a job, even one at
 * the key's own name (a key saved before values had secrets of their own whose removal deleted the
 * row but not yet the secret). The runner treats a key left out as one the tenant has not set.
 */
export async function jobAgentKeySecrets(store: Pick<Store, 'getAgentKeyMeta'>, installationId: number, names: readonly string[]): Promise<Record<string, string>> {
  const rows = await Promise.all(names.map((name) => store.getAgentKeyMeta(installationId, name)));
  return Object.fromEntries(rows.flatMap((row, i) => (row ? [[names[i]!, agentKeyMetaSecretName(installationId, row)]] : [])));
}

/** Where a job sends its agent telemetry (the runner's telemetry.mjs), when the tenant turned it on. */
export type JobTelemetry = JobTelemetryDescriptor;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface ScopedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** ISO time. */
  expiration: string;
}

export interface BrokerDeps {
  native?: { canServe(job: Job): Promise<boolean>; complete(job: Job): Promise<boolean> };
  store: Store;
  loadSettings: LoadSettings;
  github: Pick<GitHubApi, 'createInstallationToken' | 'getBotUser'>;
  /** sts:AssumeRole on the job data role with this session policy. */
  assumeRole(input: { sessionName: string; policy: string; durationSeconds: number }): Promise<ScopedCredentials>;
  /** lambda:TerminateMicrovm, with the broker's role. */
  terminateMicrovm(microvmId: string): Promise<void>;
  /** lambda:GetMicrovm: the microVM's state, or null when Lambda has no such microVM. */
  microvmState(microvmId: string): Promise<string | null>;
  /** Posts the over-quota comment for a job refused at start (once a day per issue). */
  notifyThrottled?: (notice: ThrottleNotice) => Promise<void>;
  /** Pause between looks at a microVM that was asked to stop. */
  stopCheckDelayMs?: number;
  log?: (entry: Record<string, unknown>) => void;
  policy: PolicyContext;
  /** Absent: never engaged. */
  killSwitch?: KillSwitch;
  /** Records each finish on the job's workflow (workflows/recorder.ts). Best effort. */
  workflows?: import('../workflows/recorder.js').WorkflowRecorder;
  now?: () => number;
}

export type BrokerResponse =
  | { ok: true; descriptor: JobPaths & { bucket: string; region: string; agentKeySecrets: Record<string, string>; telemetry?: JobTelemetry; teamRun?: Job['teamRun']; pinnedBaseSha?: string }; credentials: ScopedCredentials }
  | { ok: true; tokenFile: Record<string, unknown> }
  | { ok: true; finished: true }
  | { ok: true; recorded: true }
  | { ok: true; terminated: true }
  | { ok: false; error: 'refused' | 'bad_request' | 'unavailable' };

const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/;
const OUTCOME = /^[a-z_]{1,40}$/;
const REFUSED: BrokerResponse = { ok: false, error: 'refused' };
/** A job that started after a redelivery's job had taken its delivery's claim: it never runs. */
export const SUPERSEDED_OUTCOME = 'superseded';
/** A job that started after another job had taken one of its quota slots: it never runs. */
export const THROTTLED_OUTCOME = 'throttled';

export function createBroker(deps: BrokerDeps) {
  const now = deps.now ?? Date.now;
  const killSwitch = deps.killSwitch ?? OFF_SWITCH;
  const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const bots = new Map<string, { id: number; login: string }>();

  /** The job, if the token is its token; else null. */
  async function verify(jobId: unknown, token: unknown): Promise<Job | null> {
    if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || typeof token !== 'string' || token.length < 32 || token.length > 256) return null;
    const job = await deps.store.getJob(jobId);
    if (!job) return null;
    const given = Buffer.from(hashToken(token), 'hex');
    const stored = Buffer.from(job.tokenHash, 'hex');
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
    return job;
  }

  /** Whether a verified job may still be served. */
  async function servable(job: Job): Promise<boolean> {
    if (job.native && (!deps.native || !await deps.native.canServe(job))) return false;
    if (job.status === 'finished' || job.stopRequestedAt !== undefined || now() > job.expiresAt) return false;
    if (await workflowIsPaused(deps.store, job)) return false;
    // Strongly consistent, like the job: a suspend or uninstall that has committed stops the next
    // request, rather than one that happens to read a stale replica.
    const tenant = await deps.store.getTenant(job.installationId, { consistent: true });
    return tenant?.status === 'active';
  }

  /** Whether Lambda shows the microVM terminated (or gone), looking a few times after the terminate. */
  async function seenTerminated(microvmId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (isTerminated(await deps.microvmState(microvmId))) return true;
      if (attempt < 4) await new Promise((r) => setTimeout(r, (deps.stopCheckDelayMs ?? 500) * attempt));
    }
    return false;
  }

  /** Asks Lambda to stop a refused job's microVM, if the launcher has recorded it; the runner asks too. */
  async function requestStop(job: Job): Promise<void> {
    if (!job.microvmId) return;
    await deps.terminateMicrovm(job.microvmId).catch((err: unknown) => log({ jobId: job.jobId, warning: `could not stop the refused microVM: ${(err as Error)?.name}` }));
  }

  /** A job refused at start for a quota: recorded as throttled, with the comment on its issue once a day. */
  async function throttledAtStart(job: Job, limit: ThrottleNotice['limit']): Promise<void> {
    const at = now();
    const number = job.issue ?? job.pullRequest;
    const notice = number !== undefined ? { repositoryId: job.repositoryId, issue: number, day: dayOf(at) } : undefined;
    const first = await deps.store.recordThrottle(job.installationId, job.createdAt.slice(0, 7), notice);
    log({ jobId: job.jobId, installationId: job.installationId, throttled: limit, at: 'start' });
    if (first && !job.teamRun && number !== undefined && job.quotas && deps.notifyThrottled) {
      await deps
        .notifyThrottled({ installationId: job.installationId, repository: job.repository, repositoryId: job.repositoryId, issue: number, ...(job.issue === undefined ? { pullRequest: true } : {}), limit, quotas: job.quotas })
        .catch((err: unknown) => log({ jobId: job.jobId, warning: `could not comment on the issue: ${(err as Error)?.message}` }));
    }
  }

  return async function handle(request: unknown): Promise<BrokerResponse> {
    if (typeof request !== 'object' || request === null) return { ok: false, error: 'bad_request' };
    const { action, jobId, token, outcome, detail, progress, teamRunProtocol, benchmarkProtocol } = request as Record<string, unknown>;
    if (action !== 'start' && action !== 'credentials' && action !== 'github-token' && action !== 'progress' && action !== 'finish' && action !== 'terminate') {
      return { ok: false, error: 'bad_request' };
    }
    const job = await verify(jobId, token);
    if (!job) return REFUSED;
    // A runner that does not know team runs would start from the base branch and share state: refused.
    // The one exception is a job launched as a benchmark job before team runs, whose microVM was
    // already running the runner of that time when this broker was deployed: it is answered as it
    // was then (`legacyRunner`), or the job would be lost at its first call.
    const legacyRunner = Boolean(job.teamRun?.legacy) && teamRunProtocol !== 1
      && (benchmarkProtocol === 2 || (benchmarkProtocol === 1 && !job.pinnedBaseSha));
    if (job.teamRun && action === 'start' && teamRunProtocol !== 1 && !legacyRunner) return REFUSED;

    // Stopping the job's own microVM is allowed whatever the job's state (finished, expired, its
    // tenant suspended): it only ever ends that one microVM, which the launcher recorded. The
    // execution role every job shares cannot terminate microVMs at all, so a runner cannot stop
    // another tenant's.
    if (action === 'terminate') {
      // Retired first, whatever its outcome: a job being stopped is served nothing more, and a
      // delayed start can never admit it.
      if (job.native) {
        // A native job the runner finished itself is released first, then marked: a heartbeat
        // that reads a stop request while the worker still holds the job is told to cancel, and
        // the shared worker stops for good (#144). An unfinished job is stopped first, as below.
        if (job.status !== 'finished') await deps.store.markStopping(job.jobId);
        if (!deps.native || !await deps.native.complete(job)) return { ok: false, error: 'unavailable' };
        await deps.store.markStopping(job.jobId);
        return { ok: true, terminated: true };
      }
      await deps.store.markStopping(job.jobId);
      if (!job.microvmId) return { ok: false, error: 'unavailable' };
      await deps.terminateMicrovm(job.microvmId);
      // The job's quota capacity follows its microVM, not its outcome: freed (and its unused time
      // refunded) once Lambda shows the microVM TERMINATED. Usually it is not yet (the /terminate
      // hook runs first); reconciliation (jobs/reconcile.ts) releases it on a later run.
      let terminated = false;
      try {
        terminated = await seenTerminated(job.microvmId);
      } catch (err) {
        log({ jobId: job.jobId, warning: `could not read the microVM's state: ${(err as Error)?.name}` });
      }
      if (terminated) await deps.store.releaseJob(job, unusedTime(job, now()));
      return { ok: true, terminated: true };
    }

    // Only recorded, never acted on here: nothing is served for it, so no switch or pause applies.
    if (action === 'progress') {
      if (job.status === 'finished' || job.startedAt === undefined) return REFUSED;
      const activity = activityOf(progress, now());
      if (!activity) return { ok: false, error: 'bad_request' };
      await deps.store.recordJobActivity(job.jobId, activity);
      return { ok: true, recorded: true };
    }

    // Finishing only ever takes away (nothing more is served for the job) and gives up this job's
    // own claim, so it is allowed whatever the job's state, and repeatable: the first outcome is
    // kept, and a finish retried because releasing the claim failed releases it this time. The
    // claim is released only if this job holds it; a redelivery's job keeps its own. The quota
    // slots stay: the microVM may still be running (terminate frees them).
    if (action === 'finish') {
      const given = typeof outcome === 'string' && OUTCOME.test(outcome) ? outcome : 'unknown';
      const finished = finishDetail(job, detail);
      // The links of the job's trace: the destination its descriptor named at `start` (taken with
      // the key's version then), so no change made since, of the destination or of the key's team,
      // points it at another backend. Only when it is where the runner says it sent. A job started
      // before that snapshot existed: the installation's destination now, when it matches.
      if (finished?.telemetry?.sentTo) {
        const sentTo = finished.telemetry.sentTo;
        const snapshot = job.telemetrySnapshot;
        const destination = snapshot
          ? snapshot.links && sentToMatches(snapshot.links, sentTo)
            ? snapshot.links
            : null
          : linkDestinationFor(await deps.store.getTelemetry(job.installationId).catch(() => null), sentTo);
        if (destination) finished.telemetry.destination = destination;
      }
      const current = await deps.store.getJob(job.jobId);
      const stopping = current?.stop;
      const actual = stopping && (given === 'terminated' || given === 'runner_error' && job.startedAt === undefined) ? 'canceled'
        : current?.stalledAt !== undefined && given === 'terminated' ? STALLED_OUTCOME : given;
      const recorded = (await deps.store.finishJob(job.jobId, actual, { at: now(), detail: finished })) ?? actual;
      // Redelivering the webhook is how a failed job is retried: anything but a clean success
      // gives up the delivery's claim, so the launcher starts a job for the redelivery.
      if (recorded !== 'succeeded' && !stopping) await deps.store.releaseDelivery(job.installationId, job.deliveryId, job.jobId);
      // The workflow learns the finish whose outcome stuck; a repeated finish with another outcome changes nothing there.
      if (recorded === actual) await deps.workflows?.finished(job, recorded, finished);
      // How the job's telemetry export went, for the settings page. Best effort, like the key's use.
      const sent = finished?.telemetry;
      // A job read only for the console (no destination) exported nothing to report.
      if (sent && !sent.local) {
        await deps.store
          .recordTelemetryExport(job.installationId, {
            at: new Date(now()).toISOString(),
            jobId: job.jobId,
            traceId: sent.traceId,
            spans: sent.spans,
            exported: sent.exported,
            failed: sent.failed,
            ...(sent.lastError ? { lastError: sent.lastError } : {}),
            ...(sent.destination ? { destination: sent.destination } : {}),
          })
          .catch((err: unknown) => log({ jobId: job.jobId, warning: `could not record the telemetry export: ${(err as Error)?.name}` }));
      }
      // The key's "last used": this job ran with it (it started, and its agent ran: the runner
      // reports which did) and it worked or it did not. A runner that does not say: every key it
      // was handed but an unchecked one (Kiro's), which is never shown working on a guess.
      // Best effort: a failure here must not fail the job's finish.
      const ran = finished?.adapters ? new Set<string>(finished.adapters.map((a) => SUPPORTED_AGENT_KEY_ENV[a as keyof typeof SUPPORTED_AGENT_KEY_ENV])) : null;
      const used = (job.agentKeys ?? []).filter((name) => (ran ? ran.has(name) : !UNCHECKED_AGENT_KEYS.has(name)));
      if (used.length && job.startedAt !== undefined && (recorded === 'succeeded' || (isFailure(recorded) && recorded !== 'terminated'))) {
        const use = { at: new Date(now()).toISOString(), ok: recorded === 'succeeded', jobStartedAt: new Date(job.startedAt).toISOString() };
        await Promise.all(used.map((name) => deps.store.recordAgentKeyUse(job.installationId, name, use))).catch((err: unknown) =>
          log({ jobId: job.jobId, warning: `could not record the key use: ${(err as Error)?.name}` }),
        );
      }
      // The models the job's agent keys may use, as their CLIs listed them after the job: kept per
      // installation for its console and MCP server. Only for a key the job was handed, only for a
      // tenant still installed, and only while the key is the value the job ran with: a key rotated
      // after the job started is a newer value its listing says nothing about (as for the key's
      // use). Each listing is kept with that key version. Best effort, like the key's use.
      const listed = agentModelsOf(detail, job.agentKeys ?? []);
      const startedAt = job.startedAt;
      if (listed.length && startedAt !== undefined) {
        const tenant = await deps.store.getTenant(job.installationId).catch(() => null);
        if (tenant && tenant.disabledReason !== 'uninstalled') {
          const seenAt = new Date(now()).toISOString();
          await Promise.all(listed.map(async (m) => {
            const key = await deps.store.getAgentKeyMeta(job.installationId, SUPPORTED_AGENT_KEY_ENV[m.adapter as keyof typeof SUPPORTED_AGENT_KEY_ENV]);
            if (!key || !(Date.parse(key.updatedAt) <= startedAt)) {
              log({ jobId: job.jobId, warning: `not recording the ${m.adapter} models: the key was removed or rotated after the job started` });
              return;
            }
            await deps.store.recordAgentModels(job.installationId, { ...m, seenAt, jobId: job.jobId, keyUpdatedAt: key.updatedAt });
          })).catch((err: unknown) =>
            log({ jobId: job.jobId, warning: `could not record the agent models: ${(err as Error)?.name}` }),
          );
        }
      }
      return { ok: true, finished: true };
    }

    if (!(await servable(job))) return REFUSED;
    if (await killSwitch.engaged()) return REFUSED;

    // The launcher's claim on the delivery and its quota slots are short, so they run out on their
    // own if the launch never got this far (its Lambda stopped before RunMicrovm, say). A job that
    // does start holds them for as long as it may run; if another job holds one by now (a
    // redelivery's, or another launch in its slot), that one runs, not this.
    if (action === 'start') {
      const started = await deps.store.startJob(job, job.native ? NATIVE_SLOT_HOLD_UNTIL : job.expiresAt);
      if (started.result === 'retired') return REFUSED;
      if (started.result === 'superseded' || started.result === 'throttled') {
        // It is served nothing and charged nothing, but its microVM is running: the slots it still
        // has are held as long as it may run, until Lambda shows it terminated (reconciliation).
        await deps.store.markStopping(job.jobId);
        await deps.store.finishJob(job.jobId, started.result === 'superseded' ? SUPERSEDED_OUTCOME : THROTTLED_OUTCOME);
        await deps.store.holdSlots(job, job.expiresAt);
        await requestStop(job);
        if (started.result === 'throttled') {
          await deps.store.releaseDelivery(job.installationId, job.deliveryId, job.jobId);
          await throttledAtStart(job, started.limit);
        }
        return REFUSED;
      }
      // Its first job: setup is done for good, whatever becomes of the job records later. Best effort.
      if (started.result === 'started' || started.result === 'already') {
        await deps.store.markFirstJob(job.installationId, new Date(now()).toISOString()).catch((err: unknown) => log({ jobId: job.jobId, warning: `could not mark the first job: ${(err as Error)?.name}` }));
      }
    } else if (job.startedAt === undefined) {
      // Credentials and tokens only for a job whose start committed (its quota admission).
      return REFUSED;
    }

    if (action === 'start' || action === 'credentials') {
      // The tenant's key secrets by variable name; the runner reads them with the credentials (a
      // missing one is a key the tenant has not set).
      // Only the keys the job's workflow can need (jobAgentKeys); a job recorded without them,
      // every supported agent's key (AGENT_KEY_NAMES).
      // Each key's secret is the value its row names now (a key saved again since the job started
      // is the new value); a key with no row is left out, and not granted.
      const agentKeySecrets = await jobAgentKeySecrets(deps.store, job.installationId, jobAgentKeys(job) ?? AGENT_KEY_NAMES);
      // Telemetry is never in agentKeySecrets: those become the agent's environment, and the
      // telemetry key is the runner's alone. The first `start` decides it, from the settings then,
      // and keeps it with the job with that destination's link settings: every later `start` (a
      // replay) or `credentials` answer hands out the same, so the key version the runner reads and
      // the links its trace gets never part. A job started before that record existed: the settings now.
      let snapshot = job.telemetrySnapshot;
      if (!snapshot) {
        const fresh = telemetrySnapshotNow(await deps.store.getTelemetry(job.installationId).catch(() => null), job.installationId);
        snapshot = fresh;
        if (action === 'start' && fresh.descriptor) {
          const stored = await deps.store.setJobTelemetrySnapshot(job.jobId, fresh).catch((err: unknown) => {
            log({ jobId: job.jobId, warning: `could not record the telemetry snapshot; the job sends no telemetry: ${(err as Error)?.name}` });
            return null;
          });
          // Another `start` recorded it first: its record is the job's. Unreadable, or not written at
          // all: no destination for this job (it keeps its own timeline), never one its links would
          // not match.
          if (stored === false) snapshot = (await deps.store.getJob(job.jobId).catch(() => null))?.telemetrySnapshot ?? {};
          else if (stored === null) snapshot = {};
        } else if (action === 'start') {
          // Off at start: recorded too, so a later answer never turns it on. Best effort: without it,
          // a later answer reads the settings, which a job with no destination ignores (the runner
          // reads its key only at start).
          await deps.store.setJobTelemetrySnapshot(job.jobId, fresh).catch(() => null);
        }
      }
      const telemetry = snapshot.descriptor;
      const credentials = await deps.assumeRole({
        sessionName: `job-${job.jobId}`.slice(0, 64),
        policy: JSON.stringify(jobSessionPolicy(job, deps.policy, { telemetry: Boolean(telemetry), agentKeySecrets })),
        durationSeconds: SESSION_SECONDS,
      });
      return {
        ok: true,
        descriptor: {
          ...(legacyRunner ? legacyRunnerPaths(job) : jobPaths(job)), bucket: deps.policy.bucket, region: deps.policy.region, agentKeySecrets,
          // The runner of before team runs reads its job's identity and base under their old names.
          ...(legacyRunner
            ? { benchmark: job.teamRun?.legacy, ...(job.pinnedBaseSha ? { benchmarkBaseSha: job.pinnedBaseSha } : {}) }
            : { ...(job.teamRun ? { teamRun: job.teamRun } : {}), ...(job.pinnedBaseSha ? { pinnedBaseSha: job.pinnedBaseSha } : {}) }),
          ...(telemetry ? { telemetry } : {}),
        },
        credentials,
      };
    }

    // github-token: a token for this job's repository only, as the CLI reads it (token-file-auth.ts).
    const settings = await deps.loadSettings();
    if (!settings) return { ok: false, error: 'unavailable' };
    const jwt = appJwt(settings.appId, settings.privateKey, now());
    const mint = (permissions: Record<string, string>) => deps.github.createInstallationToken(jwt, job.installationId, { repositoryIds: [job.repositoryId], permissions });
    const attempts = tokenPermissionAttempts(job.eventName);
    let minted: Awaited<ReturnType<typeof mint>> | undefined;
    for (const [i, permissions] of attempts.entries()) {
      try {
        minted = await mint(permissions);
        break;
      } catch (e) {
        // 422: the installation does not grant an optional permission. Anything else is real,
        // and so is a refusal of the required permissions alone.
        if (!(e instanceof GitHubError && e.status === 422) || i === attempts.length - 1) throw e;
      }
    }
    if (!minted) return { ok: false, error: 'unavailable' };
    let bot = bots.get(settings.slug);
    if (!bot) {
      bot = await deps.github.getBotUser(minted.token, settings.slug);
      bots.set(settings.slug, bot);
    }
    return {
      ok: true,
      tokenFile: {
        app: { id: Number(settings.appId), slug: settings.slug },
        installationId: job.installationId,
        token: minted.token,
        expiresAt: new Date(minted.expiresAt).toISOString(),
        permissions: minted.permissions ?? JOB_PERMISSIONS,
        repositories: [job.repository],
        bot,
      },
    };
  };
}

export type Broker = ReturnType<typeof createBroker>;

const LOG_NAMES = new Set(['updraft.log', 'run.log']);

/**
 * What the runner reported at the finish, kept only where it checks out (#71): it is shown to the
 * tenant, so a pull request link must be one of the job's own repository, and anything else is
 * a short code, a boolean, a count or a known log name (the loop and the steps: jobs/lifecycle.ts).
 */
/** What the installation's settings hand a job for telemetry now: the descriptor (none: off) and its link settings. */
function telemetrySnapshotNow(t: TelemetrySettings | null, installationId: number): JobTelemetrySnapshot {
  if (!t?.enabled || !t.key || (t.provider !== 'honeycomb' && !t.otlp)) return {};
  const descriptor: JobTelemetryDescriptor = {
    ...(t.provider !== 'honeycomb' && t.otlp ? { provider: t.provider, endpoint: t.otlp.endpoint, header: t.otlp.header } : {}),
    region: t.region,
    secret: telemetrySecretName(installationId),
    serviceName: t.serviceName,
    captureContent: t.captureContent,
    ...(t.key.secretVersion ? { secretVersion: t.key.secretVersion } : {}),
  };
  const links = linkDestinationOf(t);
  return { descriptor, ...(links ? { links } : {}) };
}

/** Adapters whose CLI lists models for a job's key (the runner's `updraft models`). */
const LISTED_ADAPTERS = new Set(['kiro']);
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/+-]{0,127}$/;
const MAX_MODELS = 200;

/**
 * The model listings a runner reported (`detail.agentModels`: `{ kiro: { models, defaultModel?,
 * version? } }`), each checked: an adapter that lists models and whose key the job was handed
 * (`agentKeys`), at most MAX_MODELS ids of model-id shape. Nothing else of the runner's is kept.
 */
export function agentModelsOf(raw: unknown, agentKeys: readonly string[]): Omit<AgentModels, 'seenAt' | 'jobId' | 'keyUpdatedAt'>[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const all = (raw as Record<string, unknown>).agentModels;
  if (typeof all !== 'object' || all === null || Array.isArray(all)) return [];
  const out: Omit<AgentModels, 'seenAt' | 'jobId' | 'keyUpdatedAt'>[] = [];
  for (const [adapter, value] of Object.entries(all)) {
    if (!LISTED_ADAPTERS.has(adapter) || !Object.hasOwn(SUPPORTED_AGENT_KEY_ENV, adapter)) continue;
    if (!agentKeys.includes(SUPPORTED_AGENT_KEY_ENV[adapter as keyof typeof SUPPORTED_AGENT_KEY_ENV])) continue;
    if (typeof value !== 'object' || value === null) continue;
    const v = value as Record<string, unknown>;
    if (!Array.isArray(v.models)) continue;
    const models = [...new Set(v.models.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m)))].slice(0, MAX_MODELS);
    if (!models.length) continue;
    const entry: Omit<AgentModels, 'seenAt' | 'jobId' | 'keyUpdatedAt'> = { adapter, models };
    if (typeof v.defaultModel === 'string' && models.includes(v.defaultModel)) entry.defaultModel = v.defaultModel;
    if (typeof v.version === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/.test(v.version)) entry.cliVersion = v.version;
    out.push(entry);
  }
  return out;
}

export function finishDetail(job: Pick<Job, 'repository'>, raw: unknown): JobFinishDetail | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const d = raw as Record<string, unknown>;
  const out: JobFinishDetail = {};
  if (typeof d.updraftOutcome === 'string' && /^[a-z][a-z-]{0,39}$/.test(d.updraftOutcome)) out.updraftOutcome = d.updraftOutcome;
  if (typeof d.verificationPassed === 'boolean') out.verificationPassed = d.verificationPassed;
  if (typeof d.prUrl === 'string') {
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]{0,9})$/.exec(d.prUrl);
    if (m && m[1]!.toLowerCase() === job.repository.toLowerCase()) {
      out.prUrl = d.prUrl;
      out.prNumber = Number(m[2]);
      if (typeof d.prHeadSha === 'string' && /^[0-9a-f]{40}$/.test(d.prHeadSha)) out.prHeadSha = d.prHeadSha;
    }
  }
  if (Array.isArray(d.logs)) {
    const logs = [...new Set(d.logs.filter((n): n is string => typeof n === 'string' && LOG_NAMES.has(n)))];
    if (logs.length) out.logs = logs;
  }
  const loop = loopOf(d.loop);
  if (loop) out.loop = loop;
  const telemetry = telemetryOf(d.telemetry);
  if (telemetry) {
    // The link settings are the broker's to set, from the installation's own: never the runner's.
    delete telemetry.destination;
    out.telemetry = telemetry;
  }
  const steps = stepsOf(d.steps);
  // A review's pull request is only as good as the job's own accepted one: of its repository.
  if (steps && !out.prUrl) for (const step of steps) delete step.review;
  if (steps) out.steps = steps;
  const quality = qualityOf(d.quality);
  if (quality) out.quality = quality;
  const routing = routingOf(d.routing);
  if (routing) out.routing = routing;
  if (Array.isArray(d.adapters) && d.adapters.length <= 16) out.adapters = [...new Set(d.adapters.filter((a): a is string => typeof a === 'string' && Object.hasOwn(SUPPORTED_AGENT_KEY_ENV, a)))].sort();
  return Object.keys(out).length ? out : undefined;
}
