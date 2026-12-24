import { waitingId } from '../native/sessions.js';
import { isManagedWorkerId, jobLogins, managedWorkerId, orderLogins, parseManagedWorkerId, providerKeys, providerOfWorker, type NativeProvider } from '../native/provider.js';
import type { RefusalNotice } from './notices.js';
import { retirementCode, retirementWords } from '../native/retirement.js';
import { workflowIsPaused, workflowPause } from './stop.js';
import { WorkflowPausedError } from './workflow-gate.js';
import type { NativeMode } from '../native/store.js';
import { randomBytes } from 'node:crypto';
import { claudeTakes, legacyNativeTriggers, sameNativeRepository, sameNativeTrigger, nativeJobToken, NATIVE_SLOT_HOLD_UNTIL, type NativeRoute } from '../native/route.js';
import { hashToken, jobPaths } from '../broker/broker.js';
import { NativeEnqueueRejectedError, type Job, type OnBehalfOf, type QuotaLimit, type Quotas, type Store } from '../store/store.js';
import { decideDispatch, decidePullRequestDispatch, PULL_REQUEST_ACTIONS, pullRequestOfPayload } from '../tenants/dispatch.js';
import { SUPPORTED_AGENT_KEY_ENV } from '../tenants/agents.js';
import type { BundleKeys } from '../tenants/key-needs.js';
import { safeMessage } from '../tenants/redact.js';
import { OFF_SWITCH, type KillSwitch } from './kill-switch.js';
import { agentLimits, dayOf, installationPage, launchQuotas, monthOf, pullRequestAgents, workerHold, workerLimit, type ThrottleNotice } from './quotas.js';
import { TEAM_RUN_LABEL, isTeamRunLabel, type TeamRunIdentity } from '../team-runs/config.js';

export type { ThrottleNotice } from './quotas.js';

/**
 * The multi-tenant launcher (#68): what the webhook does with a tenant's `issues.labeled`, and with
 * the pull request events of its review loop (`pull_request_review`, `pull_request`).
 *
 *   1. the tenant: active, with an active config version
 *   2. that version's dispatch rules: the repository (name and id), and for an issue a trigger
 *      label and an allowed actor; for a pull request its loop on, an Updraft branch, not the App's
 *      own doing, and an allowed actor for a review or a push (dispatch.ts)
 *   3. jobs are on: a MicroVM image version is published (the image build sets it), and the
 *      platform's kill switch is off (kill-switch.ts)
 *   4. deduplication: one job per delivery, per tenant. The launcher's claim is short
 *      (PRELAUNCH_CLAIM_MS), so a launch that stops partway (its Lambda timed out) does not block
 *      a redelivery for long; the job's microVM holds it for its whole lifetime once it starts
 *      (the broker's `start`), and does not run if a redelivery's job has taken it by then
 *   5. quotas (quotas.ts): a slot of the tenant's and of the platform's, the day's jobs and the
 *      month's microVM minutes. No slot free (or earlier work of the tenant waiting): the delivery
 *      waits in the admission queue (queue.ts), acknowledged, and is started from there under the
 *      same job id once capacity frees. Over a budget (day, month) or the queue's bound: recorded
 *      as throttled, the claim given up, one comment a day on the issue, and nothing started
 *   6. the event body to tenants/<id>/events/<delivery>/event.json
 *   7. the job record: its tenant, repository, label, sender, config and image versions, its
 *      slots and reserved seconds, and the hash of a fresh job token
 *   8. RunMicrovm, with a version 2 run-hook payload: the broker and the job's token, nothing else
 *   9. the microVM's id on the job, which is what lets the broker stop that microVM (and no other)
 *
 * Anything that is not a job answers 200 with why; a failure after the claim answers 500 (so the
 * delivery can be redelivered) and releases the claim and the reservation, so the redelivery is
 * not refused.
 */

export const RUN_HOOK_PAYLOAD_VERSION = 2;

/**
 * How long the launcher's claim on a delivery lasts: well past the webhook Lambda's timeout (20 s)
 * and a microVM's start, after which the job holds the claim itself. A redelivery after this, of a
 * delivery whose launch never got a job running, starts the job again.
 */
export const PRELAUNCH_CLAIM_MS = 5 * 60 * 1000;

/**
 * How long the first accepted event for a pull request holds it (`pr-<repository id>-<number>`):
 * another event for it within this starts no job, and the job starts its run no earlier than the
 * lease's end, so it sees every event folded into it (GitHub sends a review and the push before it
 * close together; two jobs would each find the same review and run an agent on the same branch).
 * The self-hosted launcher's PullRequestCoalesceSeconds, at its default.
 */
export const PR_COALESCE_MS = 20 * 1000;
export const pullRequestLease = (repositoryId: number, number: number) => `pr-${repositoryId}-${number}`;

/**
 * How long an event that found a pull request's lease taken waits for the job holding it to be
 * launched (its microVM recorded) before it calls itself covered. That launch may still fail; until
 * it is confirmed, the event is not acknowledged as coalesced. Within the webhook Lambda's 20 s, with
 * room for a launch of its own if the holder's fails.
 */
export const COALESCE_CONFIRM_MS = 8 * 1000;
const COALESCE_POLL_MS = 500;

/** How many of the tenant's latest jobs are searched for the job that opened a pull request. */
const ORIGIN_LOOKUP_JOBS = 500;

/** The Lambda-provided connectors: no inbound traffic, internet egress. */
export const noIngressConnector = (partition: string, region: string) => `arn:${partition}:lambda:${region}:aws:network-connector:aws-network-connector:NO_INGRESS`;
export const internetEgressConnector = (partition: string, region: string) =>
  `arn:${partition}:lambda:${region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;

export interface LaunchSettings {
  region: string;
  bucket: string;
  imageArn: string;
  executionRoleArn: string;
  ingressConnectorArn: string;
  egressConnectorArn: string;
  logGroup: string;
  brokerFunctionName: string;
  /** The deployment's trusted console origin (https), for job links in GitHub comments; absent: plain IDs. */
  consoleOrigin?: string;
  maximumDurationSeconds: number;
  watchdogReserveSeconds: number;
}

/** RunMicrovmRequest's fields as used here (@aws-sdk/client-lambda-microvms). */
export interface RunMicrovmInput {
  imageIdentifier: string;
  imageVersion: string;
  executionRoleArn: string;
  ingressNetworkConnectors: string[];
  egressNetworkConnectors: string[];
  maximumDurationInSeconds: number;
  logging: { cloudWatch: { logGroup: string } };
  idlePolicy: { maxIdleDurationSeconds: number; suspendedDurationSeconds: number; autoResumeEnabled: boolean };
  runHookPayload: string;
  /** The job's id: a retried RunMicrovm for the same job starts no second microVM. */
  clientToken: string;
}

export interface NativeLaunch {
  route: NativeRoute;
  /** The subscription CLI of this worker; absent: Claude (a pinned route, or a binding from before #125). */
  provider?: NativeProvider;
  secret(): Promise<string>;
  enabled?(): Promise<boolean>;
  /** The routing this login's subscription follows (a shared session's Codex login: Codex's own). */
  mode?(): Promise<NativeMode>;
  /** The MODE row of the worker itself, whose routing version fences every enqueue on it. Absent: mode(). */
  workerMode?(): Promise<NativeMode>;
  ready?(): Promise<boolean>;
  /** Why the worker cannot take a job now (or 'ready'); preferred over ready() when present. */
  readiness?(): Promise<NativeReadiness>;
  /**
   * Whether the worker's own image can run a team run's job (image-policy.ts, createImageTeamRuns):
   * `reconnect` when it cannot but a new session's would. Absent: it cannot.
   */
  teamRuns?(): Promise<'supported' | 'reconnect' | 'unsupported'>;
  /** New worker sessions (never jobs) the installation may still start this UTC day. */
  sessionsRemaining?(): Promise<number | undefined>;
  /** A managed session that is sealed (`environment-retiring`): why it was retired, as recorded. */
  retirement?(): Promise<string | undefined>;
  /**
   * Set when this route cannot run at all on the deployed image (Codex on an image not verified
   * with it, #125): why, for people. Its mode and triggers still route the delivery here, so it is
   * refused as unavailable, never moved to an API key; readiness is never asked.
   */
  unavailable?: string;
  /**
   * With `unavailable`: the image version the capability check found unable to run this provider
   * (the deployed one), which may differ from `route.imageVersion` (a retained session's own image).
   */
  unavailableImage?: string;
}

/** Why a subscription worker is not taking a job now; see readinessAction for what it asks of the owner. */
export type NativeReadiness = 'ready' | 'not-connected' | 'image-draining' | 'image-revoked' | 'image-unapproved' | 'protocol-incompatible' | 'worker-starting' | 'startup-failed' | 'worker-lost'
  | 'fenced' | 'heartbeat-stale' | 'environment-retiring' | 'environment-suspended' | 'environment-ended'
  | 'auth-required' | 'expired' | 'auth-unavailable';
/**
 * sign-in: the CLI login is gone or expired. reconnect: this environment can never serve again
 * (suspended with no resume, ended, fenced, its worker lost, or on a retired image). wait: a
 * bounded gap (startup, a heartbeat within its grace, an unreadable auth probe) that a healthy
 * environment recovers from; the parked job starts on the worker's next connected poll.
 */
export function readinessAction(reason: NativeReadiness): 'none' | 'sign-in' | 'reconnect' | 'wait' {
  if (reason === 'ready') return 'none';
  // No session yet: connecting is signing in (the first connection or after a retirement).
  if (reason === 'not-connected' || reason === 'auth-required' || reason === 'expired') return 'sign-in';
  if (['environment-retiring', 'environment-suspended', 'environment-ended', 'fenced', 'worker-lost', 'startup-failed', 'image-draining', 'image-revoked', 'image-unapproved', 'protocol-incompatible'].includes(reason)) return 'reconnect';
  return 'wait';
}
export const needsSignIn = (reason: NativeReadiness) => readinessAction(reason) === 'sign-in';
/** Why an environment that can never serve again stopped, in words (a sealed one says its own reason). */
export function endedWords(reason: NativeReadiness, retirement?: string, provider: NativeProvider = 'claude'): string {
  switch (reason) {
    case 'environment-retiring': return retirementWords(retirement, provider);
    case 'environment-suspended': return 'its VM was suspended, and it is never resumed';
    case 'environment-ended': return 'its VM stopped running';
    case 'fenced': return 'it was stopped';
    case 'worker-lost': return 'its worker stopped answering';
    case 'startup-failed': return 'it never became ready';
    case 'image-draining': return 'its image is being retired';
    case 'image-revoked': return 'its image was revoked';
    case 'image-unapproved': return 'its image is no longer approved';
    case 'protocol-incompatible': return 'its image is no longer compatible';
    default: return reason;
  }
}

/** The timeline's code for a wait only a person ends: the sealed session's own reason, or the readiness. */
export const waitCode = (reason: NativeReadiness, retirement?: string, provider: NativeProvider = 'claude') =>
  reason === 'environment-retiring' ? retirementCode(retirement, provider) : `${providerKeys(provider).code}_${reason.replace(/-/g, '_')}`;

/** What a workflow waiting for a person (a sign-in) says, with the specific cause as its event's code (#176). */
export function signInWait(action: 'sign-in' | 'reconnect', why?: { readiness: NativeReadiness; retirement?: string }, provider: NativeProvider = 'claude') {
  const code = why ? { code: waitCode(why.readiness, why.retirement, provider) } : {};
  if (provider === 'codex') {
    return action === 'sign-in'
      ? {
          reason: 'sign_in_required',
          message: 'The job waits for Codex to be signed in with ChatGPT before it can start.',
          nextAction: 'Open the Subscriptions page of this installation and sign in with ChatGPT; the job then starts on its own.',
          provider: 'codex' as const,
          ...code,
        }
      : {
          reason: 'reconnect_required',
          message: why
            ? `The job waits for a new Codex session: the previous one ended because ${endedWords(why.readiness, why.retirement, provider)}. A new session needs a ChatGPT sign-in.`
            : 'The job waits for Codex to be reconnected to ChatGPT before it can start.',
          nextAction: 'Open the Subscriptions page of this installation and sign in with ChatGPT again; the job then starts on its own.',
          provider: 'codex' as const,
          ...code,
        };
  }
  return action === 'sign-in'
    ? {
        reason: 'sign_in_required',
        message: 'The job waits for a Claude subscription sign-in before it can start.',
        nextAction: 'Open the Subscriptions page of this installation and sign in to Claude; the job then starts on its own.',
        ...code,
      }
    : {
        reason: 'reconnect_required',
        // The specific reason: which retirement, or which state, ended the environment.
        message: why
          ? `The job waits for a new Claude session: the previous one ended because ${endedWords(why.readiness, why.retirement)}. A new session needs a sign-in.`
          : 'The job waits for the Claude subscription to be reconnected before it can start.',
        nextAction: 'Open the Subscriptions page of this installation and sign in to Claude again; the job then starts on its own.',
        ...code,
      };
}

/**
 * The issue comment for a parked job, or none. A comment only ever asks for the one thing a
 * person must do, a Claude sign-in, in one sentence with the console link (#176): a new
 * environment always needs one, since the login never leaves its VM (native/retirement.ts). A
 * wait that ends by itself (a startup, a heartbeat gap, an unreadable auth probe) posts nothing
 * at park: the job starts on its own, and should that wait turn into one for a sign-in (the
 * session is sealed, the login lapses), native/waiting-notice.ts posts this comment then, once.
 */
export function waitingComment(link: string, reason?: NativeReadiness, retirement?: string, provider: NativeProvider = 'claude', logins?: readonly NativeProvider[]): string | undefined {
  const action = reason === undefined ? 'sign-in' : readinessAction(reason);
  // A please-act comment (#173): one sentence, what to do, the console link.
  if (action === 'wait' || action === 'none') return undefined;
  // A job on both subscriptions: a new session needs both logins; a lapsed login only its own.
  if (logins?.includes('claude') && logins.includes('codex') && (action === 'reconnect' || reason === undefined || reason === 'not-connected')) {
    if (action === 'reconnect') return `This job uses your Claude and ChatGPT subscriptions, and the previous session ended (${endedWords(reason!, retirement)}): [sign in to both from Updraft](${link}) and it starts on its own.`;
    return `This job uses your Claude and ChatGPT subscriptions: [sign in to both from Updraft](${link}) and it starts on its own.`;
  }
  if (provider === 'codex') {
    if (action === 'reconnect') return `Codex needs you to sign in with ChatGPT again because the previous Codex session ended (${endedWords(reason!, retirement, provider)}): [sign in from Updraft](${link}) and this job starts on its own.`;
    return `Codex needs you to sign in with ChatGPT before this job can start: [sign in from Updraft](${link}) and it starts on its own.`;
  }
  if (action === 'reconnect') return `Claude needs you to sign in again because the previous Claude session ended (${endedWords(reason!, retirement)}): [sign in from Updraft](${link}) and this job starts on its own.`;
  return `Claude needs you to sign in before this job can start: [sign in from Updraft](${link}) and it starts on its own.`;
}


export interface LaunchDeps {
  stopJob?: (job: Job, returnedMicrovmId?: string) => Promise<unknown>;
  native?: NativeLaunch;
  resolveNative?(installationId: number): Promise<NativeLaunch | undefined>;
  /** The installation's Codex session (ChatGPT plan, #125). Absent: no Codex subscription routing. */
  resolveCodex?(installationId: number): Promise<NativeLaunch | undefined>;
  /** A job already parked for this delivery on the provider's wait (Claude when absent). */
  parkedClaude?(request: LaunchRequest, provider?: NativeProvider): Promise<string | undefined>;
  /**
   * Parks a job for a sign-in. `provider`: the login it waits for (the words); `logins`: on a
   * shared session, every login the job runs on; it is then parked on the shared session's waits.
   */
  waitForClaude?(request: LaunchRequest, repository: string, repositoryId: number, issue: number, reason?: NativeReadiness, retirement?: string, provider?: NativeProvider, logins?: NativeProvider[]): Promise<string>;
  store: Store;
  settings: LaunchSettings;
  /** The published image version; null while jobs are off (no image built yet). */
  imageVersion: () => Promise<string | null>;
  putEvent: (key: string, body: string) => Promise<void>;
  runMicrovm: (input: RunMicrovmInput) => Promise<{ microvmId?: string }>;
  /** The stack's default quotas; a tenant's `limits` override them. */
  quotas: Quotas;
  /** Absent: never engaged. */
  killSwitch?: KillSwitch;
  /** Reads the keys of a version published before dispatch rules recorded them (key-needs.ts). Absent: such a version is refused. */
  bundleKeys?: BundleKeys;
  /** Posts the over-quota comment on the issue (once a day per issue). Its failure is only logged. */
  notifyThrottled?: (input: ThrottleNotice) => Promise<void>;
  /** A fresh delivery refused for a missing agent key: one please-act comment (jobs/notices.ts, #173). */
  notifyRefused?: (notice: RefusalNotice) => Promise<void>;
  /**
   * The admission queue (jobs/queue.ts): a fresh delivery that finds the tenant's or the platform's
   * concurrency taken (or earlier work of the tenant waiting) is kept there and started later,
   * rather than refused. Absent: such a delivery is throttled, as before.
   */
  queue?: import('./queue.js').AdmissionQueue;
  /** Records each launched job on its issue's workflow (workflows/recorder.ts). Best effort. */
  workflows?: import('../workflows/recorder.js').WorkflowRecorder;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
  /** Retry pause for recording the microVM on the job. */
  retryDelayMs?: number;
  /** How long a coalesced event waits for the launch covering it, and how often it looks (tests shorten them). */
  coalesceConfirmMs?: number;
  coalescePollMs?: number;
}

/** Whether two ordered login lists are the same subscriptions. */
const sameLogins = (a: readonly NativeProvider[], b: readonly NativeProvider[]) => a.length === b.length && a.every((l, i) => l === b[i]);
/** The logins of a queue entry from before the shared session: its route's one provider, or none on API keys. */
const loginsOfRoute = (route: string): NativeProvider[] => (route === 'standard' ? [] : [providerOfWorker(route)]);

export interface LaunchRequest {
  /** Server-owned workflow provenance, used by durable recovery after job retention expires. */
  workflowIssue?: number;
  /** A team run's job (team-runs/team-runs.ts): its commit, its identity and its private copy of a published config. */
  teamRun?: { baseSha: string; identity: TeamRunIdentity; configVersion: number; configYaml: string;
    /** The published workflow's trigger label, which its dispatch rules are checked against (the delivery carries the team run label). */
    triggerLabel: string;
    /** Every key the pinned workflow can need (its team's and its reviewer's). */
    agentKeys: string[];
    /** The keys among them that only its reviewer needs, never the team: a refusal says whose they are. */
    reviewerKeys?: string[];
    /** Every agent that workflow can run, as coder or reviewer: whose concurrency limits the job counts against. */
    agents: string[] };
  installationId: number;
  deliveryId: string;
  /** The X-GitHub-Event header. Absent: `issues`. */
  eventName?: string;
  /** The platform App's own login (`<slug>[bot]`): its reviews and pushes start nothing. */
  appBot?: string;
  /** The webhook body exactly as GitHub sent it (the job reads it as its event). */
  body: string;
  /** A retry from the console (jobs/retry.ts): the job requeues the event's failed jobs in the shared state before it runs. */
  retry?: boolean;
  /**
   * For a console retry (jobs/retry.ts) or a queued entry's admission (jobs/queue.ts) only: the job
   * was started from the console, by this member, through a label the App applied, as the launcher
   * found when it first saw the delivery. A webhook delivery never carries it: the launcher finds
   * that out itself, from the console start the delivery takes (consoleStarter).
   */
  onBehalfOf?: OnBehalfOf;
  retryRuntime?: { workerId?: string; logins?: NativeProvider[]; resumeOf?: string };
  resumeClaude?: boolean;
  /**
   * Admitted from the queue (jobs/queue.ts), under its stable `jobId`: never queued again (a
   * capacity wait answers `capacity_wait`), and refused when the execution route chosen at
   * enqueue (`standard`, or the subscription worker's id) is no longer the one that applies.
   */
  /** An admitted queue entry: the route and the logins it was queued for (absent: its route's provider). */
  queued?: { route: string; logins?: NativeProvider[] };
  /** A parked sign-in wait resuming: the logins it waited for. */
  resumeLogins?: NativeProvider[];
  /**
   * The id the job is to have (newJobId), for a caller that must record it before the launch, to
   * find the job again if it never hears how the launch ended. Absent: the launcher chooses.
   */
  jobId?: string;
  payload: {
    action?: unknown;
    repository?: { id?: unknown; full_name?: unknown };
    label?: { name?: unknown };
    sender?: { login?: unknown };
    issue?: { number?: unknown };
    pull_request?: { number?: unknown; head?: { ref?: unknown } };
    review?: { state?: unknown };
    check_suite?: { head_branch?: unknown; pull_requests?: unknown };
  };
}

/** The subscription worker as a refused team run found it: which state refused it, and whose move it is. */
export interface SubscriptionState {
  provider: NativeProvider;
  /** The worker's or its login's state; absent when the worker is fine and only busy. */
  readiness?: NativeReadiness;
  /** Why a session that is over was ended. */
  retirement?: string;
  /** `wait`: nobody's, send the request again later. `sign-in`, `reconnect`: an owner's, at `fixUrl`. */
  ownerAction: 'sign-in' | 'reconnect' | 'wait';
  /** The job that has the worker's one place, running or about to, when that is a team run's job too. */
  activeJobId?: string;
  /** With `sign-in` or `reconnect`: how many new sessions (each serves many jobs) may still start this UTC day. */
  sessionsRemaining?: number;
}

export interface LaunchResult {
  status: number;
  disposition: string;
  jobId?: string;
  /** Why it started nothing, as a code (dispatch.ts DispatchRefusalCode, or the quota limit). */
  reason?: string;
  /** The same for people (no secret, no AWS message). */
  message?: string;
  /** capacity_wait: the named limits the job counts against now, and the version they were read from. */
  holds?: string[];
  configVersion?: number;
  /** The paused issue or PR, directly usable with resume_workflow. */
  workflowId?: string;
  /** The exact pause observed at refusal, safe to pass back on a delayed resume. */
  pause?: { jobId: string; at: number; subject: number };
  /** A team run's job refused for a subscription sign-in: the console page where an owner reconnects it. */
  fixUrl?: string;
  /** A team run's job refused for its subscription worker: the worker's state then. */
  subscription?: SubscriptionState;
  /** launch_failed: the error's class. */
  errorClass?: string;
  /** coalesced: the job of the same pull request this event was folded into. */
  coveredBy?: string;
  /** A subscription wait (native_waiting_*) on Codex's session (#125). Absent: Claude's, as before. */
  provider?: 'codex';
}

// A GitHub delivery id is a GUID; it becomes part of an S3 key, so nothing else is accepted.
const DELIVERY_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const JOB_ID = /^job_[A-Za-z0-9_-]{16}$/;

/** A new job's id: what the launcher gives a job, and what a caller that chooses it must give. */
export const newJobId = () => `job_${randomBytes(12).toString('base64url')}`;

/** Whose credential a team run's refusal is about: its reviewer is the workflow's, whatever the team runs. */
const neededBy = (teamRun: LaunchRequest['teamRun'], keys: string[]) =>
  teamRun && keys.every((k) => teamRun.reviewerKeys?.includes(k)) ? "this team's reviewer" : 'this team';

/** A team run's read of a subscription that failed: that job's refusal, never its request's failure. */
class SubscriptionReadError extends Error {
  constructor(message: string, readonly provider: NativeProvider) { super(message); }
}

/** A binding whose every read before admission fails as a SubscriptionReadError. */
function readsGuarded(b: NativeLaunch, provider: NativeProvider): NativeLaunch {
  const guard = <T>(read: (() => Promise<T>) | undefined) => read && (() => guardedRead(read, provider));
  const [enabled, mode, workerMode, ready, readiness, teamRuns] = [guard(b.enabled), guard(b.mode), guard(b.workerMode), guard(b.ready), guard(b.readiness), guard(b.teamRuns)];
  return { ...b, secret: () => guardedRead(b.secret, provider),
    ...(enabled ? { enabled } : {}), ...(mode ? { mode } : {}), ...(workerMode ? { workerMode } : {}),
    ...(ready ? { ready } : {}), ...(readiness ? { readiness } : {}), ...(teamRuns ? { teamRuns } : {}) };
}
async function guardedRead<T>(read: () => Promise<T>, provider: NativeProvider): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw new SubscriptionReadError((err as Error)?.name ?? 'error', provider);
  }
}

export function createLauncher(deps: LaunchDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const s = deps.settings;
  const killSwitch = deps.killSwitch ?? OFF_SWITCH;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /**
   * A pull request's lease: taken (`held`, this job launches), or another event's job holds it and
   * is confirmed launched (`covered`: its run starts after the lease and sees this event), or that
   * was not confirmed in time (`unconfirmed`). A holder whose launch fails gives the lease back,
   * and this event takes it then, so it is never acknowledged for a job that does not exist.
   */
  async function takeOrJoin(installationId: number, lease: string, jobId: string, onHolder?: (holderJobId: string) => void): Promise<'held' | 'covered' | 'unconfirmed'> {
    const pollMs = deps.coalescePollMs ?? COALESCE_POLL_MS;
    const attempts = Math.max(1, Math.ceil((deps.coalesceConfirmMs ?? COALESCE_CONFIRM_MS) / pollMs));
    for (let attempt = 0; attempt <= attempts; attempt++) {
      if (attempt > 0) await sleep(pollMs);
      if (await deps.store.claimDelivery(installationId, lease, now() + PR_COALESCE_MS, jobId)) return 'held';
      const claim = await deps.store.getDeliveryClaim(installationId, lease);
      if (!claim) continue; // given back (a failed launch) or just expired: take it next time round
      const holder = await deps.store.getJob(claim.jobId);
      if (holder && holder.status !== 'finished' && (holder.microvmId !== undefined || holder.startedAt !== undefined || holder.native !== undefined)) {
        onHolder?.(holder.jobId);
        return 'covered';
      }
    }
    return 'unconfirmed';
  }

  /**
   * Who a label the App applied was applied for: an `issues.labeled` delivery whose sender is the
   * App's bot, for which the console recorded a start (flows/github.ts, startIssue) that this
   * delivery takes. A console retry carries its job's own. undefined for any other delivery, which
   * dispatch then judges by its sender as GitHub sent it (the bot is never an allowed actor).
   */
  async function consoleStarter(req: LaunchRequest): Promise<OnBehalfOf | undefined> {
    const raw = req.payload.sender?.login;
    if (req.payload.action !== 'labeled' || typeof raw !== 'string' || !req.appBot || raw.toLowerCase() !== req.appBot.toLowerCase()) return undefined;
    if (req.onBehalfOf) return req.onBehalfOf.via.toLowerCase() === raw.toLowerCase() ? { actor: req.onBehalfOf.actor, via: raw } : undefined;
    const repositoryId = req.payload.repository?.id, issue = req.payload.issue?.number, label = req.payload.label?.name;
    if (!Number.isSafeInteger(repositoryId) || !Number.isSafeInteger(issue) || typeof label !== 'string') return undefined;
    const start = await deps.store.takeConsoleStart(req.installationId, repositoryId as number, issue as number, label, req.deliveryId, (deps.now ?? Date.now)());
    return start ? { actor: start.requestedBy, via: raw } : undefined;
  }

  async function launch(req: LaunchRequest): Promise<LaunchResult> {
    const skip = (disposition: string, why: { reason?: string; message?: string } = {}): LaunchResult => ({ status: 200, disposition, ...why });
    if (!DELIVERY_ID.test(req.deliveryId)) return { status: 400, disposition: 'bad_delivery_id' };
    if (req.jobId !== undefined && !JOB_ID.test(req.jobId)) return { status: 400, disposition: 'bad_job_id' };
    const eventName = req.eventName ?? 'issues';
    const isIssue = eventName === 'issues';
    const teamRun = req.teamRun;
    if (teamRun && !/^[a-f0-9]{40}$/.test(teamRun.baseSha)) {
      return { status: 400, disposition: 'invalid_base_sha' };
    }
    if (teamRun ? (!isIssue || req.payload.label?.name !== TEAM_RUN_LABEL || !req.jobId)
      : isTeamRunLabel(req.payload.label?.name)) return skip('not_dispatched');
    if (isIssue ? !Number.isInteger(req.payload.issue?.number) : !Object.hasOwn(PULL_REQUEST_ACTIONS, eventName)) return skip('ignored');
    // A trigger label the App applied at a member's request from the console counts as theirs:
    // GitHub records the App's bot as its actor, and the console start says who asked.
    const onBehalfOf = isIssue && !teamRun ? await consoleStarter(req) : undefined;
    const sender = onBehalfOf?.actor ?? req.payload.sender?.login;

    // Strongly consistent, both: a delivery right after a publish sees the new active config (not
    // "no_config"), and one right after a republish or a suspend does not start a job under the
    // config or the status it replaced.
    const tenant = await deps.store.getTenant(req.installationId, { consistent: true });
    if (!tenant) return skip('no_tenant');
    // A pull request action that leads to no work (opened, labeled, ...): before any more reads.
    if (!isIssue && (typeof req.payload.action !== 'string' || !PULL_REQUEST_ACTIONS[eventName]!.includes(req.payload.action))) return skip('ignored');
    if (tenant.status !== 'active') return skip('tenant_inactive');
    const configVersion = teamRun?.configVersion ?? tenant.activeConfigVersion;
    if (configVersion === undefined) return skip('no_config');
    const config = await deps.store.getConfigVersion(req.installationId, configVersion, { consistent: true });
    // How many jobs run at once is the installation's setting now, not part of what a pinned run is:
    // a team run pinned to an earlier version follows the active one's limits.
    const active = configVersion === tenant.activeConfigVersion ? config
      : tenant.activeConfigVersion !== undefined ? await deps.store.getConfigVersion(req.installationId, tenant.activeConfigVersion, { consistent: true }) : null;
    const concurrency = active?.dispatch?.concurrency;
    // What the job is for: an issue (its label) or a pull request (its review loop).
    // `unscoped`: the workflow, and so its keys, is not known here (a pull request job): nothing is
    // checked, and the job is recorded without keys, so the broker hands it every key (broker.ts,
    // jobAgentKeys). `unchecked`: a close, which runs no agent of its own, is never refused for a
    // key; it is still handed its workflow's keys, as run-event may find review work to do in it.
    let decision: { repository: string; repositoryId: number; keys: string[] | null; agents: string[]; unscoped?: true; unchecked?: true; label?: string; issue?: number; pullRequest?: number };
    // A team run's job runs on API keys (docs/team-runs.md), except Claude's and Codex's when their own
    // key is not set: then its workflow's own routing to that subscription decides, as it does for the
    // workflow's label. Read only for a job that needs it, so one never holds up another provider's.
    const subscriptionKeys = (['claude', 'codex'] as const).map((p) => providerKeys(p).apiKey);
    const setKeys = teamRun?.agentKeys.some((k) => subscriptionKeys.some((s) => s === k))
      ? new Set((await deps.store.listAgentKeyMeta(req.installationId)).map((k) => k.name)) : new Set<string>();
    const mayUse = (p: NativeProvider) => !teamRun || (teamRun.agentKeys.includes(providerKeys(p).apiKey) && !setKeys.has(providerKeys(p).apiKey));
    const resolveClaude = async () => deps.native?.route.installationId === req.installationId ? deps.native : await deps.resolveNative?.(req.installationId);
    const resolved = !mayUse('claude') ? undefined : teamRun ? await guardedRead(resolveClaude, 'claude') : await resolveClaude();
    const binding = teamRun && resolved ? readsGuarded(resolved, 'claude') : resolved;
    const mode = await binding?.mode?.();
    const triggers = binding ? (mode?.triggers ?? legacyNativeTriggers(binding.route)) : [];
    // Codex on a ChatGPT plan (#125): its own session and its own explicit triggers, never legacy ones.
    // A failure to read Codex's routing never holds up Claude work, nor a workflow that cannot be
    // Codex's: it is logged, and only a delivery that could be Codex's fails, retryably (below).
    // Codex work never falls back to an API key.
    let codexBinding: NativeLaunch | undefined;
    let codexMode: NativeMode | undefined;
    let codexFailure: unknown;
    if (deps.resolveCodex && mayUse('codex')) {
      const resolveCodex = () => deps.resolveCodex!(req.installationId);
      try {
        const found = teamRun ? await guardedRead(resolveCodex, 'codex') : await resolveCodex();
        codexBinding = teamRun && found ? readsGuarded(found, 'codex') : found;
        codexMode = await codexBinding?.mode?.();
      } catch (err) {
        codexFailure = err;
        codexBinding = undefined;
        codexMode = undefined;
        log({ delivery: req.deliveryId, installationId: req.installationId, warning: 'codex routing unavailable', name: (err as Error)?.name ?? 'error' });
      }
    }
    // A pick for team runs only routes no ordinary job, nor says an ordinary pull request may be Codex's.
    const codexTriggers = (codexMode?.triggers ?? []).filter((t) => teamRun || !t.teamRunsOnly);
    let workerId = req.retryRuntime?.workerId;
    // The logins pinned work keeps: its origin's (a console retry's job, a pull request's opener).
    let pinnedLogins: NativeProvider[] | undefined = req.retryRuntime?.logins ? orderLogins(req.retryRuntime.logins) : undefined;
    let workflowIssue = req.workflowIssue;
    if (isIssue) {
      const d = decideDispatch(config?.dispatch, {
        repositoryFullName: req.payload.repository?.full_name,
        repositoryId: req.payload.repository?.id,
        // A team run is checked as its workflow's own trigger would be: same repository, actor and pause rules.
        label: teamRun ? teamRun.triggerLabel : req.payload.label?.name,
        sender,
      });
      if (!d.start) {
        log({ delivery: req.deliveryId, installationId: req.installationId, ignored: d.reason });
        return skip('not_dispatched', { reason: d.code, message: d.reason });
      }
      decision = { repository: d.repository, repositoryId: d.repositoryId, keys: teamRun ? teamRun.agentKeys : d.keys, agents: teamRun ? teamRun.agents : d.agents ?? [], label: d.label, issue: req.payload.issue!.number as number };
    } else {
      const subject = pullRequestOfPayload(eventName, req.payload);
      const event = {
        eventName,
        action: req.payload.action,
        repositoryFullName: req.payload.repository?.full_name,
        repositoryId: req.payload.repository?.id,
        sender: req.payload.sender?.login,
        number: subject.number,
        headRef: subject.headRef,
        reviewState: req.payload.review?.state,
      };
      let d = decidePullRequestDispatch(config?.dispatch, event, req.appBot ? { appBot: req.appBot } : {});
      // A check suite with ciFix off: still a job when the pull request's loop waits on its head
      // (#197) and no job of its workflow is running or queued (#199). One read of its workflow, only then.
      if (!d.start && d.code === 'loop_off' && eventName === 'check_suite' && deps.workflows && typeof event.repositoryId === 'number' && typeof event.number === 'number' &&
        await Promise.resolve().then(() => deps.workflows!.loopWaitsOnHead(req.installationId, event.repositoryId as number, event.number as number)).catch(() => false)) {
        d = decidePullRequestDispatch(config?.dispatch, event, { ...(req.appBot ? { appBot: req.appBot } : {}), loopWaitsOnHead: true });
      }
      if (!d.start) {
        if (d.code === 'event_not_accepted') return skip('ignored');
        log({ delivery: req.deliveryId, installationId: req.installationId, ignored: d.reason });
        return skip('not_dispatched', { reason: d.code, message: d.reason });
      }
      // The workflow that started the pull request: the label of the job that opened it (its finish
      // recorded this pull request), or of an earlier job of this pull request's loop (which carries
      // that label on), while one is kept. Only an exact match: one issue can have several pull
      // requests, from different workflows. Its keys are the ones checked (never for a close, which
      // runs no agent of its own) and handed to the job; a pull request whose origin is not known
      // here is checked by the job itself (run-event fails without the key, and says so on the job),
      // and handed every key.
      let keys: string[] | null = [];
      let known = false;
      let label: string | undefined;
      /** `label`, when it still names the workflow the job will follow: whose agents' limits it counts against. */
      let workflowLabel: string | undefined;
      {
        const recent = await deps.store.listRecentJobs(req.installationId, ORIGIN_LOOKUP_JOBS);
        const sameRepo = (j: { repository: string }) => j.repository.toLowerCase() === d.repository.toLowerCase();
        const origin = recent.find((j) => sameRepo(j) && typeof j.label === 'string' && (j.detail?.prNumber === d.pullRequest || j.pullRequest === d.pullRequest));
        const originJob = origin ? await deps.store.getJob(origin.jobId) : null;
        // A failed read is retryable; a missing record is unknown, never evidence of API origin.
        // With Codex's routing unreadable, an unknown origin could be Codex's: fail, retryably.
        if (!originJob && codexFailure !== undefined) throw codexFailure;
        if (!originJob && (mode?.all || mode?.triggers !== undefined || triggers.some((t) => sameNativeRepository(t, d)) || codexTriggers.some((t) => sameNativeRepository(t, d)))) {
          return skip('not_dispatched', { reason: 'native_workflow_unknown', message: 'No kept job identifies this pull request runtime' });
        }
        if (originJob?.native) pinnedLogins = jobLogins(originJob.native);
        workerId = originJob?.native?.workerId ?? workerId;
        workflowIssue = await deps.workflows?.issueOfPullRequest(req.installationId, d.repositoryId, d.pullRequest) ?? originJob?.workflowIssue ?? originJob?.issue ?? workflowIssue;
        if (origin?.label) {
          label = origin.label;
          // Only under the version active now, which this job runs: a republish may have changed
          // the workflow's agent, or moved its label to another workflow, and then nothing here
          // names the workflow; the runner follows the one stored for the pull request, and checks
          // its key itself. Under the same version: the keys that job was started with (two
          // workflows can share a label, for different actors), or, once its record is gone (it is
          // kept a week past its run), the label's when the label names one workflow's.
          if (origin.configVersion === tenant.activeConfigVersion) {
            const lower = origin.label.toLowerCase();
            // A revision, CI fix or close inherits its origin's keys: the origin's workflow,
            // reviewer included. A close is not checked for them: it runs no agent of its own, but
            // run-event polls the pull request again, and a review or revision it finds to do
            // runs in the close's job. An origin recorded without them (launched before they were
            // recorded, or itself unscoped) says nothing, and neither does a label two workflows share.
            const inherited = originJob ? originJob.agentKeys : Object.hasOwn(d.keysByLabel, lower) ? d.keysByLabel[lower] ?? undefined : undefined;
            if (inherited) {
              keys = inherited;
              known = true;
              // Not on the label alone: a loop job carries its origin's label into versions where
              // it names another workflow, and only a job that was scoped says it does not here.
              if (originJob) workflowLabel = label;
            }
          }
        } else {
          log({ delivery: req.deliveryId, installationId: req.installationId, note: `no kept job names the workflow of pull request #${d.pullRequest}: its keys are left to the job` });
        }
      }
      decision = { repository: d.repository, repositoryId: d.repositoryId, keys, agents: pullRequestAgents(active?.dispatch, d.repository, workflowLabel), ...(known ? {} : { unscoped: true as const }), ...(d.closing ? { unchecked: true as const } : {}), pullRequest: d.pullRequest, ...(label ? { label } : {}) };
    }
    // The issue or pull request the job is for: refusals and over-quota comments name it.
    const number = (decision.issue ?? decision.pullRequest)!;
    const pause = await workflowPause(deps.store, { installationId: req.installationId, repositoryId: decision.repositoryId,
      issue: decision.issue, pullRequest: decision.pullRequest, workflowIssue,
      resumeOf: req.retry ? req.retryRuntime?.resumeOf : undefined });
    if (pause) {
      // A PR can be held by its parent issue. Name the subject that actually blocked admission.
      const workflowId = `${decision.repositoryId}-${pause.subject === decision.pullRequest ? 'p' : 'i'}${pause.subject}`;
      return {
        status: 200, disposition: 'not_dispatched', reason: 'workflow_paused', workflowId,
        pause: { jobId: pause.jobId, at: pause.at, subject: pause.subject },
        message: `An owner stopped work on #${number} (at ${new Date(pause.at).toISOString()}), which pauses it for every job. `
          + `To continue, an owner resumes workflow ${workflowId} in the console or calls resume_workflow with installation_id=${req.installationId} and workflow_id="${workflowId}", passing the returned pause object unchanged. `
          + (teamRun ? 'Then send the same team-run request again.' : 'An owner can also explicitly retry the stopped job.'),
      };
    }

    // Work pinned to a Codex-only session (started before sessions held both logins) moves to the
    // installation's shared session: the same ChatGPT subscription, never an API key.
    if (parseManagedWorkerId(workerId)?.provider === 'codex') {
      workerId = managedWorkerId(req.installationId);
      pinnedLogins = ['codex'];
    }
    const pinnedHas = (login: NativeProvider) => workerId !== undefined && (pinnedLogins ?? [providerOfWorker(workerId)]).includes(login);
    // Pinned to Codex while its routing could not be read: retry, never reroute.
    if (codexFailure !== undefined && pinnedHas('codex')) throw codexFailure;
    // The keys this delivery's workflow needs. A version published before keys were recorded has
    // them read from its bundle (bundleKeys) here, before the route is chosen, so that a legacy
    // workflow routes on what it really runs, as a newer one does, rather than fall to an API key.
    // The same keys are checked and handed to the job below.
    let workflowKeys = decision.keys;
    if (workflowKeys === null && isIssue) {
      workflowKeys = deps.bundleKeys
        ? await deps.bundleKeys.forEvent(req.installationId, configVersion, {
            repositoryFullName: req.payload.repository?.full_name,
            repositoryId: req.payload.repository?.id,
            label: req.payload.label?.name,
            sender,
          })
        : null;
    }
    // Each subscription decides on its own (docs/shared-subscription-worker.md): Claude's takes a
    // delivery its routing chooses (claudeTakes), Codex's one on a trigger the owner chose for the
    // ChatGPT plan; a job either takes runs on the installation's shared session, on the logins
    // that took it. Pinned work (a pull request's origin, a console retry) keeps its origin's
    // worker and logins. With Codex's routing unreadable, a workflow that needs Codex's key may be
    // a ChatGPT-plan trigger: it fails retryably rather than run Codex on an API key.
    const issueWork = isIssue && !req.retryRuntime;
    if (codexFailure !== undefined && issueWork && workflowKeys?.includes('CODEX_API_KEY')) throw codexFailure;
    const selected = issueWork && claudeTakes(mode, binding ? legacyNativeTriggers(binding.route) : [], decision, workflowKeys);
    const claudeWanted = !!binding && (workerId !== undefined ? workerId === binding.route.workerId && pinnedHas('claude') : selected);
    const claudeNative = claudeWanted && (mode?.enabled ?? await binding!.enabled?.() ?? true) ? binding : undefined;
    const codexWanted = !!codexBinding && (workerId !== undefined
      ? workerId === codexBinding.route.workerId && pinnedHas('codex')
      : issueWork && !!workflowKeys?.includes('CODEX_API_KEY') && codexTriggers.some((t) => sameNativeTrigger(t, decision)));
    const codexNative = codexWanted && (codexMode?.enabled ?? await codexBinding!.enabled?.() ?? false) ? codexBinding : undefined;
    // Both logins of one job are on one worker; a pinned operator worker holds Claude's only.
    if (claudeNative && codexNative && claudeNative.route.workerId !== codexNative.route.workerId) {
      return skip('not_dispatched', { reason: 'native_worker_unavailable', message: 'This workflow uses both subscriptions, and they are on different workers. It is not run on an API key.' });
    }
    const logins = orderLogins([...(claudeNative ? ['claude'] : []), ...(codexNative ? ['codex'] : [])]);
    const native = claudeNative ?? codexNative;
    const nativeMode = claudeNative ? mode : codexNative ? codexMode : undefined;
    // The worker's own routing version fences the enqueue (a restart or seal moves it on).
    const workerMode = native ? (claudeNative ? mode : await native.workerMode?.() ?? nativeMode) : undefined;
    // Words: the login the job waits for, else its first.
    let provider: NativeProvider = logins[0] ?? native?.provider ?? providerOfWorker(native?.route.workerId);
    let named = providerKeys(provider).name;
    // Queued work keeps the route it was queued for: a change of routing (subscription mode
    // turned on or off, another worker) refuses it, never silently moves it to API keys or back.
    // A Codex-only session's queue moved to the shared session with it.
    const queuedRoute = req.queued && parseManagedWorkerId(req.queued.route)?.provider === 'codex' ? managedWorkerId(req.installationId) : req.queued?.route;
    if (req.queued && queuedRoute !== (native?.route.workerId ?? 'standard')) {
      return skip('not_dispatched', { reason: 'route_changed', message: 'The execution route for this workflow changed while the job was queued (Claude or Codex subscription, or API key)' });
    }
    // One worker now holds both logins, so the route alone no longer says how a job is billed: it
    // keeps the exact subscriptions it was queued or parked for. Never one of them moved to an API
    // key, nor an API-key agent moved onto a subscription.
    if (req.queued && !sameLogins(orderLogins(req.queued.logins ?? loginsOfRoute(req.queued.route)), logins)) {
      return skip('not_dispatched', { reason: 'route_changed', message: 'The subscriptions this workflow runs on changed while the job was queued (Claude or ChatGPT plan, or API key)' });
    }
    if (req.resumeLogins && !sameLogins(orderLogins(req.resumeLogins), logins)) {
      return skip('not_dispatched', { reason: 'route_changed', message: 'The subscriptions this workflow runs on changed while the job waited for a sign-in (Claude or ChatGPT plan, or API key)' });
    }
    if (req.resumeClaude && !native) return skip('not_dispatched', { reason: 'native_mode_disabled', message: 'This workflow no longer uses subscription routing' });
    // Pinned work runs on every login its origin did, or not at all: never one of them on an API key.
    if (workerId && (!native || (pinnedHas('claude') && !claudeNative) || (pinnedHas('codex') && !codexNative))) {
      return skip('not_dispatched', { reason: 'native_mode_disabled', message: 'The subscription worker is disabled; reconnect it to continue this job' });
    }
    // A Codex route on an image that cannot hold it (never verified, or rolled back): the owner
    // chose the ChatGPT plan, so it is never moved to the API key, and nor is the rest of the job.
    // It waits, and the issue is told once why (jobs/notices.ts). Nothing is reserved or started.
    const unavailable = claudeNative?.unavailable ?? codexNative?.unavailable;
    if (unavailable) {
      const message = unavailable;
      log({ delivery: req.deliveryId, installationId: req.installationId, nativeDispatch: 'refuse', provider: codexNative?.unavailable ? 'codex' : provider, reason: 'image_unsupported' });
      if (teamRun) {
        // Its own reason, as a harness retries `native_worker_unavailable`: only a deployment changes this.
        await deps.store
          .recordRefusal(req.installationId, { at: new Date(now()).toISOString(), deliveryId: req.deliveryId, repository: decision.repository, issue: number, reason: message })
          .catch((err: unknown) => log({ delivery: req.deliveryId, warning: `could not record the refusal: ${(err as Error)?.name}` }));
        return skip('not_dispatched', { reason: 'worker_image_unsupported', message });
      }
      if (!req.queued && !req.retry && !req.retryRuntime && deps.notifyRefused) {
        await deps.notifyRefused({ installationId: req.installationId, repository: decision.repository, repositoryId: decision.repositoryId, number: (decision.issue ?? decision.pullRequest)!,
          pullRequest: !isIssue, message, missing: [], configVersion, kind: 'codex_unsupported' })
          .catch((err: unknown) => log({ delivery: req.deliveryId, installationId: req.installationId, warning: `could not comment on the refusal: ${(err as Error)?.name ?? 'error'}` }));
      }
      return skip('not_dispatched', { reason: 'native_worker_unavailable', message });
    }
    const imageVersion = native?.route.imageVersion ?? await deps.imageVersion();
    if (!imageVersion) return skip('jobs_off');
    if (await killSwitch.engaged()) {
      log({ delivery: req.deliveryId, installationId: req.installationId, ignored: 'the kill switch is on' });
      // Told apart: an operator's decision, or a switch that could not be read just now (which counts as on).
      const unreadable = await killSwitch.state?.() === 'unreadable';
      return skip('kill_switch', unreadable
        ? { reason: 'kill_switch_unreadable', message: 'Whether Updraft Cloud is paused could not be checked just now, so nothing was started. No one paused it: try again shortly' }
        : { reason: 'kill_switch_on', message: 'Updraft Cloud is paused by its operator: nothing starts until they turn it on again' });
    }

    /** The issue's workflow waits for the sign-in (workflows/recorder.ts); it is blocked if no one signs in. */
    const waitingForSignIn = (jobId: string, action: 'sign-in' | 'reconnect' = 'sign-in', why?: { readiness: NativeReadiness; retirement?: string }, waitProvider: NativeProvider = provider) =>
      deps.workflows?.waiting(
        { installationId: req.installationId, repository: decision.repository, repositoryId: decision.repositoryId, eventName, deliveryId: req.deliveryId, jobId, ...(decision.issue !== undefined ? { issue: decision.issue } : {}), ...(decision.pullRequest !== undefined ? { pullRequest: decision.pullRequest } : {}) },
        signInWait(action, why, waitProvider),
      );
    // A redelivery of a delivery already parked on a sign-in wait answers with that wait. Claude's
    // wait (every shared session's wait too) is looked up exactly as before; Codex's, from a
    // Codex-only session, where Codex is deployed. A shared wait of a Codex-only job is Codex's.
    if (!req.resumeClaude && !req.retry && !teamRun) {
      const sharedWait: NativeProvider = logins.length && !logins.includes('claude') ? 'codex' : 'claude';
      for (const [parkedOn, lookup] of [[binding, 'claude'], [codexBinding, 'codex']] as const) {
        if (!parkedOn || !isManagedWorkerId(parkedOn.route.workerId)) continue;
        const waitProvider = lookup === 'claude' ? sharedWait : lookup;
        const jobId = await (lookup === 'claude' ? deps.parkedClaude?.(req) : deps.parkedClaude?.(req, lookup));
        if (jobId) {
          await waitingForSignIn(jobId, 'sign-in', undefined, waitProvider);
          return { status: 202, disposition: 'not_dispatched', reason: 'native_waiting_for_sign_in', message: `Open the ${providerKeys(waitProvider).name} sign-in request for this delivery`, jobId,
            ...(waitProvider === 'codex' ? { provider: waitProvider } : {}) };
        }
      }
    }
    // A job waits for every login it runs on, and only for those: each is judged on its own (a
    // shared session's Codex login may be signed out while Claude's is connected). The first one
    // not ready is what the job waits for, and what its wait says.
    const judge = async (b: NativeLaunch): Promise<NativeReadiness | undefined> => b.readiness ? b.readiness()
      // A worker that reports no reason keeps the old meaning of not ready: sign-in.
      : b.ready ? (await b.ready() ? 'ready' : 'auth-required') : undefined;
    let readiness: NativeReadiness | undefined;
    let judged = native;
    for (const [login, b] of [['claude', claudeNative], ['codex', codexNative]] as const) {
      if (!b) continue;
      const r = await judge(b);
      if (readiness === undefined || (readiness === 'ready' && r !== undefined && r !== 'ready')) {
        readiness = r;
        if (r !== 'ready') { provider = login; named = providerKeys(login).name; judged = b; }
      }
    }
    // A sealed session says why it was retired: the most specific reason there is (#176).
    const retirement = readiness === 'environment-retiring' && judged?.retirement ? await judged.retirement().catch(() => undefined) : undefined;
    if (native && readiness) {
      // One line per dispatch decision, with no credential or account detail (#144).
      log({ delivery: req.deliveryId, installationId: req.installationId, nativeDispatch: readiness === 'ready' ? 'reuse' : 'wait',
        ...(provider === 'codex' ? { provider } : {}), ...(logins.length > 1 || logins[0] === 'codex' ? { logins } : {}), readiness, ownerAction: readinessAction(readiness), generation: native.route.generation, microvmId: native.route.microvmId, imageVersion: native.route.imageVersion,
        ...(retirement ? { retirementReason: retirement } : {}) });
    }
    // A connected worker may be on an older image, still approved, whose runner the broker refuses to
    // start a team run on: settled before anything is claimed, as its job could never run.
    const support = teamRun && native && (readiness === undefined || readiness === 'ready') ? await native.teamRuns?.() ?? 'unsupported' : 'supported';
    if (teamRun && native && ((readiness && readiness !== 'ready') || support !== 'supported')) {
      // Never parked: a team run's job is started only by sending the request again.
      const action = support === 'reconnect' ? 'reconnect' : readinessAction(readiness ?? 'ready');
      // Not ready: about the login judged so. An image that cannot run team runs: about every login of the job.
      const theirs = (readiness && readiness !== 'ready' ? [provider] : logins).map((p) => providerKeys(p).apiKey);
      const state = { provider, ...(readiness && readiness !== 'ready' ? { readiness } : {}), ...(retirement ? { retirement } : {}) };
      const who = `${neededBy(teamRun, theirs).replace('this', 'This')} runs on the ${named} subscription`;
      if (action === 'wait') return { ...skip('not_dispatched', { reason: 'native_worker_unavailable', message: `${who}, which is not ready yet (${readiness}): send the request again shortly` }),
        subscription: { ...state, ownerAction: 'wait' } };
      const sessionsRemaining = await judged?.sessionsRemaining?.().catch(() => undefined);
      const page = installationPage(s.consoleOrigin, req.installationId);
      // No image to reconnect onto runs team runs. Said as its own reason: the worker itself is connected.
      const unsupported = support === 'unsupported';
      const managed = isManagedWorkerId(native.route.workerId);
      const fixUrl = page && `${page}/${unsupported && !managed ? 'keys' : providerKeys(provider).consolePage}`;
      const at = (where: string) => fixUrl ? `at ${fixUrl}` : `on the ${where} page`;
      const why = support === 'reconnect' ? `whose session is on an older worker image (${native.route.imageVersion}) that does not support team runs`
        : action === 'reconnect' ? `whose session ended because ${endedWords(readiness!, retirement, provider)}`
        : readiness === 'not-connected' ? 'which is not connected' : 'which is signed out';
      const message = !unsupported ? `${who}, ${why}. Reconnect ${named} ${at('Subscriptions')}, then send the request again`
        : `${who}, which is connected, but its worker image (${native.route.imageVersion}) is not verified to run team runs. ` + (managed
          ? `Neither is the deployed image, so reconnecting now would not help: once a deployment has published a verified one, reconnect ${named} ${at('Subscriptions')} and send the request again. Or add ${theirs.join(' and ')} under Agent keys`
          : `Reconnecting would not change that: add ${theirs.join(' and ')} ${at('Agent keys')}, then send the request again`);
      await deps.store
        .recordRefusal(req.installationId, { at: new Date(now()).toISOString(), deliveryId: req.deliveryId, repository: decision.repository, issue: number, reason: message })
        .catch((err: unknown) => log({ delivery: req.deliveryId, warning: `could not record the refusal: ${(err as Error)?.name}` }));
      return { ...skip('not_dispatched', { reason: unsupported ? 'worker_image_unsupported' : action === 'reconnect' ? 'reconnect_required' : 'sign_in_required', message }), ...(fixUrl ? { fixUrl } : {}),
        // No session would run it on an unsupported image, so none is asked for.
        ...(unsupported ? {} : { subscription: { ...state, ownerAction: action === 'reconnect' ? 'reconnect' as const : 'sign-in' as const, ...(sessionsRemaining !== undefined ? { sessionsRemaining } : {}) } }) };
    }
    if (native && readiness && readiness !== 'ready') {
      if (isManagedWorkerId(native.route.workerId) && decision.issue !== undefined && !req.resumeClaude && !req.retry && deps.waitForClaude) {
        // On the shared session (`managed-<id>`), every job parks on its waits, with its logins.
        const shared = native.route.workerId === managedWorkerId(req.installationId) && (logins.length > 1 || logins[0] === 'codex');
        const jobId = shared
          ? await deps.waitForClaude(req, decision.repository, decision.repositoryId, decision.issue, readiness, retirement, provider, logins)
          : provider === 'codex'
            ? await deps.waitForClaude(req, decision.repository, decision.repositoryId, decision.issue, readiness, retirement, provider)
            : await deps.waitForClaude(req, decision.repository, decision.repositoryId, decision.issue, readiness, retirement);
        const action = readinessAction(readiness);
        // A wait only a person can end (a sign-in, a reconnect) is the workflow's too.
        if (action === 'sign-in' || action === 'reconnect') await waitingForSignIn(jobId, action, { readiness, ...(retirement ? { retirement } : {}) });
        // Whose wait it is, explicitly (Claude's results are unchanged): the console and records use it.
        const whose = provider === 'codex' ? { provider: 'codex' as const } : {};
        return action === 'sign-in'
          ? { status: 202, disposition: 'not_dispatched', reason: 'native_waiting_for_sign_in', message: provider === 'codex' ? 'Waiting for Codex to be signed in with ChatGPT' : 'Waiting for Claude subscription sign-in', jobId, ...whose }
          : action === 'reconnect'
            ? { status: 202, disposition: 'not_dispatched', reason: 'native_waiting_for_reconnect', message: `Waiting for ${named} to be reconnected (${readiness})`, jobId, ...whose }
            : { status: 202, disposition: 'not_dispatched', reason: 'native_waiting_for_worker', message: `Waiting for the connected ${named} environment (${readiness})`, jobId, ...whose };
      }
      return skip('not_dispatched', { reason: 'native_worker_unavailable', message: `The ${named} subscription worker is offline or needs sign-in. Reconnect it before retrying this delivery.` });
    }

    // Bring your own key (#64): the agents this trigger's workflows run need their keys set.
    // Refused here, with the reason recorded for the console, rather than failing in a microVM
    // we pay for. Only the matched trigger's keys: a Codex workflow on another label does not
    // hold up this one. A version published before keys were recorded has them read from its
    // bundle (above, before routing); one whose bundle cannot tell is refused, not run without its
    // keys checked.
    let needed = workflowKeys;
    const issueNumber = number;
    const refuse = async (reason: string, detail: Record<string, unknown>) => {
      log({ delivery: req.deliveryId, installationId: req.installationId, repository: decision.repository, refused: 'missing_key', ...detail });
      await deps.store
        .recordRefusal(req.installationId, { at: new Date(now()).toISOString(), deliveryId: req.deliveryId, repository: decision.repository, issue: issueNumber, reason })
        .catch((err: unknown) => log({ delivery: req.deliveryId, warning: `could not record the refusal: ${(err as Error)?.name}` }));
      // A person has to add the key: said once on the issue or pull request. Not for queued work
      // (its own comment says it), a console retry (the person is there) or a team run.
      if (!req.queued && !req.retry && !req.retryRuntime && !teamRun && deps.notifyRefused) {
        await deps
          .notifyRefused({ installationId: req.installationId, repository: decision.repository, repositoryId: decision.repositoryId, number: issueNumber, pullRequest: !isIssue, message: reason, missing: Array.isArray(detail.missing) ? (detail.missing as string[]) : [], configVersion })
          .catch((err: unknown) => log({ delivery: req.deliveryId, installationId: req.installationId, warning: `could not comment on the refusal: ${(err as Error)?.name ?? 'error'}` }));
      }
      return skip('missing_key', { reason: 'missing_key', message: reason });
    };
    if (needed === null) return refuse('Updraft could not tell which agent keys this workflow needs: publish the configuration again', { unknown: true });
    // A key no supported agent uses (a version published by an older release that named an agent
    // since removed): its job would get no key. Refused with what to change.
    // A subscription job never gets its own provider's API key (#186 scoping): Claude's no
    // ANTHROPIC_API_KEY, Codex's no CODEX_API_KEY. Another agent's key stays BYOK.
    // On a shared session, none of the keys of the logins it runs on.
    if (native) needed = needed.filter((k) => !logins.some((login) => providerKeys(login).apiKey === k));
    const supported = new Set<string>(Object.values(SUPPORTED_AGENT_KEY_ENV));
    const unsupported = needed.filter((k) => !supported.has(k));
    if (unsupported.length > 0 && !decision.unchecked) {
      return refuse(`This workflow needs ${unsupported.join(' and ')}, which no agent Updraft Cloud runs uses: choose another agent in the configuration and publish it again`, { unavailable: unsupported });
    }
    if (needed.length > 0 && !decision.unchecked) {
      const set = new Set((await deps.store.listAgentKeyMeta(req.installationId)).map((k) => k.name));
      const missing = needed.filter((k) => !set.has(k));
      if (missing.length > 0) {
        return refuse(`${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set: add ${missing.length > 1 ? 'them' : 'it'} under Agent keys${teamRun ? ` (${neededBy(teamRun, missing)} needs ${missing.length > 1 ? 'them' : 'it'})` : ''}`, { missing });
      }
    }

    const launchedAt = now();
    const durationMs = s.maximumDurationSeconds * 1000;
    // The id its wait would have: a shared session's waits are its worker's (Claude's keys).
    const jobId = req.jobId ?? (isIssue && native && isManagedWorkerId(native.route.workerId)
      ? waitingId(req.installationId, req.deliveryId, providerOfWorker(native.route.workerId))
      : newJobId());
    // Secret retrieval can fail transiently. Do it before claiming a delivery or quota,
    // so a failure leaves the event immediately retryable and owns no capacity.
    const token = native ? nativeJobToken(await native.secret(), jobId) : randomBytes(32).toString('base64url');
    // Short, until the job starts and holds it for its lifetime; released early (by this job only)
    // when it fails.
    if (!(await deps.store.claimDelivery(req.installationId, req.deliveryId, launchedAt + (native ? durationMs : PRELAUNCH_CLAIM_MS), jobId))) return skip('duplicate');
    // A pull request's events within PR_COALESCE_MS of one that started a job are that job's: it
    // reads the pull request as it is once the lease is over. This delivery's claim is given up,
    // so a redelivery after that starts a job of its own.
    const lease = decision.pullRequest !== undefined ? pullRequestLease(decision.repositoryId, decision.pullRequest) : undefined;
    const releaseClaims = async () => {
      await deps.store.releaseDelivery(req.installationId, req.deliveryId, jobId).catch(() => {});
      if (lease) await deps.store.releaseDelivery(req.installationId, lease, jobId).catch(() => {});
    };
    let leaseAt = launchedAt;
    if (lease) {
      let covered: 'held' | 'covered' | 'unconfirmed';
      let holderJobId: string | undefined;
      try {
        covered = await takeOrJoin(req.installationId, lease, jobId, (h) => { holderJobId = h; });
      } catch (err) {
        await deps.store.releaseDelivery(req.installationId, req.deliveryId, jobId).catch(() => {});
        throw err;
      }
      if (covered !== 'held') await deps.store.releaseDelivery(req.installationId, req.deliveryId, jobId).catch(() => {});
      if (covered === 'covered') return { ...skip('coalesced', { message: `a job for pull request #${decision.pullRequest} starts in a few seconds and will see this event` }), ...(holderJobId ? { coveredBy: holderJobId } : {}) };
      if (covered === 'unconfirmed') {
        // Not acknowledged: GitHub shows the delivery failed, and redelivering it tries again.
        log({ delivery: req.deliveryId, installationId: req.installationId, warning: `the job holding pull request #${decision.pullRequest} was not confirmed launched in time` });
        return { status: 503, disposition: 'coalesce_unconfirmed', message: `a launch for pull request #${decision.pullRequest} was under way and not confirmed: redeliver this event` };
      }
      leaseAt = now();
    }
    const notBefore = lease ? leaseAt + PR_COALESCE_MS + 1000 : undefined;

    // The slots are held for the job's lifetime from the start, before its microVM exists: a launch
    // that later fails gives them back, and one that stops partway (its Lambda timed out) keeps
    // them until reconciliation releases the job. Nothing after RunMicrovm has to extend them.
    const quotas = launchQuotas(deps.quotas, tenant.limits, concurrency);
    const limits = { ...agentLimits(concurrency, decision.agents), ...workerLimit(concurrency, native?.route.workerId, Boolean(teamRun)) };
    const holds = Object.keys(limits);
    const day = dayOf(launchedAt);
    const month = monthOf(launchedAt);
    /** The over-quota comment, once a day per issue; never for queued work (its acknowledgement says why). */
    const throttled = async (limit: QuotaLimit | 'queue_full', holders: Record<string, string[]> = {}): Promise<LaunchResult> => {
      const issue = number;
      const first = await deps.store.recordThrottle(req.installationId, month, { repositoryId: decision.repositoryId, issue, day });
      log({ delivery: req.deliveryId, installationId: req.installationId, repository: decision.repository, issue, throttled: limit });
      if (first && !teamRun && !req.queued && deps.notifyThrottled) {
        await deps
          .notifyThrottled({ installationId: req.installationId, repository: decision.repository, repositoryId: decision.repositoryId, issue, limit, quotas, ...(decision.pullRequest !== undefined ? { pullRequest: true } : {}) })
          .catch((err: unknown) => log({ delivery: req.deliveryId, installationId: req.installationId, warning: `could not comment on the issue: ${(err as Error)?.message}` }));
      }
      // The usual refusal of a team run on a subscription: its worker's one place is taken, from the
      // moment a job is admitted, before the worker has picked it up. Not an agent's own limit.
      const taken = teamRun && native ? holders[workerHold(native.route.workerId)] : undefined;
      if (!taken) return skip('throttled', { reason: limit });
      const active = taken[0];
      // A team run's caller is told of other team runs' jobs only.
      const theirs = active !== undefined && Boolean((await deps.store.getJob(active).catch(() => null))?.teamRun);
      return { ...skip('throttled', { reason: limit, message: `The ${logins.map((l) => providerKeys(l).name).join(' and ')} subscription runs one job at a time and is on ${theirs ? active : 'another job'}: send the request again once that finishes` }),
        subscription: { provider, ownerAction: 'wait', ...(theirs ? { activeJobId: active } : {}) } };
    };
    // A fresh delivery of eligible work (not a console retry, a sign-in resume or a team run's job,
    // which keep their own paths) waits in the admission queue rather than being refused for capacity.
    const queue = deps.queue && !teamRun && !req.retry && !req.resumeClaude && !req.retryRuntime && !req.queued ? deps.queue : undefined;
    const enqueue = async (reason: 'concurrent_jobs' | 'platform_concurrency' | 'agent_concurrency' | 'queue_ahead'): Promise<LaunchResult> => {
      let out;
      // Released once: as soon as the entry is kept, or here if the enqueue failed. Never again
      // after that, when a dispatcher may already hold this delivery's claim under the same job id.
      let released = false;
      const releaseOnce = async () => {
        if (released) return;
        released = true;
        await releaseClaims();
      };
      try {
        out = await queue!.enqueue({
          request: req, jobId,
          // A console start queues as the member who asked, never as the App's bot that applied the label.
          ...(onBehalfOf ? { sender: onBehalfOf.actor, onBehalfOf } : {}), repository: decision.repository, repositoryId: decision.repositoryId,
          ...(decision.issue !== undefined ? { issue: decision.issue } : {}),
          ...(decision.pullRequest !== undefined ? { pullRequest: decision.pullRequest } : {}),
          ...(workflowIssue !== undefined ? { workflowIssue } : {}),
          ...(decision.label ? { label: decision.label } : {}),
          route: native?.route.workerId ?? 'standard', ...(native ? { logins } : {}), configVersion, reason, ...(holds.length ? { holds } : {}),
          notifications: config?.dispatch?.repositories[decision.repository.toLowerCase()]?.verbose ? 'verbose' : 'quiet',
          persisted: releaseOnce,
        });
      } finally {
        // The entry (or its subject's lock) dedupes from here; a failed enqueue leaves the delivery redeliverable.
        await releaseOnce();
      }
      if (out.result === 'queued') return { status: 202, disposition: 'queued', jobId: out.entry.jobId, reason };
      if (out.result === 'joined') return { status: 200, disposition: 'queue_joined', jobId: out.entry.jobId, message: `already queued as ${out.entry.jobId}` };
      if (out.result === 'busy') return { status: 503, disposition: 'queue_busy', jobId: out.entry.jobId, message: `queued job ${out.entry.jobId} is starting now: redeliver this event` };
      return throttled('queue_full');
    };
    // FIFO: earlier work of the tenant that waits goes first, even if a slot is free this instant.
    if (queue) {
      let ahead: boolean;
      try {
        ahead = await queue.hasWaiting(req.installationId);
      } catch (err) {
        await releaseClaims();
        throw err;
      }
      if (ahead) return enqueue('queue_ahead');
    }
    let reserved;
    try {
      reserved = await deps.store.reserveJob({ installationId: req.installationId, jobId, holdUntil: native ? NATIVE_SLOT_HOLD_UNTIL : launchedAt + durationMs, day, month, quotas, limits });
    } catch (err) {
      await releaseClaims();
      throw err;
    }
    if (!reserved.ok) {
      const capacity = reserved.limit === 'concurrent_jobs' || reserved.limit === 'platform_concurrency' || reserved.limit === 'agent_concurrency';
      if (capacity && queue) return enqueue(reserved.limit as 'concurrent_jobs' | 'platform_concurrency' | 'agent_concurrency');
      // Not this delivery's to keep: re-applying the label (a new delivery) or redelivering it tries again.
      await releaseClaims();
      // Queued work that finds capacity gone again goes back in line (jobs/queue.ts); nothing is recorded.
      if (capacity && req.queued) return { status: 200, disposition: 'capacity_wait', reason: reserved.limit, holds, configVersion };
      return throttled(reserved.limit, reserved.holders);
    }
    const reservation = { installationId: req.installationId, jobId, tenantSlot: reserved.tenantSlot, platformSlot: reserved.platformSlot, day, month };

    const job: Job = {
      jobId,
      tokenHash: hashToken(token),
      ...(req.retryRuntime?.resumeOf ? { resumeOf: req.retryRuntime.resumeOf } : {}),
      ...(workflowIssue !== undefined ? { workflowIssue } : {}),
      installationId: req.installationId,
      repository: decision.repository,
      repositoryId: decision.repositoryId,
      configVersion,
      ...(teamRun ? { teamRun: teamRun.identity, pinnedBaseSha: teamRun.baseSha } : {}),
      deliveryId: req.deliveryId,
      eventName,
      ...(native ? { native: { workerId: native.route.workerId, ...(native.route.generation ? { generation: native.route.generation } : {}), ...(workerMode?.routingVersion !== undefined ? { routingVersion: workerMode.routingVersion } : {}),
        // The logins it runs on, where they are not just its worker's one provider (the broker drops their keys).
        ...(logins.length > 1 || logins[0] !== providerOfWorker(native.route.workerId) ? { logins } : {}),
        ...(codexNative && codexMode?.routingVersion !== undefined && native.route.workerId === managedWorkerId(req.installationId) ? { codexRoutingVersion: codexMode.routingVersion } : {}),
        ...(notBefore !== undefined ? { notBefore } : {}), ...(req.retry ? { retry: true } : {}) } } : {}),
      status: 'launched',
      createdAt: new Date(launchedAt).toISOString(),
      expiresAt: launchedAt + durationMs,
      ...(decision.label ? { label: decision.label } : {}),
      ...(typeof sender === 'string' ? { sender } : {}),
      ...(onBehalfOf ? { onBehalfOf } : {}),
      imageVersion,
      tenantSlot: reserved.tenantSlot,
      platformSlot: reserved.platformSlot,
      ...(holds.length ? { holds } : {}),
      reservedSeconds: s.maximumDurationSeconds,
      quotas,
      // Always recorded, even empty (a workflow that needs no key is handed none), unless the
      // workflow is not known here: a job without agentKeys is handed every key (broker.ts).
      ...(decision.unscoped ? {} : { agentKeys: needed }),
      ...(decision.issue !== undefined ? { issue: decision.issue } : {}),
      ...(decision.pullRequest !== undefined ? { pullRequest: decision.pullRequest } : {}),
    };

    let recorded = false;
    let launching = false;
    let microvmId: string | undefined;
    try {
      const paths = jobPaths(job);
      if (teamRun && paths.teamRunConfigKey) await deps.putEvent(paths.teamRunConfigKey, teamRun.configYaml);
      await deps.putEvent(paths.eventKey, req.body);
      await deps.store.putJob(job);
      recorded = true;
      // From here a microVM may exist: the reservation is no longer reclaimable as a launch that
      // never got this far.
      await deps.store.markLaunching(jobId);
      launching = true;
      await deps.workflows?.started(job);
      if (native) return { status: 202, disposition: 'launched', jobId };
      const out = await deps.runMicrovm(runMicrovmInput(s, imageVersion, { jobId, token, deliveryId: req.deliveryId, launchedAt, eventName, ...(notBefore !== undefined ? { notBefore } : {}), ...(req.retry ? { retry: true } : {}), ...(onBehalfOf ? { onBehalfOf } : {}) }));
      microvmId = out.microvmId;
    } catch (err) {
      if (recorded && err instanceof WorkflowPausedError) {
        const stopped = await deps.store.requestJobStop(job, { requestedAt: now(), by: 'workflow control', reason: 'Workflow paused before launch admission' }, []);
        if (stopped && deps.stopJob) await deps.stopJob(stopped);
        else if (await deps.store.cancelReservation(reservation, 'reserved') === 'cancelled') {
          await deps.store.finishJob(jobId, 'canceled');
          await deps.store.recordJobStop(job, { confirmedAt: now() });
          await deps.store.releaseJob(job);
        }
        return { status: 202, disposition: 'cancelled', jobId };
      }
      if (native && !recorded && err instanceof NativeEnqueueRejectedError) {
        // The mode condition rolled back the enqueue: nothing can execute this reservation.
        await deps.store.cancelReservation(reservation, 'reserved');
        await releaseClaims();
        return { status: 503, disposition: 'launch_failed', jobId, errorClass: errorClassOf(err) };
      }
      // An ambiguous transaction may already have queued this job. Keep its full-duration
      // delivery claim and quota reservation; reconciliation retires it without a duplicate.
      if (native) return { status: 503, disposition: 'launch_failed', jobId, errorClass: errorClassOf(err) };
      log({ delivery: req.deliveryId, installationId: req.installationId, jobId, error: 'launch failed', name: (err as Error)?.name, message: safeMessage(err) });
      await releaseClaims();
      const stopping = recorded ? await deps.store.getJob(jobId).catch(() => null) : null;
      // RunMicrovm may have accepted a request whose response was lost. A canceled attempt
      // retains its capacity and fence until the VM is found or its maximum duration passes.
      if (launching && stopping?.stop) return { status: 202, disposition: 'cancelled', jobId };
      await deps.store.cancelReservation(reservation, launching ? 'launching' : 'reserved').catch(() => {});
      // Nothing runs for this record; its token must not be served, and it needs no reconciling.
      let outcome: string | null = null;
      if (recorded) {
        outcome = await deps.store.finishJob(jobId, stopping?.stop ? 'canceled' : 'launch_failed').catch(() => null);
        await deps.store.releaseJob(job).catch(() => {});
        if (stopping?.stop) await deps.store.recordJobStop(job, { confirmedAt: now() });
      }
      // Finished with another outcome before it could launch: an admin released it, on purpose.
      // Not an error to have GitHub show (and nothing to redeliver).
      if (outcome !== null && outcome !== 'launch_failed') return { status: 200, disposition: 'cancelled', jobId };
      return { status: 500, disposition: 'launch_failed', jobId, errorClass: errorClassOf(err) };
    }

    if (!microvmId) {
      log({ delivery: req.deliveryId, jobId, warning: 'RunMicrovm returned no microVM id; the job cannot stop its own microVM, its maximum duration will' });
    } else {
      // The runner asks the broker to stop "its" microVM, and reconciliation asks Lambda about it:
      // this record is the only link. Retried; if it never lands, the maximum duration ends the
      // microVM (and reconciliation releases the job then).
      let attached = false;
      for (let attempt = 1; attempt <= 3 && !attached; attempt++) {
        try {
          await deps.store.attachMicrovm(jobId, microvmId);
          attached = true;
        } catch (err) {
          if (attempt === 3) log({ delivery: req.deliveryId, jobId, microvmId, warning: `could not record the microVM: ${(err as Error)?.message}` });
          else await new Promise((r) => setTimeout(r, (deps.retryDelayMs ?? 200) * attempt));
        }
      }
      if (!attached) {
        if (!deps.stopJob) throw new Error(`Could not register or retire VM ${microvmId} for ${jobId}`);
        // The trusted response is retained by the stop service independently of the
        // failed attachment. Never forget a known VM and leave it billing to expiry.
        await deps.stopJob(job, microvmId);
        return { status: 503, disposition: 'launch_failed', jobId, errorClass: 'VmRegistrationFailed' };
      }
    }

    const current = await deps.store.getJob(jobId);
    if (current && !current.stop && await workflowIsPaused(deps.store, current)) {
      // Launch admission won before the pause. Its VM may now exist, but no agent may
      // start after the pause: retire this sibling without replacing the owner's pause.
      await deps.store.requestJobStop(current, { requestedAt: now(), by: 'workflow control', reason: 'Workflow paused while VM launch was in flight' }, []);
    }
    const latest = await deps.store.getJob(jobId);
    if (latest?.stop && deps.stopJob) await deps.stopJob(latest);
    log({ delivery: req.deliveryId, installationId: req.installationId, jobId, microvmId, repository: job.repository, configVersion: job.configVersion, imageVersion, launched: true });
    return { status: 202, disposition: 'launched', jobId };
  }

  return async (req: LaunchRequest): Promise<LaunchResult> => {
    try {
      return await launch(req);
    } catch (err) {
      if (!req.teamRun || !(err instanceof SubscriptionReadError)) throw err;
      // Before anything was claimed or reserved, and never moved to an API key: sent again, it is read again.
      log({ delivery: req.deliveryId, installationId: req.installationId, warning: `${err.provider} subscription unavailable`, name: err.message });
      return { status: 200, disposition: 'not_dispatched', reason: 'native_worker_unavailable', message: `${neededBy(req.teamRun, [providerKeys(err.provider).apiKey]).replace('this', 'This')} runs on the ${providerKeys(err.provider).name} subscription, which could not be read just now: send the request again shortly` };
    }
  };
}

export type Launcher = ReturnType<typeof createLauncher>;

/** An error's class for the console: its name when it is a plain identifier (an AWS exception's), else Error. */
export function errorClassOf(err: unknown): string {
  const name = (err as { name?: unknown })?.name;
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error';
}

type HookJob = { jobId: string; token: string; deliveryId: string; launchedAt: number; eventName?: string; notBefore?: number; retry?: boolean; onBehalfOf?: OnBehalfOf };

function validConsoleOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * The run-hook payload: the broker and the job's token; the runner gets everything else from the
 * broker. `notBefore`: a pull request job's coalescing lease ends then, and the runner starts the
 * run no earlier.
 */
export function runHookPayload(s: LaunchSettings, job: HookJob) {
  return {
    version: RUN_HOOK_PAYLOAD_VERSION,
    deliveryId: job.deliveryId,
    eventName: job.eventName ?? 'issues',
    ...(job.notBefore !== undefined ? { notBefore: new Date(job.notBefore).toISOString() } : {}),
    ...(job.retry ? { retry: true } : {}),
    ...(job.onBehalfOf ? { onBehalfOf: { actor: job.onBehalfOf.actor, via: job.onBehalfOf.via } } : {}),
    region: s.region,
    broker: { functionName: s.brokerFunctionName, jobId: job.jobId, jobToken: job.token },
    ...(validConsoleOrigin(s.consoleOrigin) ? { consoleOrigin: new URL(s.consoleOrigin!).origin } : {}),
    maximumDurationSeconds: s.maximumDurationSeconds,
    watchdogReserveSeconds: s.watchdogReserveSeconds,
    launchedAt: new Date(job.launchedAt).toISOString(),
    agentIsolation: 'enforced',
  };
}

export function runMicrovmInput(s: LaunchSettings, imageVersion: string, job: HookJob): RunMicrovmInput {
  return {
    imageIdentifier: s.imageArn,
    imageVersion,
    executionRoleArn: s.executionRoleArn,
    // Nobody connects to a job; Lambda still calls its hooks.
    ingressNetworkConnectors: [s.ingressConnectorArn],
    egressNetworkConnectors: [s.egressConnectorArn],
    maximumDurationInSeconds: s.maximumDurationSeconds,
    logging: { cloudWatch: { logGroup: s.logGroup } },
    // A job gets no endpoint traffic, so it is "idle" from the first second: let it be idle for as
    // long as it may live, and never keep a suspended one (as the self-hosted launcher does).
    idlePolicy: { maxIdleDurationSeconds: s.maximumDurationSeconds, suspendedDurationSeconds: 0, autoResumeEnabled: false },
    runHookPayload: JSON.stringify(runHookPayload(s, job)),
    clientToken: job.jobId,
  };
}
