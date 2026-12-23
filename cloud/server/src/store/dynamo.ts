import { destinationOf, jobTelemetrySnapshotOf, loopOf, routingOf, stepsOf, telemetryOf } from '../jobs/lifecycle.js';
import { storedPinnedBaseShaOf, storedTeamRunOf } from '../team-runs/config.js';
import type { JobActivity } from '../jobs/activity.js';
import { nativePartition } from '../native/store.js';
import { NATIVE_SLOT_HOLD_UNTIL } from '../native/route.js';
import { jobLogins, managedWorkerId } from '../native/provider.js';
import { workflowAdmissionChecks, WorkflowPausedError } from '../jobs/workflow-gate.js';
import { ConditionalCheckFailedException, DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  ActiveJob,
  AgentKeyMeta,
  TelemetrySettings,
  CleanupEntry,
  ConfigVersion,
  DeliveryRecord,
  DispatchRules,
  GitHubLink,
  InstallationOffer,
  Job,
  JobFinishDetail,
  JobSummary,
  JobStop,
  WorkflowPause,
  ControlCommandRecord,
  HeldPause,
  ConsoleStart,
  Member,
  OAuthState,
  Quotas,
  StartResult,
  Store,
  Tenant,
  TenantLimits,
} from './store.js';
import { CONSOLE_START_CLAIMED_MS, consoleStartKey, countHolds, finishFields, holdersAtLimit, isFailure, lowestFreeSlot, NativeEnqueueRejectedError, pausedOf } from './store.js';

const DAY_SECONDS = 24 * 3600;
/** How long a GitHub command's audit record (and its dedupe) is kept (#135). */
const CONTROL_RETENTION_S = 90 * DAY_SECONDS;
const LIMIT_NAMES = ['concurrentJobs', 'jobsPerDay', 'microvmMinutesPerMonth'] as const;

/** The DynamoDB Store over UpdraftTable (layout in store.ts). */
function toDelivery(i: Record<string, unknown>): DeliveryRecord {
  const d: DeliveryRecord = { at: String(i.at), deliveryId: String(i.deliveryId), event: String(i.event), disposition: i.disposition as DeliveryRecord['disposition'] };
  for (const k of ['action', 'repository', 'label', 'sender', 'reason', 'message', 'errorClass', 'jobId'] as const) {
    const v = i[k];
    if (typeof v === 'string') d[k] = v;
  }
  if (typeof i.issue === 'number') d.issue = i.issue;
  if (typeof i.pullRequest === 'number') d.pullRequest = i.pullRequest;
  if (i.provider === 'codex') d.provider = 'codex';
  return d;
}

const named = (v: unknown) =>
  v && typeof v === 'object' && typeof (v as Record<string, unknown>).slug === 'string'
    ? { name: String((v as Record<string, unknown>).name ?? ''), slug: String((v as Record<string, unknown>).slug) }
    : undefined;

function toTelemetry(i: Record<string, unknown>): TelemetrySettings {
  const key = i.key && typeof i.key === 'object' ? (i.key as Record<string, unknown>) : undefined;
  const e = i.lastExport && typeof i.lastExport === 'object' ? (i.lastExport as Record<string, unknown>) : undefined;
  const team = named(key?.team);
  const environment = named(key?.environment);
  const otlp = i.otlp && typeof i.otlp === 'object' ? (i.otlp as Record<string, unknown>) : undefined;
  const links = i.links && typeof i.links === 'object' ? (i.links as Record<string, unknown>) : undefined;
  return {
    provider: i.provider === 'otlp' ? 'otlp' : i.provider === 'cloudwatch' ? 'cloudwatch' : 'honeycomb',
    ...(i.aws && typeof i.aws === 'object' && typeof (i.aws as Record<string, unknown>).region === 'string' ? { aws: { region: String((i.aws as Record<string, unknown>).region) } } : {}),
    enabled: i.enabled === true,
    region: i.region === 'eu' ? 'eu' : 'us',
    ...(otlp && typeof otlp.endpoint === 'string' && typeof otlp.header === 'string' ? { otlp: { endpoint: otlp.endpoint, header: otlp.header } } : {}),
    ...(links
      ? {
          links: {
            ...(typeof links.trace === 'string' ? { trace: links.trace } : {}),
            ...(typeof links.conversation === 'string' ? { conversation: links.conversation } : {}),
          },
        }
      : {}),
    serviceName: typeof i.serviceName === 'string' ? i.serviceName : 'updraft',
    captureContent: i.captureContent === true,
    updatedAt: String(i.updatedAt ?? ''),
    updatedBy: String(i.updatedBy ?? ''),
    ...(typeof i.version === 'number' ? { version: i.version } : {}),
    ...(i.keyChange && typeof i.keyChange === 'object' && typeof (i.keyChange as Record<string, unknown>).id === 'string'
      ? { keyChange: { id: String((i.keyChange as Record<string, unknown>).id), until: Number((i.keyChange as Record<string, unknown>).until) || 0 } }
      : {}),
    ...(key
      ? {
          key: {
            updatedAt: String(key.updatedAt ?? ''),
            updatedBy: String(key.updatedBy ?? ''),
            ...(typeof key.secretVersion === 'string' ? { secretVersion: key.secretVersion } : {}),
            ...(typeof key.type === 'string' ? { type: key.type } : {}),
            ...(team ? { team } : {}),
            ...(environment ? { environment } : {}),
          },
        }
      : {}),
    ...(e
      ? {
          lastExport: {
            at: String(e.at ?? ''),
            jobId: String(e.jobId ?? ''),
            ...(typeof e.traceId === 'string' ? { traceId: e.traceId } : {}),
            ...(destinationOf(e.destination) ? { destination: destinationOf(e.destination)! } : {}),
            spans: Number(e.spans) || 0,
            exported: Number(e.exported) || 0,
            failed: Number(e.failed) || 0,
            ...(typeof e.lastError === 'string' ? { lastError: e.lastError } : {}),
          },
        }
      : {}),
  };
}

function toJobSummary(i: Record<string, unknown>): JobSummary {
  const d = i.detail && typeof i.detail === 'object' ? (i.detail as Record<string, unknown>) : undefined;
  const detail: JobFinishDetail = {};
  if (d) {
    if (typeof d.updraftOutcome === 'string') detail.updraftOutcome = d.updraftOutcome;
    if (typeof d.verificationPassed === 'boolean') detail.verificationPassed = d.verificationPassed;
    if (typeof d.prUrl === 'string') detail.prUrl = d.prUrl;
    if (typeof d.prNumber === 'number') detail.prNumber = d.prNumber;
    if (Array.isArray(d.logs)) detail.logs = d.logs.map(String);
    const loop = loopOf(d.loop);
    if (loop) detail.loop = loop;
    const steps = stepsOf(d.steps);
    if (steps) detail.steps = steps;
    const routing = routingOf(d.routing);
    if (routing) detail.routing = routing;
    const telemetry = telemetryOf(d.telemetry);
    if (telemetry) detail.telemetry = telemetry;
  }
  return {
    jobId: String(i.jobId),
    ...(i.stop && typeof i.stop === 'object' ? { stop: i.stop as JobStop } : {}),
    ...(storedPinnedBaseShaOf(i) ? { pinnedBaseSha: storedPinnedBaseShaOf(i) } : {}),
    ...(storedTeamRunOf(i) ? { teamRun: storedTeamRunOf(i) } : {}),
    ...(i.executionMode === 'subscription' || i.executionMode === 'standard' ? { executionMode: i.executionMode } : {}),
    repository: String(i.repository),
    ...(typeof i.issue === 'number' ? { issue: i.issue } : {}),
    ...(typeof i.pullRequest === 'number' ? { pullRequest: i.pullRequest } : {}),
    ...(typeof i.label === 'string' ? { label: i.label } : {}),
    ...(typeof i.sender === 'string' ? { sender: i.sender } : {}),
    ...(typeof i.retriedAs === 'string' ? { retriedAs: i.retriedAs } : {}),
    createdAt: String(i.createdAt),
    status: i.status === 'finished' ? 'finished' : 'launched',
    ...(typeof i.outcome === 'string' ? { outcome: i.outcome } : {}),
    ...(typeof i.configVersion === 'number' ? { configVersion: i.configVersion } : {}),
    ...(typeof i.deliveryId === 'string' ? { deliveryId: i.deliveryId } : {}),
    ...(typeof i.startedAt === 'string' ? { startedAt: i.startedAt } : {}),
    ...(typeof i.finishedAt === 'string' ? { finishedAt: i.finishedAt } : {}),
    ...(typeof i.durationSeconds === 'number' ? { durationSeconds: i.durationSeconds } : {}),
    ...(typeof i.microvmId === 'string' ? { microvmId: i.microvmId } : {}),
    ...(Object.keys(detail).length ? { detail } : {}),
  };
}

/** A console start record as read; null when it is not one. */
function consoleStartOf(a: Record<string, unknown>): ConsoleStart | null {
  if (typeof a.requestedBy !== 'string' || typeof a.requestId !== 'string' || typeof a.label !== 'string') return null;
  return {
    installationId: Number(a.installationId), repositoryId: Number(a.repositoryId), issue: Number(a.issue), label: a.label,
    requestedBy: a.requestedBy, requestId: a.requestId, expiresAt: Number(a.expiresAt),
    ...(typeof a.deliveryId === 'string' ? { deliveryId: a.deliveryId } : {}),
  };
}

/** A PAUSE record as read: only what it holds, typed. */
function pauseItem(i: Record<string, unknown>): WorkflowPause {
  const n = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);
  const out: WorkflowPause = { jobId: String(i.jobId), at: Number(i.at), by: String(i.by) };
  if (typeof i.reason === 'string') out.reason = i.reason;
  if (Array.isArray(i.subjects)) out.subjects = i.subjects.map(Number).filter(Number.isSafeInteger);
  if (n(i.confirmedAt) !== undefined) out.confirmedAt = n(i.confirmedAt)!;
  if (typeof i.repository === 'string') out.repository = i.repository;
  if (n(i.issue) !== undefined) out.issue = n(i.issue)!;
  if (n(i.pullRequest) !== undefined) out.pullRequest = n(i.pullRequest)!;
  if (typeof i.jobCreatedAt === 'string') out.jobCreatedAt = i.jobCreatedAt;
  const c = i.control as { kind?: unknown; source?: unknown; stopped?: unknown } | undefined;
  if (c && (c.kind === 'pause' || c.kind === 'cancel') && typeof c.source === 'string') {
    out.control = { kind: c.kind, source: c.source, ...(Array.isArray(c.stopped) ? { stopped: c.stopped.filter((j): j is string => typeof j === 'string') } : {}) };
  }
  return out;
}

export function createDynamoStore(tableName: string, client = DynamoDBDocumentClient.from(new DynamoDBClient({}))): Store {
  const T = tableName;
  const userKey = (sub: string) => ({ pk: `USER#${sub}`, sk: 'PROFILE' });
  const offerKey = (sub: string) => ({ pk: `USER#${sub}`, sk: 'OFFER' });
  const ghKey = (id: number) => ({ pk: `GHUSER#${id}`, sk: 'LINK' });
  const tenantKey = (id: number) => ({ pk: `TENANT#${id}`, sk: 'META' });
  const memberKey = (id: number, sub: string) => ({ pk: `TENANT#${id}`, sk: `MEMBER#${sub}` });
  // Zero-padded, so the sort key orders versions numerically.
  const configKey = (id: number, version: number) => ({ pk: `TENANT#${id}`, sk: `CONFIG#${String(version).padStart(10, '0')}` });
  // Its own partition (not the tenant's): claims expire on their own, well before any uninstall deadline.
  const deliveryKey = (id: number, deliveryId: string) => ({ pk: `DELIVERY#${id}#${deliveryId}`, sk: 'CLAIM' });
  // Console starts (flows/github.ts, startIssue): pending per issue and label, taken per delivery.
  const pendingStartKey = (id: number, repositoryId: number, issue: number, label: string) => ({ pk: `CONSOLESTART#${consoleStartKey(id, repositoryId, issue, label)}`, sk: 'PENDING' });
  const takenStartKey = (id: number, deliveryId: string) => ({ pk: `CONSOLESTART#${id}#DELIVERY#${deliveryId}`, sk: 'TAKEN' });
  // Quotas (jobs/quotas.ts). Slots expire by their TTL; usage counters keep a month and a year.
  const slotSk = (n: number) => `SLOT#${String(n).padStart(4, '0')}`;
  const PLATFORM = 'PLATFORM#JOBS';
  const activeKey = (jobId: string) => ({ pk: 'PLATFORM#ACTIVE', sk: `JOB#${jobId}` });
  /** Changes a job's record while it has not finished; nothing happens to any other. */
  const updateUnfinished = async (jobId: string, UpdateExpression: string, values: Record<string, unknown>) => {
    try {
      await client.send(new UpdateCommand({ TableName: T, Key: { pk: `JOB#${jobId}`, sk: 'META' }, UpdateExpression,
        ConditionExpression: 'attribute_exists(pk) AND #status <> :finished', ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ...values, ':finished': 'finished' } }));
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  };
  const jobSummaryKey = (job: Pick<Job, 'installationId' | 'createdAt' | 'jobId'>) => ({ pk: `TENANT#${job.installationId}`, sk: `JOB#${job.createdAt}#${job.jobId}` });
  /** An item whose TTL has passed is gone, whether or not DynamoDB has deleted it yet. */
  const liveItem = (i: Record<string, unknown>) => typeof i.ttl !== 'number' || i.ttl * 1000 > Date.now();
  /** The summary's update at a finish: the outcome and, when given, what the finish reported. */
  const summaryFinish = (key: { pk: string; sk: string }, outcome: string, extra: Partial<JobSummary>) => {
    const names: Record<string, string> = { '#status': 'status' };
    const values: Record<string, unknown> = { ':finished': 'finished', ':outcome': outcome };
    const sets = ['#status = :finished', 'outcome = :outcome'];
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) continue;
      names[`#${k}`] = k;
      values[`:${k}`] = v;
      sets.push(`#${k} = :${k}`);
    }
    return { TableName: T, Key: key, UpdateExpression: `SET ${sets.join(', ')}`, ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeNames: names, ExpressionAttributeValues: values };
  };
  const tenantSlotKey = (id: number, n: number) => ({ pk: `TENANT#${id}`, sk: slotSk(n) });
  const platformSlotKey = (n: number) => ({ pk: PLATFORM, sk: slotSk(n) });
  const dayKey = (id: number, day: string) => ({ pk: `TENANT#${id}`, sk: `USAGE#DAY#${day}` });
  const monthKey = (id: number, month: string) => ({ pk: `TENANT#${id}`, sk: `USAGE#MONTH#${month}` });
  const usageTtl = (days: number) => Math.floor(Date.now() / 1000) + days * DAY_SECONDS;
  const jobSlotKeys = (job: Pick<Job, 'installationId' | 'tenantSlot' | 'platformSlot'>) => [
    ...(job.tenantSlot !== undefined ? [tenantSlotKey(job.installationId, job.tenantSlot)] : []),
    ...(job.platformSlot !== undefined ? [platformSlotKey(job.platformSlot)] : []),
  ];
  /** The tenant's slot keeps the limits the job counts against (Job.holds); the platform's has none. */
  const slotExtra = (key: { pk: string }, holds: string[] | undefined) => (holds?.length && key.pk !== PLATFORM ? { holds } : {});
  /** Moved on by every reservation that counts against a limit, so two cannot both pass on one count. Not a slot (`SLOT#`). */
  const limitGuardKey = (id: number) => ({ pk: `TENANT#${id}`, sk: 'SLOTLIMITS' });
  /** A partition's unexpired slots: each one's number and the limits its job counts against. Strongly consistent. */
  async function heldSlotItems(pk: string): Promise<{ n: number; jobId: string; holds?: string[] }[]> {
    const now = Math.floor(Date.now() / 1000);
    const held: { n: number; jobId: string; holds?: string[] }[] = [];
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': pk, ':prefix': 'SLOT#' },
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
      );
      for (const item of page.Items ?? []) {
        const n = Number(String(item.sk).slice('SLOT#'.length));
        if (typeof item.ttl === 'number' && item.ttl >= now && Number.isSafeInteger(n)) held.push({ jobId: String(item.jobId), n, ...(Array.isArray(item.holds) ? { holds: item.holds.map(String) } : {}) });
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return held;
  }
  /** A free slot of the platform's (none, or expired), or null. */
  async function freePlatformSlot(count: number): Promise<number | null> {
    const held = new Set((await heldSlotItems(PLATFORM)).map((s) => s.n));
    // The platform's slots are shared by every tenant: start anywhere, so launches rarely race.
    const start = count > 0 ? Math.floor(Math.random() * count) : 0;
    for (let i = 0; i < count; i++) {
      const n = (start + i) % count;
      if (!held.has(n)) return n;
    }
    return null;
  }
  /** Puts a claim or slot held by `jobId` until `ttl`, unless another job's unexpired one is there. */
  const holdItem = (key: { pk: string; sk: string }, jobId: string, ttl: number, extra: Record<string, unknown> = {}) => ({
    Put: {
      TableName: T,
      Item: { ...key, ...extra, jobId, ttl },
      ConditionExpression: 'attribute_not_exists(pk) OR jobId = :job OR #ttl < :now',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':job': jobId, ':now': Math.floor(Date.now() / 1000) },
    },
  });
  /** An update that may be refused by its condition: false when it was. */
  async function tryUpdate(input: ConstructorParameters<typeof UpdateCommand>[0]): Promise<boolean> {
    try {
      await client.send(new UpdateCommand(input));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }
  const cancelledAt = (err: TransactionCanceledException, i: number) => err.CancellationReasons?.[i]?.Code === 'ConditionalCheckFailed';
  /** A routing fence: the routing version this job was routed by, and (`enabled`) that routing on. */
  const routingCondition = (version: number | undefined, enabled: boolean) => {
    const on = enabled ? '#enabled = :enabled' : '';
    const fence = version === undefined ? '' : version === 0 ? '(attribute_not_exists(routingVersion) OR routingVersion = :routingVersion)' : 'routingVersion = :routingVersion';
    return [on, fence].filter(Boolean).join(' AND ') || 'attribute_not_exists(pk) OR attribute_exists(pk)';
  };
  /** A job that runs Codex on the installation's shared worker (`managed-<id>`), and whether only Codex. */
  const sharedCodex = (job: Job) => !!job.native && job.native.workerId === managedWorkerId(job.installationId) && jobLogins(job.native).includes('codex');
  const sharedCodexOnly = (job: Job) => sharedCodex(job) && !jobLogins(job.native).includes('claude');
  async function deleteIfHeld(key: { pk: string; sk: string }, jobId: string): Promise<void> {
    try {
      await client.send(new DeleteCommand({ TableName: T, Key: key, ConditionExpression: 'jobId = :job', ExpressionAttributeValues: { ':job': jobId } }));
    } catch (err) {
      if (!(err instanceof ConditionalCheckFailedException)) throw err;
    }
  }
  // Uninstalled tenants whose data outside the table must be deleted at the deadline. One
  // partition, ordered by deadline, and no TTL: these must outlive the tenant's own rows.
  const cleanupKey = (entry: CleanupEntry) => ({ pk: 'CLEANUP', sk: `${String(entry.deleteAfter).padStart(15, '0')}#${entry.installationId}` });
  async function recordCleanup(entry: CleanupEntry): Promise<void> {
    await client.send(new PutCommand({ TableName: T, Item: { ...cleanupKey(entry), ...entry } }));
  }

  /**
   * Gives everything in a tenant's partition (members now; config and jobs later) the table TTL.
   * Idempotent (rows that already have this TTL are skipped), so it is simply run again until it
   * completes. Throws on the first failed write.
   */
  async function sweepPartition(id: number, ttl: number): Promise<void> {
    let ExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}` },
          ProjectionExpression: 'pk, sk, #ttl',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          // Strongly consistent: a member whose transaction committed just before the uninstall
          // must be found, or it would never get the TTL.
          ConsistentRead: true,
          ExclusiveStartKey,
        }),
      );
      for (const item of page.Items ?? []) {
        if (item.sk === 'META' || item.ttl === ttl) continue;
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: { pk: item.pk, sk: item.sk },
            UpdateExpression: 'SET #ttl = :ttl',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':ttl': ttl },
          }),
        );
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }

  const toConfigVersion = (id: number, i: Record<string, unknown>): ConfigVersion => ({
    installationId: id,
    version: Number(i.version),
    status: i.status === 'ready' ? 'ready' : 'pending',
    sha256: String(i.sha256),
    files: Array.isArray(i.files) ? i.files.map(String) : [],
    publishedBy: String(i.publishedBy),
    publishedAt: String(i.publishedAt),
    // Stored as written by the publish (tenants/dispatch.ts); absent on versions published before it existed.
    ...(i.dispatch && typeof i.dispatch === 'object' ? { dispatch: i.dispatch as DispatchRules } : {}),
    ...(typeof i.copiedFrom === 'number' ? { copiedFrom: i.copiedFrom } : {}),
  });

  async function getTenantItem(id: number, consistent = false): Promise<Record<string, unknown> | undefined> {
    const out = await client.send(new GetCommand({ TableName: T, Key: tenantKey(id), ...(consistent ? { ConsistentRead: true } : {}) }));
    return out.Item;
  }

  const toTenant = (item: Record<string, unknown>): Tenant => {
    const t: Tenant = {
      installationId: Number(item.installationId),
      accountId: Number(item.accountId),
      accountLogin: String(item.accountLogin),
      accountType: String(item.accountType),
      status: item.status === 'disabled' ? 'disabled' : 'active',
      createdAt: String(item.createdAt),
      createdBy: String(item.createdBy),
    };
    if (item.disabledReason === 'suspended' || item.disabledReason === 'uninstalled') t.disabledReason = item.disabledReason;
    if (typeof item.deleteAfter === 'number') t.deleteAfter = item.deleteAfter;
    if (typeof item.activeConfigVersion === 'number') t.activeConfigVersion = item.activeConfigVersion;
    if (typeof item.firstJobAt === 'string') t.firstJobAt = item.firstJobAt;
    if (typeof item.publishJobFinishedEvents === 'boolean') t.publishJobFinishedEvents = item.publishJobFinishedEvents;
    if (typeof item.adminDisabledAt === 'string') {
      t.adminDisabled = {
        at: item.adminDisabledAt,
        by: String(item.adminDisabledBy ?? ''),
        ...(typeof item.adminDisabledReason === 'string' ? { reason: item.adminDisabledReason } : {}),
      };
      // Disabled by an admin, and active on GitHub: say so (the item itself keeps GitHub's reason only).
      if (!t.disabledReason) t.disabledReason = 'admin';
    }
    if (item.limits && typeof item.limits === 'object') {
      const given = item.limits as Record<string, unknown>;
      const limits: TenantLimits = {};
      for (const name of LIMIT_NAMES) if (typeof given[name] === 'number') limits[name] = given[name] as number;
      if (Object.keys(limits).length > 0) t.limits = limits;
    }
    return t;
  };
  const toMember = (item: Record<string, unknown>): Member => ({
    installationId: Number(item.installationId),
    sub: String(item.sub),
    role: item.role === 'owner' ? 'owner' : 'editor',
    // A membership from before identities were recorded matches no identity, so it grants nothing.
    githubUserId: typeof item.githubUserId === 'number' ? item.githubUserId : -1,
    githubLogin: String(item.githubLogin),
    addedAt: String(item.addedAt),
  });

  return {
    async putOAuthState(s) {
      await client.send(
        new PutCommand({
          TableName: T,
          Item: { pk: `OAUTH#${s.state}`, sk: 'STATE', ...s, ttl: Math.ceil(s.expiresAt / 1000) },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    },

    async consumeOAuthState(state) {
      // Delete-and-return in one call: a second use of the same state finds nothing.
      const out = await client.send(
        new DeleteCommand({ TableName: T, Key: { pk: `OAUTH#${state}`, sk: 'STATE' }, ReturnValues: 'ALL_OLD' }),
      );
      const a = out.Attributes;
      if (!a) return null;
      const s: OAuthState = {
        state: String(a.state),
        sub: String(a.sub),
        kind: a.kind === 'install' ? 'install' : 'link',
        expiresAt: Number(a.expiresAt),
      };
      if (typeof a.codeVerifier === 'string') s.codeVerifier = a.codeVerifier;
      return s;
    },

    async getLink(sub) {
      const out = await client.send(new GetCommand({ TableName: T, Key: userKey(sub) }));
      const i = out.Item;
      if (!i || typeof i.githubUserId !== 'number') return null;
      return { githubUserId: i.githubUserId, githubLogin: String(i.githubLogin), linkedAt: String(i.linkedAt) };
    },

    async link(sub, link: GitHubLink) {
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: T,
                  Item: { ...ghKey(link.githubUserId), sub },
                  ConditionExpression: 'attribute_not_exists(pk) OR #sub = :sub',
                  ExpressionAttributeNames: { '#sub': 'sub' },
                  ExpressionAttributeValues: { ':sub': sub },
                },
              },
              {
                Update: {
                  TableName: T,
                  Key: userKey(sub),
                  UpdateExpression: 'SET githubUserId = :id, githubLogin = :login, linkedAt = :at',
                  ConditionExpression: 'attribute_not_exists(githubUserId) OR githubUserId = :id',
                  ExpressionAttributeValues: { ':id': link.githubUserId, ':login': link.githubLogin, ':at': link.linkedAt },
                },
              },
            ],
          }),
        );
        return 'linked';
      } catch (err) {
        if (err instanceof TransactionCanceledException) {
          const [gh, user] = err.CancellationReasons ?? [];
          if (gh?.Code === 'ConditionalCheckFailed') return 'taken';
          if (user?.Code === 'ConditionalCheckFailed') return 'relink';
        }
        throw err;
      }
    },

    async unlink(sub) {
      const existing = await this.getLink(sub);
      if (!existing) return;
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: T,
                Key: ghKey(existing.githubUserId),
                ConditionExpression: 'attribute_not_exists(pk) OR #sub = :sub',
                ExpressionAttributeNames: { '#sub': 'sub' },
                ExpressionAttributeValues: { ':sub': sub },
              },
            },
            {
              Update: {
                TableName: T,
                Key: userKey(sub),
                UpdateExpression: 'REMOVE githubUserId, githubLogin, linkedAt',
              },
            },
            { Delete: { TableName: T, Key: offerKey(sub) } },
          ],
        }),
      );
    },

    async getTenant(id, options) {
      const item = await getTenantItem(id, options?.consistent === true);
      return item ? toTenant(item) : null;
    },

    async putTenantWithMember(tenant, member) {
      try {
        await client.send(
          new PutCommand({
            TableName: T,
            Item: { ...tenantKey(tenant.installationId), ...tenant },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        // The tenant exists already: keep it as it is.
      }
      // The member only while the tenant is not uninstalled, in one transaction with that check: a
      // member can never slip in after an uninstall has started giving the partition its TTL.
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: T,
                  Key: tenantKey(tenant.installationId),
                  ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                  ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
                },
              },
              {
                Put: {
                  TableName: T,
                  Item: {
                    ...memberKey(member.installationId, member.sub),
                    ...member,
                    GSI1PK: `USER#${member.sub}`,
                    GSI1SK: `TENANT#${member.installationId}`,
                  },
                },
              },
            ],
          }),
        );
        return 'added';
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') return 'uninstalled';
        throw err;
      }
    },

    async putOffer(offer: InstallationOffer) {
      await client.send(
        new PutCommand({ TableName: T, Item: { ...offerKey(offer.sub), ...offer, ttl: Math.ceil(offer.expiresAt / 1000) } }),
      );
    },

    async getOffer(sub) {
      const out = await client.send(new GetCommand({ TableName: T, Key: offerKey(sub) }));
      const i = out.Item;
      if (!i || !Array.isArray(i.installations)) return null;
      return {
        sub,
        githubUserId: Number(i.githubUserId),
        githubLogin: String(i.githubLogin),
        installations: (i.installations as Record<string, unknown>[]).map((o) => ({
          installationId: Number(o.installationId),
          accountId: Number(o.accountId),
          accountLogin: String(o.accountLogin),
          accountType: String(o.accountType),
          suspended: o.suspended === true,
        })),
        expiresAt: Number(i.expiresAt),
      };
    },

    async markUninstalled(id, deleteAfter, account) {
      const ttl = Math.ceil(deleteAfter / 1000);
      const cleanup = { Put: { TableName: T, Item: { ...cleanupKey({ installationId: id, deleteAfter }), installationId: id, deleteAfter } } };
      const conditionFailed = (err: unknown) =>
        err instanceof TransactionCanceledException && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed';
      // Three outcomes, retried if the tenant changes between the steps:
      //   marked     an existing tenant is now uninstalled
      //   already    it was uninstalled before: finish the sweep with the stored deadline
      //   tombstone  there is no tenant (yet): record one already uninstalled, so that a Connect or
      //              install callback that passed its GitHub check a moment ago cannot create it
      // The cleanup entry is written in the same transaction as the transition, before the sweep:
      // an uninstall is never recorded without its cleanup, whatever fails after it.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Update: {
                    TableName: T,
                    Key: tenantKey(id),
                    UpdateExpression: 'SET #status = :disabled, disabledReason = :uninstalled, deleteAfter = :deleteAfter, #ttl = :ttl',
                    ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                    ExpressionAttributeNames: { '#status': 'status', '#ttl': 'ttl' },
                    ExpressionAttributeValues: { ':disabled': 'disabled', ':uninstalled': 'uninstalled', ':deleteAfter': deleteAfter, ':ttl': ttl },
                  },
                },
                cleanup,
              ],
            }),
          );
          await sweepPartition(id, ttl);
          return 'marked';
        } catch (err) {
          if (!conditionFailed(err)) throw err;
        }
        const existing = await getTenantItem(id, true);
        if (existing?.disabledReason === 'uninstalled') {
          // Uninstalled before: finish (or redo) the sweep with the deadline stored then, so one a
          // failure or timeout cut short completes on the next delivery. (At the deadline the daily
          // cleanup removes whatever is left either way.)
          const stored = typeof existing.deleteAfter === 'number' ? existing.deleteAfter : deleteAfter;
          await recordCleanup({ installationId: id, deleteAfter: stored });
          await sweepPartition(id, Math.ceil(stored / 1000));
          return 'already';
        }
        if (existing) continue; // created or changed since the update was refused: try again
        try {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: T,
                    Item: {
                      ...tenantKey(id),
                      installationId: id,
                      accountId: account?.id ?? 0,
                      accountLogin: account?.login ?? '',
                      accountType: account?.type ?? '',
                      status: 'disabled',
                      disabledReason: 'uninstalled',
                      deleteAfter,
                      ttl,
                      createdAt: new Date().toISOString(),
                      createdBy: 'github:installation.deleted',
                    },
                    ConditionExpression: 'attribute_not_exists(pk)',
                  },
                },
                cleanup,
              ],
            }),
          );
          return 'tombstone';
        } catch (err) {
          if (!conditionFailed(err)) throw err;
          // A tenant was created in between: mark that one on the next pass.
        }
      }
      throw new Error(`markUninstalled: tenant ${id} kept changing; retry the delivery`);
    },

    async pinTeamRun(installation, runKey, pin) {
      const key = { pk: `TEAMRUN#${installation}`, sk: `PIN#${runKey}` };
      const stored = await tryUpdate({
        TableName: T,
        Key: key,
        ConditionExpression: 'attribute_not_exists(pk)',
        UpdateExpression: 'SET teamRunPin = :pin, #ttl = :ttl',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':pin': pin, ':ttl': usageTtl(30) },
      });
      if (stored) return pin;
      const out = await client.send(new GetCommand({ TableName: T, Key: key, ConsistentRead: true }));
      if (typeof out.Item?.teamRunPin !== 'string') throw new Error('Team run pin was not readable after a conflicting write');
      return out.Item.teamRunPin;
    },
    async getTeamRunPin(installation, runKey) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TEAMRUN#${installation}`, sk: `PIN#${runKey}` }, ConsistentRead: true }));
      return typeof out.Item?.teamRunPin === 'string' ? out.Item.teamRunPin : null;
    },
    async putJob(job) {
      // A week after the job may last, the record goes; nothing is served for it by then anyway.
      // Its summary in the tenant's partition (the admin view) stays 30 days.
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: T,
                  Item: { pk: `JOB#${job.jobId}`, sk: 'META', ...job, ttl: Math.ceil((job.native ? NATIVE_SLOT_HOLD_UNTIL : job.expiresAt) / 1000) + 7 * 24 * 3600 },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Put: {
                  TableName: T,
                  Item: {
                    ...jobSummaryKey(job),
                    executionMode: job.native ? 'subscription' : 'standard',
                    jobId: job.jobId,
                    ...(job.teamRun ? { teamRun: job.teamRun } : {}),
                    ...(job.pinnedBaseSha ? { pinnedBaseSha: job.pinnedBaseSha } : {}),
                    repository: job.repository,
                    ...(job.issue !== undefined ? { issue: job.issue } : {}),
                    ...(job.pullRequest !== undefined ? { pullRequest: job.pullRequest } : {}),
                    ...(job.label ? { label: job.label } : {}),
                    ...(job.sender ? { sender: job.sender } : {}),
                    createdAt: job.createdAt,
                    status: job.status,
                    configVersion: job.configVersion,
                    deliveryId: job.deliveryId,
                    ttl: usageTtl(30),
                  },
                },
              },
              // Serialize enqueues with mode changes, including launches that read the old
              // mode before a switch. The revision fences the settings service's queue read.
              // The worker's MODE row fences every enqueue (a restart or a seal moves its routing
              // version on); it must also be on when the job runs Claude there. A job that runs Codex
              // on the shared worker is checked against Codex's own routing too (docs/shared-subscription-worker.md).
              ...(job.native ? [{ Update: {
                TableName: T, Key: { pk: nativePartition(job.installationId, job.native.workerId), sk: 'MODE' },
                UpdateExpression: 'ADD revision :one',
                ConditionExpression: routingCondition(job.native.routingVersion, !sharedCodexOnly(job)),
                ...(sharedCodexOnly(job) ? {} : { ExpressionAttributeNames: { '#enabled': 'enabled' } }),
                ExpressionAttributeValues: { ':one': 1, ...(sharedCodexOnly(job) ? {} : { ':enabled': true }),
                  ...(job.native.routingVersion !== undefined ? { ':routingVersion': job.native.routingVersion } : {}) },
              } }, { Put: { TableName: T, Item: { pk: nativePartition(job.installationId, job.native.workerId),
                sk: `QUEUE#${job.jobId}`, jobId: job.jobId, ttl: Math.ceil(job.expiresAt / 1000) + 7 * 24 * 3600 } } },
              // Codex's routing row is moved on as well (its revision), not only checked: Codex's
              // settings commit on that revision, so a Codex enqueue between their empty-queue read
              // and their write makes the write fail, as Claude's own row does for Claude's.
              ...(sharedCodex(job) ? [{ Update: {
                TableName: T, Key: { pk: nativePartition(job.installationId, managedWorkerId(job.installationId, 'codex')), sk: 'MODE' },
                UpdateExpression: 'ADD revision :one',
                ConditionExpression: routingCondition(job.native.codexRoutingVersion, true),
                ExpressionAttributeNames: { '#enabled': 'enabled' },
                ExpressionAttributeValues: { ':one': 1, ':enabled': true, ...(job.native.codexRoutingVersion !== undefined ? { ':routingVersion': job.native.codexRoutingVersion } : {}) },
              } }] : [])] : []),
            ],
          }),
        );
      } catch (err) {
        // A missing job plus a failed mode condition proves this enqueue never committed.
        // A duplicate job could be an earlier ambiguous success, so it must retain its claim.
        if (job.native && err instanceof TransactionCanceledException &&
            err.CancellationReasons?.[0]?.Code === 'None' && (cancelledAt(err, 2) || cancelledAt(err, 4))) {
          throw new NativeEnqueueRejectedError(err);
        }
        throw err;
      }
    },

    async markLaunching(jobId) {
      const current = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${jobId}`, sk: 'META' }, ConsistentRead: true }));
      const gates = current.Item ? workflowAdmissionChecks(T, current.Item as Job) : [];
      // The phase and the job's own record of it, together: the active entry is deleted when the
      // reservation is reclaimed, before the job is failed, so it cannot be the only evidence.
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: T,
                  Key: activeKey(jobId),
                  UpdateExpression: 'SET phase = :launching',
                  ConditionExpression: 'phase = :reserved',
                  ExpressionAttributeValues: { ':launching': 'launching', ':reserved': 'reserved' },
                },
              },
              {
                Update: {
                  TableName: T,
                  Key: { pk: `JOB#${jobId}`, sk: 'META' },
                  UpdateExpression: 'SET launchingAt = :at',
                  ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(stopRequestedAt)',
                  ExpressionAttributeValues: { ':at': Date.now() },
                },
              },
              ...gates,
            ],
          }),
        );
      } catch (err) {
        if (err instanceof TransactionCanceledException && gates.some((_, i) => cancelledAt(err, 2 + i))) throw new WorkflowPausedError();
        if (err instanceof TransactionCanceledException) throw new Error(`job ${jobId} has no reservation to launch`, { cause: err });
        throw err;
      }
    },

    async getJob(jobId): Promise<Job | null> {
      // Strongly consistent: the launcher wrote it moments before the microVM asks for it.
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${jobId}`, sk: 'META' }, ConsistentRead: true }));
      const i = out.Item;
      if (!i) return null;
      return {
        jobId: String(i.jobId),
        ...(i.stop && typeof i.stop === 'object' ? { stop: i.stop as JobStop } : {}),
        ...(typeof i.resumeOf === 'string' ? { resumeOf: i.resumeOf } : {}),
        ...(typeof i.workflowIssue === 'number' ? { workflowIssue: i.workflowIssue } : {}),
        ...(storedPinnedBaseShaOf(i) ? { pinnedBaseSha: storedPinnedBaseShaOf(i) } : {}),
        ...(storedTeamRunOf(i) ? { teamRun: storedTeamRunOf(i) } : {}),
        tokenHash: String(i.tokenHash),
        ...(i.native ? { native: i.native as Job['native'] } : {}),
        ...(i.onBehalfOf && typeof i.onBehalfOf === 'object' && typeof (i.onBehalfOf as Record<string, unknown>).actor === 'string' && typeof (i.onBehalfOf as Record<string, unknown>).via === 'string'
          ? { onBehalfOf: { actor: String((i.onBehalfOf as Record<string, unknown>).actor), via: String((i.onBehalfOf as Record<string, unknown>).via) } } : {}),
        installationId: Number(i.installationId),
        repository: String(i.repository),
        repositoryId: Number(i.repositoryId),
        configVersion: Number(i.configVersion),
        deliveryId: String(i.deliveryId),
        eventName: String(i.eventName),
        status: i.status === 'finished' ? 'finished' : 'launched',
        ...(typeof i.outcome === 'string' ? { outcome: i.outcome } : {}),
        createdAt: String(i.createdAt),
        expiresAt: Number(i.expiresAt),
        ...(typeof i.microvmId === 'string' ? { microvmId: i.microvmId } : {}),
        ...(typeof i.label === 'string' ? { label: i.label } : {}),
        ...(typeof i.sender === 'string' ? { sender: i.sender } : {}),
        ...(typeof i.imageVersion === 'string' ? { imageVersion: i.imageVersion } : {}),
        ...(typeof i.tenantSlot === 'number' ? { tenantSlot: i.tenantSlot } : {}),
        ...(typeof i.platformSlot === 'number' ? { platformSlot: i.platformSlot } : {}),
        ...(Array.isArray(i.holds) ? { holds: (i.holds as unknown[]).map(String) } : {}),
        ...(typeof i.reservedSeconds === 'number' ? { reservedSeconds: i.reservedSeconds } : {}),
        ...(i.quotas && typeof i.quotas === 'object' ? { quotas: i.quotas as Quotas } : {}),
        ...(typeof i.issue === 'number' ? { issue: i.issue } : {}),
        ...(typeof i.pullRequest === 'number' ? { pullRequest: i.pullRequest } : {}),
        ...(Array.isArray(i.agentKeys) ? { agentKeys: (i.agentKeys as unknown[]).map(String) } : {}),
        ...(jobTelemetrySnapshotOf(i.telemetrySnapshot) ? { telemetrySnapshot: jobTelemetrySnapshotOf(i.telemetrySnapshot)! } : {}),
        ...(typeof i.startedAt === 'number' ? { startedAt: i.startedAt } : {}),
        ...(typeof i.launchingAt === 'number' ? { launchingAt: i.launchingAt } : {}),
        ...(typeof i.stopRequestedAt === 'number' ? { stopRequestedAt: i.stopRequestedAt } : {}),
        ...(typeof i.releasedAt === 'number' ? { releasedAt: i.releasedAt } : {}),
        ...(i.activity && typeof i.activity === 'object' ? { activity: i.activity as JobActivity } : {}),
        ...(typeof i.stalledAt === 'number' ? { stalledAt: i.stalledAt } : {}),
      };
    },

    async attachMicrovm(jobId, microvmId) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: { pk: `JOB#${jobId}`, sk: 'META' },
            UpdateExpression: 'SET microvmId = :id',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(microvmId)',
            ExpressionAttributeValues: { ':id': microvmId },
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async getJobRetryClaim(job) {
      const out = await client.send(new GetCommand({ TableName: T, Key: jobSummaryKey(job), ConsistentRead: true }));
      const i = out.Item;
      if (!i || typeof i.retryReservedUntil !== 'number' || typeof i.retryChild !== 'string') return null;
      return { until: i.retryReservedUntil, child: i.retryChild };
    },

    async reserveJobRetry(job, token, now, until, child) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: jobSummaryKey(job),
            UpdateExpression: 'SET retryReservedUntil = :until, retryToken = :token, retryChild = :child',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND (attribute_not_exists(retryReservedUntil) OR retryReservedUntil < :now)',
            ExpressionAttributeValues: { ':until': until, ':token': token, ':now': now, ':child': child },
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async settleJobRetry(job, child, now) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: jobSummaryKey(job),
            UpdateExpression: 'SET retriedAs = :child REMOVE retryReservedUntil, retryToken, retryChild',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND retryChild = :child AND retryReservedUntil < :now',
            ExpressionAttributeValues: { ':child': child, ':now': now },
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async releaseJobRetry(job, token) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: jobSummaryKey(job),
            UpdateExpression: 'REMOVE retryReservedUntil, retryToken, retryChild',
            ConditionExpression: 'retryToken = :token',
            ExpressionAttributeValues: { ':token': token },
          }),
        );
      } catch (err) {
        // Not its holder any more (the claim ran out and another request has it), or the summary expired.
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
    },

    async markJobRetried(job, token, newJobId) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: jobSummaryKey(job),
            UpdateExpression: 'SET retriedAs = :n REMOVE retryReservedUntil, retryToken, retryChild',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(retriedAs) AND retryToken = :token',
            ExpressionAttributeValues: { ':n': newJobId, ':token': token },
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async setJobTelemetrySnapshot(jobId, snapshot) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: { pk: `JOB#${jobId}`, sk: 'META' },
            UpdateExpression: 'SET telemetrySnapshot = :s',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(telemetrySnapshot)',
            ExpressionAttributeValues: { ':s': snapshot },
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async recordJobActivity(jobId, activity) {
      await updateUnfinished(jobId, 'SET activity = :a', { ':a': activity });
    },
    async markStalled(jobId, observed, at) {
      try {
        // The whole report is compared: each has its own time, so any later one loses this.
        await client.send(new UpdateCommand({ TableName: T, Key: { pk: `JOB#${jobId}`, sk: 'META' }, UpdateExpression: 'SET stalledAt = :at, stopRequestedAt = :at',
          ConditionExpression: 'attribute_exists(pk) AND #status <> :finished AND attribute_not_exists(stopRequestedAt) AND activity = :observed',
          ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':at': at, ':finished': 'finished', ':observed': observed } }));
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return false;
        throw err;
      }
    },

    async finishJob(jobId, outcome, finish) {
      const key = { pk: `JOB#${jobId}`, sk: 'META' };
      const read = async () => (await client.send(new GetCommand({ TableName: T, Key: key, ConsistentRead: true }))).Item;
      const job = await read();
      if (!job) return null;
      if (job.status === 'finished') return typeof job.outcome === 'string' ? job.outcome : null;
      if (typeof job.installationId !== 'number' || typeof job.createdAt !== 'string') throw new Error('job metadata lacks a summary key');
      const summary = jobSummaryKey({ installationId: job.installationId, createdAt: job.createdAt, jobId });
      try {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Update: {
              ...summaryFinish(key, outcome, {}),
              ConditionExpression: 'attribute_exists(pk) AND #status <> :finished',
            } },
            { Update: summaryFinish(summary, outcome, finishFields({
              startedAt: typeof job.startedAt === 'number' ? job.startedAt : undefined,
              microvmId: typeof job.microvmId === 'string' ? job.microvmId : undefined,
            }, finish)) },
            ...(isFailure(outcome) ? [{ Update: {
              TableName: T,
              Key: monthKey(job.installationId, job.createdAt.slice(0, 7)),
              UpdateExpression: 'ADD failed :one SET #ttl = if_not_exists(#ttl, :ttl)',
              ExpressionAttributeNames: { '#ttl': 'ttl' },
              ExpressionAttributeValues: { ':one': 1, ':ttl': usageTtl(400) },
            } }] : []),
          ],
        }));
        return outcome;
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        const current = await read();
        if (!current) return null;
        if (current.status === 'finished' && typeof current.outcome === 'string') return current.outcome;
        throw err;
      }
    },

    async purgeTenantPartition(id) {
      // At the deadline: every row the TTL should have removed, including any an interrupted sweep
      // never reached. Strongly consistent, so nothing just written is missed. Safe to repeat.
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk',
            ExpressionAttributeValues: { ':pk': `TENANT#${id}` },
            ProjectionExpression: 'pk, sk, #ttl',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        for (const item of page.Items ?? []) await client.send(new DeleteCommand({ TableName: T, Key: { pk: item.pk, sk: item.sk } }));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
    },

    async markFirstJob(id, at) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: 'SET firstJobAt = :at',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(firstJobAt)',
            ExpressionAttributeValues: { ':at': at },
          }),
        );
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
    },

    async setTenantLimits(id, limits) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: limits ? 'SET limits = :limits' : 'REMOVE limits',
            ConditionExpression: 'attribute_exists(pk)',
            ...(limits ? { ExpressionAttributeValues: { ':limits': limits } } : {}),
          }),
        );
        return 'updated';
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return 'no_tenant';
      }
    },
    async setJobFinishedEvents(id, enabled) {
      try {
        await client.send(new UpdateCommand({
          TableName: T, Key: tenantKey(id),
          UpdateExpression: 'SET publishJobFinishedEvents = :enabled',
          ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
          ExpressionAttributeValues: { ':enabled': enabled, ':uninstalled': 'uninstalled' },
        }));
        return 'updated';
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        return 'no_tenant';
      }
    },
    async setAdminDisabled(id, disabled) {
      const notUninstalled = 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)';
      const missingOrUninstalled = async () => ((await getTenantItem(id, true)) ? 'uninstalled' : 'no_tenant');
      if (disabled) {
        try {
          await client.send(
            new UpdateCommand({
              TableName: T,
              Key: tenantKey(id),
              UpdateExpression: `SET #status = :disabled, adminDisabledAt = :at, adminDisabledBy = :by${disabled.reason ? ', adminDisabledReason = :reason' : ' REMOVE adminDisabledReason'}`,
              ConditionExpression: notUninstalled,
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':disabled': 'disabled',
                ':at': new Date().toISOString(),
                ':by': disabled.by,
                ':uninstalled': 'uninstalled',
                ...(disabled.reason ? { ':reason': disabled.reason } : {}),
              },
            }),
          );
          return 'updated';
        } catch (err) {
          if (!(err instanceof ConditionalCheckFailedException)) throw err;
          return missingOrUninstalled();
        }
      }
      // Enabled, by the state GitHub has it in now, each write conditioned on that state and
      // retried if GitHub changed it in between (a suspend or unsuspend racing the enable).
      for (let attempt = 0; attempt < 3; attempt++) {
        // Active on GitHub: active again.
        if (
          await tryUpdate({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: 'SET #status = :active REMOVE adminDisabledAt, adminDisabledBy, adminDisabledReason',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(disabledReason)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':active': 'active' },
          })
        ) {
          return 'updated';
        }
        // Suspended on GitHub: the admin's disable goes, and it stays disabled for the suspend.
        if (
          await tryUpdate({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: 'REMOVE adminDisabledAt, adminDisabledBy, adminDisabledReason',
            ConditionExpression: 'attribute_exists(pk) AND disabledReason = :suspended',
            ExpressionAttributeValues: { ':suspended': 'suspended' },
          })
        ) {
          return 'updated';
        }
        const item = await getTenantItem(id, true);
        if (!item) return 'no_tenant';
        if (item.disabledReason === 'uninstalled') return 'uninstalled';
      }
      throw new Error(`setAdminDisabled: tenant ${id} kept changing; try again`);
    },

    async listTenants() {
      const found: Tenant[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new ScanCommand({
            TableName: T,
            FilterExpression: 'sk = :meta AND begins_with(pk, :tenant)',
            ExpressionAttributeValues: { ':meta': 'META', ':tenant': 'TENANT#' },
            ExclusiveStartKey,
          }),
        );
        for (const item of page.Items ?? []) found.push(toTenant(item));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return found;
    },

    async listRecentJobs(id, limit): Promise<JobSummary[]> {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'JOB#' },
          ScanIndexForward: false,
          Limit: limit,
        }),
      );
      return (out.Items ?? []).map(toJobSummary);
    },
    async listJobStepModels(id) {
      const models: NonNullable<JobFinishDetail['steps']> = [];
      let cursor: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          FilterExpression: '#status = :finished AND ttl > :now',
          ProjectionExpression: 'detail.steps',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'JOB#', ':finished': 'finished', ':now': Math.floor(Date.now() / 1000) },
          ExclusiveStartKey: cursor,
        }));
        for (const item of page.Items ?? []) {
          models.push(...(stepsOf(item.detail?.steps) ?? []).filter((step) => step.runId && step.model));
        }
        cursor = page.LastEvaluatedKey;
      } while (cursor);
      return models;
    },

    async getJobSummary(id, jobId) {
      // The job's own record says when it was created, which is the summary's key; it is kept a
      // week past the job's end, the summary 30 days, so after that the tenant's summaries are
      // searched. Either way only this tenant's partition is read.
      const meta = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${jobId}`, sk: 'META' } }));
      if (meta.Item) {
        if (Number(meta.Item.installationId) !== id) return null;
        const out = await client.send(new GetCommand({ TableName: T, Key: jobSummaryKey({ installationId: id, createdAt: String(meta.Item.createdAt), jobId }) }));
        return out.Item && liveItem(out.Item) ? toJobSummary(out.Item) : null;
      }
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            FilterExpression: 'jobId = :job',
            ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'JOB#', ':job': jobId },
            ExclusiveStartKey,
          }),
        );
        const hit = (page.Items ?? []).find(liveItem);
        if (hit) return toJobSummary(hit);
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return null;
    },

    async recordDelivery(id, d: DeliveryRecord) {
      // Two rows of one attempt, with the same TTL: by time (the list), and by delivery id (a
      // job's history, its redeliveries included, without reading the tenant's whole month).
      const ttl = usageTtl(30);
      await client.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: T, Item: { pk: `TENANT#${id}`, sk: `DELIVERY#${d.at}#${d.deliveryId}`, ...d, ttl } } },
            { Put: { TableName: T, Item: { pk: `TENANT#${id}`, sk: `ATTEMPT#${d.deliveryId}#${d.at}`, ...d, ttl } } },
          ],
        }),
      );
    },

    async listDeliveriesOf(id, deliveryId) {
      const out: DeliveryRecord[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': `ATTEMPT#${deliveryId}#` },
            ExclusiveStartKey,
          }),
        );
        out.push(...(page.Items ?? []).filter(liveItem).map(toDelivery));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },

    async listDeliveries(id, limit) {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'DELIVERY#' },
          ScanIndexForward: false,
          Limit: limit,
        }),
      );
      return (out.Items ?? []).filter(liveItem).map(toDelivery);
    },

    async setSuspended(id, suspended) {
      if (suspended) {
        const updated = await tryUpdate({
          TableName: T,
          Key: tenantKey(id),
          UpdateExpression: 'SET #status = :disabled, disabledReason = :suspended',
          // Never over an uninstall, whatever order GitHub delivers events in.
          ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':disabled': 'disabled', ':suspended': 'suspended', ':uninstalled': 'uninstalled' },
        });
        if (updated) return 'updated';
        return (await getTenantItem(id, true)) ? 'uninstalled' : 'no_tenant';
      }
      // Unsuspended, by the state the tenant is in now: every write is conditioned on that state
      // (never over an uninstall), and retried if an admin or GitHub changed it in between.
      for (let attempt = 0; attempt < 3; attempt++) {
        // Disabled by an admin: only GitHub's reason goes, and it stays disabled.
        if (
          await tryUpdate({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: 'REMOVE disabledReason',
            ConditionExpression: 'attribute_exists(adminDisabledAt) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
            ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
          })
        ) {
          return 'updated';
        }
        // Otherwise active again.
        if (
          await tryUpdate({
            TableName: T,
            Key: tenantKey(id),
            UpdateExpression: 'SET #status = :active REMOVE disabledReason',
            ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled) AND attribute_not_exists(adminDisabledAt)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':active': 'active', ':uninstalled': 'uninstalled' },
          })
        ) {
          return 'updated';
        }
        const item = await getTenantItem(id, true);
        if (!item) return 'no_tenant';
        if (item.disabledReason === 'uninstalled') return 'uninstalled';
      }
      throw new Error(`setSuspended: tenant ${id} kept changing; retry the delivery`);
    },

    async getMember(id, sub) {
      const out = await client.send(new GetCommand({ TableName: T, Key: memberKey(id, sub) }));
      return out.Item ? toMember(out.Item) : null;
    },

    async listMemberships(sub) {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          IndexName: 'GSI1',
          KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
          ExpressionAttributeValues: { ':pk': `USER#${sub}`, ':prefix': 'TENANT#' },
        }),
      );
      return (out.Items ?? []).map(toMember);
    },

    async createConfigVersion(id, meta) {
      // Versions only grow: the next number after the highest there is, claimed with a
      // conditional put (a concurrent publish that took it makes this one try the next), in one
      // transaction with a check that the tenant is not uninstalled.
      for (let attempt = 0; attempt < 5; attempt++) {
        const last = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'CONFIG#' },
            ScanIndexForward: false,
            Limit: 1,
            ConsistentRead: true,
          }),
        );
        const version = (typeof last.Items?.[0]?.version === 'number' ? last.Items[0].version : 0) + 1;
        try {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  ConditionCheck: {
                    TableName: T,
                    Key: tenantKey(id),
                    ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                    ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
                  },
                },
                {
                  Put: {
                    TableName: T,
                    Item: { ...configKey(id, version), ...meta, installationId: id, version, status: 'pending' },
                    ConditionExpression: 'attribute_not_exists(pk)',
                  },
                },
              ],
            }),
          );
          return version;
        } catch (err) {
          if (!(err instanceof TransactionCanceledException)) throw err;
          const [tenant, config] = err.CancellationReasons ?? [];
          if (tenant?.Code === 'ConditionalCheckFailed') return (await getTenantItem(id, true)) ? 'uninstalled' : 'no_tenant';
          if (config?.Code !== 'ConditionalCheckFailed') throw err;
          // Taken by a concurrent publish: try the next number.
        }
      }
      throw new Error(`createConfigVersion: tenant ${id} kept publishing concurrently; try again`);
    },

    async markConfigReady(id, version) {
      await client.send(
        new UpdateCommand({
          TableName: T,
          Key: configKey(id, version),
          UpdateExpression: 'SET #status = :ready',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':ready': 'ready' },
        }),
      );
    },

    async activateConfig(id, version, options) {
      const expected = options?.expectedActive;
      // With an expected version, it must still be the active one (or none must be, for null).
      const sameBase = expected === undefined ? '' : expected === null ? ' AND attribute_not_exists(activeConfigVersion)' : ' AND activeConfigVersion = :expected';
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: T,
                  Key: configKey(id, version),
                  ConditionExpression: '#status = :ready',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: { ':ready': 'ready' },
                },
              },
              {
                Update: {
                  TableName: T,
                  Key: tenantKey(id),
                  UpdateExpression: 'SET activeConfigVersion = :v',
                  // Only ever forward: a slow publish finishing after a later one must not move it back.
                  ConditionExpression:
                    'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled) AND (attribute_not_exists(activeConfigVersion) OR activeConfigVersion < :v)' +
                    sameBase,
                  ExpressionAttributeValues: { ':v': version, ':uninstalled': 'uninstalled', ...(typeof expected === 'number' ? { ':expected': expected } : {}) },
                },
              },
            ],
          }),
        );
        return 'activated';
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        const [config, tenant] = err.CancellationReasons ?? [];
        if (config?.Code === 'ConditionalCheckFailed') return 'not_ready';
        if (tenant?.Code === 'ConditionalCheckFailed') {
          const item = await getTenantItem(id, true);
          if (!item) return 'no_tenant';
          if (item.disabledReason === 'uninstalled') return 'uninstalled';
          const current = typeof item.activeConfigVersion === 'number' ? item.activeConfigVersion : null;
          if (current !== null && current >= version) return 'superseded';
          return expected !== undefined && current !== expected ? 'changed' : 'superseded';
        }
        throw err;
      }
    },

    async listConfigVersions(id) {
      const out: ConfigVersion[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'CONFIG#' },
            ExclusiveStartKey,
          }),
        );
        for (const i of page.Items ?? []) out.push(toConfigVersion(id, i));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out.sort((a, b) => a.version - b.version);
    },

    async getConfigVersion(id, version, options) {
      const out = await client.send(new GetCommand({ TableName: T, Key: configKey(id, version), ConsistentRead: options?.consistent === true }));
      return out.Item ? toConfigVersion(id, out.Item) : null;
    },

    async putConsoleStart(start, at) {
      try {
        await client.send(new PutCommand({
          TableName: T,
          Item: { ...pendingStartKey(start.installationId, start.repositoryId, start.issue, start.label), ...start, ttl: Math.ceil(start.expiresAt / 1000) },
          // One live request per issue and label: an expired one (DynamoDB deletes lazily) counts as none.
          ConditionExpression: 'attribute_not_exists(pk) OR expiresAt <= :now',
          ExpressionAttributeValues: { ':now': at },
        }));
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return false;
        throw err;
      }
    },

    async takeConsoleStart(id, repositoryId, issue, label, deliveryId, at) {
      const key = consoleStartKey(id, repositoryId, issue, label);
      const takenOf = async () => {
        const out = await client.send(new GetCommand({ TableName: T, Key: takenStartKey(id, deliveryId), ConsistentRead: true }));
        const start = out.Item ? consoleStartOf(out.Item) : null;
        return start && consoleStartKey(start.installationId, start.repositoryId, start.issue, start.label) === key ? start : null;
      };
      const before = await client.send(new GetCommand({ TableName: T, Key: takenStartKey(id, deliveryId), ConsistentRead: true }));
      if (before.Item) return takenOf();
      const found = await client.send(new GetCommand({ TableName: T, Key: pendingStartKey(id, repositoryId, issue, label), ConsistentRead: true }));
      const pending = found.Item ? consoleStartOf(found.Item) : null;
      if (!pending || pending.expiresAt <= at) return null;
      const taken: ConsoleStart = { ...pending, deliveryId };
      try {
        // Moved, not copied: the pending record goes with the take, so no other delivery can take it.
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: T, Key: pendingStartKey(id, repositoryId, issue, label),
              ConditionExpression: 'requestId = :r AND expiresAt > :now', ExpressionAttributeValues: { ':r': pending.requestId, ':now': at } } },
            { Put: { TableName: T, Item: { ...takenStartKey(id, deliveryId), ...taken, ttl: Math.ceil((at + CONSOLE_START_CLAIMED_MS) / 1000) },
              ConditionExpression: 'attribute_not_exists(pk)' } },
          ],
        }));
        return taken;
      } catch (err) {
        // Another launch of this same delivery took it first, or another delivery did.
        if (err instanceof TransactionCanceledException) return takenOf();
        throw err;
      }
    },

    async dropConsoleStart(id, repositoryId, issue, label, requestId) {
      try {
        await client.send(new DeleteCommand({ TableName: T, Key: pendingStartKey(id, repositoryId, issue, label),
          ConditionExpression: 'requestId = :r', ExpressionAttributeValues: { ':r': requestId } }));
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
    },

    async claimDelivery(id, deliveryId, expiresAt, jobId) {
      // DynamoDB deletes expired items lazily, so an expired claim counts as none.
      const now = Math.floor(Date.now() / 1000);
      try {
        await client.send(
          new PutCommand({
            TableName: T,
            Item: { ...deliveryKey(id, deliveryId), installationId: id, deliveryId, jobId, ttl: Math.ceil(expiresAt / 1000) },
            ConditionExpression: 'attribute_not_exists(pk) OR #ttl < :now',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':now': now },
          }),
        );
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return false;
        throw err;
      }
    },

    async startJob(job, holdUntil): Promise<StartResult> {
      const gates = workflowAdmissionChecks(T, job);
      const ttl = Math.ceil(holdUntil / 1000);
      const slots = jobSlotKeys(job);
      const monthLimit = job.quotas ? job.quotas.microvmMinutesPerMonth * 60 : undefined;
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: T,
                  Key: { pk: `JOB#${job.jobId}`, sk: 'META' },
                  UpdateExpression: 'SET startedAt = :at',
                  // Never a finished job, or one whose microVM was asked to stop: a finish or a
                  // terminate that won the race leaves nothing to serve.
                  ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(startedAt) AND attribute_not_exists(stopRequestedAt) AND #status <> :finished',
                  ExpressionAttributeNames: { '#status': 'status' },
                  ExpressionAttributeValues: { ':at': Date.now(), ':finished': 'finished' },
                },
              },
              holdItem(deliveryKey(job.installationId, job.deliveryId), job.jobId, ttl, { installationId: job.installationId, deliveryId: job.deliveryId }),
              ...slots.map((key) => holdItem(key, job.jobId, ttl, slotExtra(key, job.holds))),
              ...(job.reservedSeconds
                ? [
                    {
                      Update: {
                        TableName: T,
                        Key: monthKey(job.installationId, job.createdAt.slice(0, 7)),
                        UpdateExpression: 'ADD seconds :seconds SET #ttl = if_not_exists(#ttl, :ttl)',
                        // The month's quota, checked with the charge: launches that passed the
                        // launcher's check together cannot all be charged on the same remainder.
                        ...(monthLimit !== undefined ? { ConditionExpression: 'attribute_not_exists(seconds) OR seconds < :limit' } : {}),
                        ExpressionAttributeNames: { '#ttl': 'ttl' },
                        ExpressionAttributeValues: { ':seconds': job.reservedSeconds, ':ttl': usageTtl(400), ...(monthLimit !== undefined ? { ':limit': monthLimit } : {}) },
                      },
                    },
                  ]
                : []),
              ...gates,
            ],
          }),
        );
        return { result: 'started' };
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        if (gates.some((_, i) => cancelledAt(err, 2 + slots.length + (job.reservedSeconds ? 1 : 0) + i))) return { result: 'retired' };
        if (cancelledAt(err, 0)) {
          const current = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${job.jobId}`, sk: 'META' }, ConsistentRead: true }));
          const retired = !current.Item || current.Item.status === 'finished' || current.Item.stopRequestedAt !== undefined;
          return { result: retired ? 'retired' : 'already' };
        }
        if (cancelledAt(err, 1)) return { result: 'superseded' };
        if (job.tenantSlot !== undefined && cancelledAt(err, 2)) return { result: 'throttled', limit: 'concurrent_jobs' };
        if (job.platformSlot !== undefined && cancelledAt(err, 2 + (job.tenantSlot !== undefined ? 1 : 0))) return { result: 'throttled', limit: 'platform_concurrency' };
        if (cancelledAt(err, 2 + slots.length)) return { result: 'throttled', limit: 'microvm_minutes' };
        throw err;
      }
    },

    async markStopping(jobId) {
      try {
        await client.send(
          new UpdateCommand({
            TableName: T,
            Key: { pk: `JOB#${jobId}`, sk: 'META' },
            UpdateExpression: 'SET stopRequestedAt = :at',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(stopRequestedAt)',
            ExpressionAttributeValues: { ':at': Date.now() },
          }),
        );
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
    },

    async requestJobStop(job, stop, subjects) {
      try {
        await client.send(new TransactWriteCommand({ TransactItems: [
          { Update: { TableName: T, Key: { pk: `JOB#${job.jobId}`, sk: 'META' },
            UpdateExpression: 'SET #stop = :stop, stopRequestedAt = if_not_exists(stopRequestedAt, :at)',
            ConditionExpression: 'installationId = :installation AND attribute_not_exists(releasedAt) AND attribute_not_exists(#stop)',
            ExpressionAttributeNames: { '#stop': 'stop' },
            ExpressionAttributeValues: { ':stop': stop, ':at': stop.requestedAt, ':installation': job.installationId } } },
          { Update: { TableName: T, Key: jobSummaryKey(job), UpdateExpression: 'SET #stop = :stop',
            ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeNames: { '#stop': 'stop' }, ExpressionAttributeValues: { ':stop': stop } } },
          // No TTL: a pause lasts until an owner resumes it, and holds what resuming needs.
          ...[...new Set(subjects)].map((subject) => ({ Put: { TableName: T,
            Item: { pk: `TENANT#${job.installationId}`, sk: `PAUSE#${job.repositoryId}#${subject}`, jobId: job.jobId, at: stop.requestedAt, by: stop.by, reason: stop.reason, subjects: [...new Set(subjects)], ...pausedOf(job) } } })),
        ] }));
      } catch (err) {
        if (!(err instanceof TransactionCanceledException) || !cancelledAt(err, 0)) throw err;
      }
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${job.jobId}`, sk: 'META' }, ConsistentRead: true }));
      return out.Item ? out.Item as Job : null;
    },
    async recordJobStop(job, progress) {
      const names: Record<string, string> = { '#stop': 'stop' };
      const values: Record<string, unknown> = {};
      const sets = Object.entries(progress).filter(([, v]) => v !== undefined).map(([k, v]) => {
        names[`#${k}`] = k;
        values[`:${k}`] = v;
        return `#stop.#${k} = ${k === 'confirmedAt' ? `if_not_exists(#stop.#${k}, :${k})` : `:${k}`}`;
      });
      if (!sets.length) return;
      await client.send(new TransactWriteCommand({ TransactItems: [ { pk: `JOB#${job.jobId}`, sk: 'META' }, jobSummaryKey(job) ].map((Key) => ({
        Update: { TableName: T, Key, UpdateExpression: `SET ${sets.join(', ')}`, ConditionExpression: 'attribute_exists(#stop)',
          ExpressionAttributeNames: names, ExpressionAttributeValues: values },
      })) }));
    },
    async getWorkflowPause(id, repo, subject) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `PAUSE#${repo}#${subject}` }, ConsistentRead: true }));
      return out.Item ? pauseItem(out.Item) : null;
    },
    async listWorkflowPauses(id, limit) {
      const out: HeldPause[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({ TableName: T, KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'PAUSE#' }, ...(start ? { ExclusiveStartKey: start } : {}) }));
        for (const i of page.Items ?? []) {
          const [, repo, subject] = String(i.sk).split('#');
          if (Number.isSafeInteger(Number(repo)) && Number.isSafeInteger(Number(subject))) out.push({ ...pauseItem(i), repositoryId: Number(repo), subject: Number(subject) });
        }
        start = page.LastEvaluatedKey;
      } while (start && out.length < limit);
      return out.slice(0, limit);
    },
    async confirmWorkflowPause(job, subjects, confirmedAt) {
      for (const n of new Set(subjects)) {
        try {
          await client.send(new UpdateCommand({ TableName: T, Key: { pk: `TENANT#${job.installationId}`, sk: `PAUSE#${job.repositoryId}#${n}` },
            UpdateExpression: 'SET confirmedAt = if_not_exists(confirmedAt, :at)', ConditionExpression: 'jobId = :job',
            ExpressionAttributeValues: { ':at': confirmedAt, ':job': job.jobId } }));
        } catch (err) {
          // Not this job's pause (none, or a newer one): nothing to confirm.
          if (!(err instanceof ConditionalCheckFailedException)) throw err;
        }
      }
    },
    async resumeWorkflowPause(id, repo, pause, subjects, by, at) {
      const all = [...new Set(subjects)];
      try {
        await client.send(new TransactWriteCommand({ TransactItems: [
          // Exactly this pause, on each subject; a subject already gone is fine, another pause is not.
          ...all.map((n) => ({ Delete: { TableName: T, Key: { pk: `TENANT#${id}`, sk: `PAUSE#${repo}#${n}` },
            ConditionExpression: 'attribute_not_exists(pk) OR (jobId = :job AND #at = :pat)', ExpressionAttributeNames: { '#at': 'at' },
            ExpressionAttributeValues: { ':job': pause.jobId, ':pat': pause.at } } })),
          // Who resumed it, kept for good, independent of the job's records. The first resume stands.
          { Put: { TableName: T, Item: { pk: `TENANT#${id}`, sk: `PAUSELOG#${repo}#${pause.jobId}#${pause.at}`, jobId: pause.jobId, at: pause.at, resumedAt: at, resumedBy: by, subjects: all },
            ConditionExpression: 'attribute_not_exists(pk)' } },
        ] }));
      } catch (error) {
        if (!(error instanceof TransactionCanceledException)) throw error;
        const reasons = error.CancellationReasons ?? [];
        // A newer pause holds a subject: nothing changed.
        if (reasons.slice(0, all.length).some((r) => r.Code === 'ConditionalCheckFailed')) return false;
        // Resumed already (the audit exists): resume what is left, without a second audit.
        if (reasons[all.length]?.Code !== 'ConditionalCheckFailed') throw error;
        if (all.length) try {
          await client.send(new TransactWriteCommand({ TransactItems: all.map((n) => ({ Delete: { TableName: T, Key: { pk: `TENANT#${id}`, sk: `PAUSE#${repo}#${n}` },
            ConditionExpression: 'attribute_not_exists(pk) OR (jobId = :job AND #at = :pat)', ExpressionAttributeNames: { '#at': 'at' },
            ExpressionAttributeValues: { ':job': pause.jobId, ':pat': pause.at } } })) }));
        } catch (again) {
          if (again instanceof TransactionCanceledException && again.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')) return false;
          throw again;
        }
      }
      // The job's own records, where they still exist, say so too: a projection of the durable
      // audit, best effort, since the resume has happened. Its summary is found through the pause
      // (it holds the job's creation time) even once META is gone; either may have expired.
      try {
        const job = await client.send(new GetCommand({ TableName: T, Key: { pk: `JOB#${pause.jobId}`, sk: 'META' }, ConsistentRead: true }));
        const createdAt = job.Item?.installationId === id ? String(job.Item.createdAt) : pause.jobCreatedAt;
        const keys = [
          ...(job.Item?.installationId === id ? [{ pk: `JOB#${pause.jobId}`, sk: 'META' }] : []),
          ...(createdAt ? [jobSummaryKey({ installationId: id, createdAt, jobId: pause.jobId })] : []),
        ];
        for (const Key of keys) {
          try {
            await client.send(new UpdateCommand({ TableName: T, Key,
              UpdateExpression: 'SET #stop.#at = if_not_exists(#stop.#at, :at), #stop.#by = if_not_exists(#stop.#by, :by)', ConditionExpression: 'attribute_exists(#stop)',
              ExpressionAttributeNames: { '#stop': 'stop', '#at': 'resumedAt', '#by': 'resumedBy' }, ExpressionAttributeValues: { ':at': at, ':by': by } }));
          } catch (err) {
            if (!(err instanceof ConditionalCheckFailedException)) throw err;
          }
        }
      } catch (err) {
        console.log(JSON.stringify({ installationId: id, jobId: pause.jobId, warning: 'workflow resumed; marking the job record resumed failed (the pause audit is authoritative)', name: (err as Error)?.name }));
      }
      return true;
    },
    async pauseWorkflowSubjects(id, repo, pause, subjects) {
      const all = [...new Set(subjects)];
      try {
        // No TTL, like a stop's pause: it lasts until someone resumes it.
        await client.send(new TransactWriteCommand({ TransactItems: all.map((n) => ({ Put: { TableName: T,
          Item: { pk: `TENANT#${id}`, sk: `PAUSE#${repo}#${n}`, ...pause, subjects: all },
          ConditionExpression: 'attribute_not_exists(pk)' } })) }));
        return 'paused';
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')) return 'held';
        throw err;
      }
    },
    async takeOverPause(id, repo, expected, next, held, added) {
      const heldSet = [...new Set(held)];
      const addedSet = [...new Set(added)].filter((n) => !heldSet.includes(n));
      const item = (n: number) => ({ pk: `TENANT#${id}`, sk: `PAUSE#${repo}#${n}`, ...next });
      try {
        // No TTL, like every pause.
        await client.send(new TransactWriteCommand({ TransactItems: [
          // As confirmed as it was read: a confirmation written since (confirmWorkflowPause) fails
          // the takeover, which is then retried from a fresh read, rather than being overwritten.
          ...heldSet.map((n) => ({ Put: { TableName: T, Item: item(n),
            ConditionExpression: expected.confirmedAt === undefined ? 'jobId = :job AND #at = :pat AND attribute_not_exists(confirmedAt)' : 'jobId = :job AND #at = :pat AND confirmedAt = :confirmed',
            ExpressionAttributeNames: { '#at': 'at' },
            ExpressionAttributeValues: { ':job': expected.jobId, ':pat': expected.at, ...(expected.confirmedAt === undefined ? {} : { ':confirmed': expected.confirmedAt }) } } })),
          ...addedSet.map((n) => ({ Put: { TableName: T, Item: item(n), ConditionExpression: 'attribute_not_exists(pk)' } })),
        ] }));
        return true;
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.some((r) => r.Code === 'ConditionalCheckFailed')) return false;
        throw err;
      }
    },
    async claimControlCommand(record) {
      try {
        await client.send(new PutCommand({ TableName: T,
          Item: { pk: `TENANT#${record.installationId}`, sk: `CONTROL#${record.repositoryId}#${record.commentId}`, ...record, ttl: Math.floor(Date.now() / 1000) + CONTROL_RETENTION_S },
          ConditionExpression: 'attribute_not_exists(pk)' }));
        return true;
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return false;
        throw err;
      }
    },
    async finishControlCommand(record, outcome, message) {
      await client.send(new UpdateCommand({ TableName: T, Key: { pk: `TENANT#${record.installationId}`, sk: `CONTROL#${record.repositoryId}#${record.commentId}` },
        UpdateExpression: 'SET outcome = :o, #message = :m', ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#message': 'message' }, ExpressionAttributeValues: { ':o': outcome, ':m': message } }));
    },
    async getControlCommand(id, repo, commentId) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `CONTROL#${repo}#${commentId}` }, ConsistentRead: true }));
      if (!out.Item || !liveItem(out.Item)) return null;
      const { pk: _pk, sk: _sk, ttl: _ttl, ...record } = out.Item;
      return record as ControlCommandRecord;
    },
    async getPauseResume(id, repo, pause) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `PAUSELOG#${repo}#${pause.jobId}#${pause.at}` }, ConsistentRead: true }));
      return out.Item ? { resumedAt: Number(out.Item.resumedAt), resumedBy: String(out.Item.resumedBy), subjects: Array.isArray(out.Item.subjects) ? out.Item.subjects.map(Number) : [] } : null;
    },
    async holdSlots(job, until) {
      const ttl = Math.ceil(until / 1000);
      let all = true;
      for (const key of jobSlotKeys(job)) {
        try {
          // Only while the job is not released, in the same transaction: a hold made from a read
          // taken before a release (a slow reconciliation) cannot bring its slots back.
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  ConditionCheck: {
                    TableName: T,
                    Key: { pk: `JOB#${job.jobId}`, sk: 'META' },
                    ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(releasedAt)',
                  },
                },
                holdItem(key, job.jobId, ttl, slotExtra(key, job.holds)),
              ],
            }),
          );
        } catch (err) {
          if (!(err instanceof TransactionCanceledException)) throw err;
          // Released (or gone): nothing to hold any more.
          if (cancelledAt(err, 0)) return true;
          // Another job's live slot: not this one's to hold.
          if (cancelledAt(err, 1)) all = false;
          else throw err;
        }
      }
      return all;
    },

    async listActiveJobs(): Promise<ActiveJob[]> {
      const entries: ActiveJob[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': 'PLATFORM#ACTIVE', ':prefix': 'JOB#' },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        for (const i of page.Items ?? []) {
          if (typeof i.jobId !== 'string') continue;
          entries.push({
            jobId: i.jobId,
            installationId: Number(i.installationId),
            tenantSlot: Number(i.tenantSlot),
            platformSlot: Number(i.platformSlot),
            day: String(i.day),
            month: String(i.month),
            // An entry without a phase may have a microVM: treat it as launching.
            phase: i.phase === 'reserved' ? 'reserved' : 'launching',
            reservedAt: Number(i.reservedAt ?? 0),
            expiresAt: Number(i.expiresAt ?? (typeof i.ttl === 'number' ? i.ttl * 1000 : 0)),
          });
        }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return entries;
    },

    async forgetActiveJob(entry) {
      for (const key of jobSlotKeys(entry)) await deleteIfHeld(key, entry.jobId);
      await client.send(new DeleteCommand({ TableName: T, Key: activeKey(entry.jobId) }));
    },

    async heldSlots(scope) {
      return (await heldSlotItems(scope === 'platform' ? PLATFORM : `TENANT#${scope}`)).map((s) => s.n);
    },

    async heldLimits(id) {
      return countHolds((await heldSlotItems(`TENANT#${id}`)).map((s) => s.holds));
    },

    async listPlatformSlots() {
      const now = Math.floor(Date.now() / 1000);
      const held: { jobId: string; expiresAt: number }[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
            ExpressionAttributeValues: { ':pk': PLATFORM, ':prefix': 'SLOT#' },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        for (const item of page.Items ?? []) {
          if (typeof item.ttl === 'number' && item.ttl >= now && typeof item.jobId === 'string') held.push({ jobId: item.jobId, expiresAt: item.ttl * 1000 });
        }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return held;
    },

    async releaseJob(job, refund) {
      // Marked once, with the refund: a repeated release refunds nothing. Released is retired too:
      // a delayed start can never admit it (stopRequestedAt, which start and serving check).
      const mark = {
        TableName: T,
        Key: { pk: `JOB#${job.jobId}`, sk: 'META' },
        UpdateExpression: 'SET releasedAt = :at, stopRequestedAt = if_not_exists(stopRequestedAt, :at)',
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(releasedAt)',
        ExpressionAttributeValues: { ':at': Date.now() },
      };
      try {
        if (refund && refund.seconds > 0) {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                { Update: mark },
                {
                  Update: {
                    TableName: T,
                    Key: monthKey(job.installationId, refund.month),
                    UpdateExpression: 'ADD seconds :refund',
                    ExpressionAttributeValues: { ':refund': -refund.seconds },
                  },
                },
              ],
            }),
          );
        } else {
          await client.send(new UpdateCommand(mark));
        }
      } catch (err) {
        const already = err instanceof ConditionalCheckFailedException || (err instanceof TransactionCanceledException && cancelledAt(err, 0));
        if (!already) throw err;
      }
      // After the refund: a failure here leaves the slots to run out, never a refund undone, and
      // the active entry for the next reconciliation to finish.
      for (const key of jobSlotKeys(job)) await deleteIfHeld(key, job.jobId);
      await client.send(new DeleteCommand({ TableName: T, Key: activeKey(job.jobId) }));
    },

    async releaseJobSlots(job) {
      for (const key of jobSlotKeys(job)) await deleteIfHeld(key, job.jobId);
    },

    async reserveJob({ installationId: id, jobId, holdUntil, day, month, quotas, limits = {} }) {
      const names = Object.keys(limits);
      const ttl = Math.ceil(holdUntil / 1000);
      // A slot another launch took between the read and the write: look again.
      // Jobs that start together all want the tenant's lowest free slot, and each round lets one
      // through, so the more jobs may run at once the more rounds the last of them needs.
      const attempts = 3 + quotas.concurrentJobs;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 1) await new Promise((r) => setTimeout(r, Math.random() * 50));
        // The guard is read before the slots it covers: a reservation in between moves it on.
        const guard = names.length ? Number((await client.send(new GetCommand({ TableName: T, Key: limitGuardKey(id), ConsistentRead: true }))).Item?.version ?? 0) : 0;
        const held = await heldSlotItems(`TENANT#${id}`);
        const tenantSlot = lowestFreeSlot(held.map((s) => s.n), quotas.concurrentJobs);
        if (tenantSlot === null) return { ok: false, limit: 'concurrent_jobs' };
        const holders = holdersAtLimit(limits, held);
        if (Object.keys(holders).length) return { ok: false, limit: 'agent_concurrency', holders };
        const platformSlot = await freePlatformSlot(quotas.platformConcurrentJobs);
        if (platformSlot === null) return { ok: false, limit: 'platform_concurrency' };
        const take = (key: { pk: string; sk: string }) => ({
          Put: {
            TableName: T,
            Item: { ...key, ...slotExtra(key, names), jobId, ttl },
            ConditionExpression: 'attribute_not_exists(pk) OR #ttl < :now',
            ExpressionAttributeNames: { '#ttl': 'ttl' },
            ExpressionAttributeValues: { ':now': Math.floor(Date.now() / 1000) },
          },
        });
        try {
          await client.send(
            new TransactWriteCommand({
              TransactItems: [
                take(tenantSlotKey(id, tenantSlot)),
                take(platformSlotKey(platformSlot)),
                {
                  Update: {
                    TableName: T,
                    Key: dayKey(id, day),
                    UpdateExpression: 'ADD jobs :one SET #ttl = if_not_exists(#ttl, :ttl)',
                    ConditionExpression: 'attribute_not_exists(jobs) OR jobs < :limit',
                    ExpressionAttributeNames: { '#ttl': 'ttl' },
                    ExpressionAttributeValues: { ':one': 1, ':ttl': usageTtl(40), ':limit': quotas.jobsPerDay },
                  },
                },
                {
                  Update: {
                    TableName: T,
                    Key: monthKey(id, month),
                    UpdateExpression: 'ADD jobs :one SET #ttl = if_not_exists(#ttl, :ttl)',
                    ConditionExpression: 'attribute_not_exists(seconds) OR seconds < :limit',
                    ExpressionAttributeNames: { '#ttl': 'ttl' },
                    ExpressionAttributeValues: { ':one': 1, ':ttl': usageTtl(400), ':limit': quotas.microvmMinutesPerMonth * 60 },
                  },
                },
                // With the long leases: reconciliation finds this reservation even if the launch
                // stops before anything else is written.
                {
                  Put: {
                    TableName: T,
                    Item: {
                      ...activeKey(jobId),
                      jobId,
                      installationId: id,
                      tenantSlot,
                      platformSlot,
                      day,
                      month,
                      phase: 'reserved',
                      reservedAt: Date.now(),
                      expiresAt: holdUntil,
                      ttl: ttl + 7 * 24 * 3600,
                    },
                  },
                },
                ...(names.length
                  ? [{
                      Put: {
                        TableName: T,
                        Item: { ...limitGuardKey(id), version: guard + 1 },
                        ConditionExpression: 'attribute_not_exists(pk) OR #version = :guard',
                        ExpressionAttributeNames: { '#version': 'version' },
                        ExpressionAttributeValues: { ':guard': guard },
                      },
                    }]
                  : []),
              ],
            }),
          );
          return { ok: true, tenantSlot, platformSlot };
        } catch (err) {
          if (!(err instanceof TransactionCanceledException)) throw err;
          if (cancelledAt(err, 2)) return { ok: false, limit: 'jobs_per_day' };
          if (cancelledAt(err, 3)) return { ok: false, limit: 'microvm_minutes' };
        }
      }
      throw new Error(`reserveJob: the slots of tenant ${id} kept changing; retry the delivery`);
    },

    async cancelReservation(r, phase, retire) {
      // The counts go back with the entry's delete, in one transaction, only while the entry is
      // there in that phase: a retried or concurrent cancel (two reconciliations) gives back nothing.
      let outcome: 'cancelled' | 'gone' | 'mismatch' = 'cancelled';
      // An admin's release retires the job with it: a launch that finds its reservation gone then
      // finds the job finished, with the admin's outcome (first outcome kept, as finishJob keeps it).
      const finished = {
        UpdateExpression: 'SET #status = :finished, outcome = if_not_exists(outcome, :outcome), stopRequestedAt = if_not_exists(stopRequestedAt, :at)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':finished': 'finished', ':outcome': retire?.outcome, ':at': Date.now() },
      };
      const retiring = retire
        ? [
            { Update: { TableName: T, Key: { pk: `JOB#${retire.job.jobId}`, sk: 'META' }, ConditionExpression: 'attribute_exists(pk)', ...finished } },
            {
              Update: {
                TableName: T,
                Key: jobSummaryKey(retire.job),
                UpdateExpression: 'SET #status = :finished, outcome = if_not_exists(outcome, :outcome), finishedAt = if_not_exists(finishedAt, :finishedAt)',
                ConditionExpression: 'attribute_exists(pk)',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: { ':finished': 'finished', ':outcome': retire.outcome, ':finishedAt': new Date().toISOString() },
              },
            },
          ]
        : [];
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: T,
                  Key: activeKey(r.jobId),
                  ConditionExpression: 'attribute_exists(pk) AND phase = :phase',
                  ExpressionAttributeValues: { ':phase': phase },
                },
              },
              ...[dayKey(r.installationId, r.day), monthKey(r.installationId, r.month)].map((key) => ({
                Update: { TableName: T, Key: key, UpdateExpression: 'ADD jobs :minus', ExpressionAttributeValues: { ':minus': -1 } },
              })),
              ...retiring,
            ],
          }),
        );
      } catch (err) {
        if (!(err instanceof TransactionCanceledException && cancelledAt(err, 0))) throw err;
        const entry = await client.send(new GetCommand({ TableName: T, Key: activeKey(r.jobId), ConsistentRead: true }));
        outcome = entry.Item ? 'mismatch' : 'gone';
      }
      // A launch moved it on: its slots are a live microVM's, not this cancel's to free.
      if (outcome === 'mismatch') return outcome;
      // Owner-checked, so safe to repeat: a cancel cut short after its transaction finishes here.
      await deleteIfHeld(tenantSlotKey(r.installationId, r.tenantSlot), r.jobId);
      await deleteIfHeld(platformSlotKey(r.platformSlot), r.jobId);
      return outcome;
    },

    async recordThrottle(id, month, notice) {
      await client.send(
        new UpdateCommand({
          TableName: T,
          Key: monthKey(id, month),
          UpdateExpression: 'ADD throttled :one SET #ttl = if_not_exists(#ttl, :ttl)',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': 1, ':ttl': usageTtl(400) },
        }),
      );
      if (!notice) return false;
      try {
        await client.send(
          new PutCommand({
            TableName: T,
            Item: { pk: `TENANT#${id}`, sk: `NOTICE#${notice.repositoryId}#${notice.issue}#${notice.day}`, ttl: usageTtl(2) },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
        return true;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        return false;
      }
    },

    async getUsage(id, day, month) {
      const [d, m] = await Promise.all([
        client.send(new GetCommand({ TableName: T, Key: dayKey(id, day) })),
        client.send(new GetCommand({ TableName: T, Key: monthKey(id, month) })),
      ]);
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      return {
        day,
        jobsToday: n(d.Item?.jobs),
        month,
        jobsThisMonth: n(m.Item?.jobs),
        microvmSecondsThisMonth: n(m.Item?.seconds),
        throttledThisMonth: n(m.Item?.throttled),
        failedThisMonth: n(m.Item?.failed),
      };
    },

    async getDeliveryClaim(id, deliveryId) {
      const out = await client.send(new GetCommand({ TableName: T, Key: deliveryKey(id, deliveryId), ConsistentRead: true }));
      const i = out.Item;
      // Expired claims count as none (DynamoDB deletes them lazily), as claimDelivery treats them.
      if (!i || typeof i.jobId !== 'string' || typeof i.ttl !== 'number' || i.ttl < Math.floor(Date.now() / 1000)) return null;
      return { jobId: i.jobId, expiresAt: i.ttl * 1000 };
    },

    async releaseDelivery(id, deliveryId, jobId) {
      // Only the holder's: a redelivery's claim (another job) stays, and no claim is no-op.
      try {
        await client.send(
          new DeleteCommand({
            TableName: T,
            Key: deliveryKey(id, deliveryId),
            ConditionExpression: 'jobId = :job',
            ExpressionAttributeValues: { ':job': jobId },
          }),
        );
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
    },

    async putAgentKeyMeta(id, meta: AgentKeyMeta, expected?: AgentKeyMeta | null) {
      // With the uninstall check in the same transaction: no key row is written after the sweep.
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: T,
                  Key: tenantKey(id),
                  ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                  ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
                },
              },
              { Put: { TableName: T, Item: { pk: `TENANT#${id}`, sk: `KEY#${meta.name}`, ...meta }, ...(expected !== undefined ? keyValueCondition(expected) : {}) } },
            ],
          }),
        );
        return 'stored';
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') return 'uninstalled';
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed') return 'conflict';
        throw err;
      }
    },

    async getAgentKeyMeta(id, name) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `KEY#${name}` }, ConsistentRead: true }));
      return out.Item ? agentKeyMetaOf(out.Item) : null;
    },

    async listDueCleanups(now) {
      const out: CleanupEntry[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName: T,
            KeyConditionExpression: 'pk = :pk AND sk <= :until',
            ExpressionAttributeValues: { ':pk': 'CLEANUP', ':until': `${String(now).padStart(15, '0')}#~` },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        for (const i of page.Items ?? []) out.push({ installationId: Number(i.installationId), deleteAfter: Number(i.deleteAfter) });
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },

    async completeCleanup(entry) {
      await client.send(new DeleteCommand({ TableName: T, Key: cleanupKey(entry) }));
    },

    async getTelemetry(id) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: 'TELEMETRY' }, ConsistentRead: true }));
      return out.Item ? toTelemetry(out.Item) : null;
    },

    async putTelemetry(id, settings: TelemetrySettings, expected: number) {
      // As for a key's metadata: with the uninstall check in the same transaction. The row is
      // written only over the version the caller read (none yet: 0).
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: T,
                  Key: tenantKey(id),
                  ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                  ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
                },
              },
              {
                Put: {
                  TableName: T,
                  Item: { pk: `TENANT#${id}`, sk: 'TELEMETRY', ...settings, version: expected + 1 },
                  ConditionExpression: expected === 0 ? 'attribute_not_exists(pk) OR attribute_not_exists(version)' : 'version = :v',
                  ...(expected === 0 ? {} : { ExpressionAttributeValues: { ':v': expected } }),
                },
              },
            ],
          }),
        );
        return 'stored';
      } catch (err) {
        if (err instanceof TransactionCanceledException) {
          const [tenant, row] = err.CancellationReasons ?? [];
          if (tenant?.Code === 'ConditionalCheckFailed') return 'uninstalled';
          if (row?.Code === 'ConditionalCheckFailed') return 'conflict';
        }
        throw err;
      }
    },

    async getRegistryPolicy(id) {
      const out = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: 'EGRESS' }, ConsistentRead: true }));
      if (!out.Item) return null;
      const i = out.Item;
      // As stored. A value that is not a list becomes one entry that can never validate, so it
      // fails closed (no hosts, the reason logged) instead of reading as an empty or a valid list.
      return {
        hosts: Array.isArray(i.hosts) ? (i.hosts as unknown[]) : [null],
        updatedAt: typeof i.updatedAt === 'string' ? i.updatedAt : '',
        updatedBy: typeof i.updatedBy === 'string' ? i.updatedBy : '',
        version: Number(i.version ?? 0),
      };
    },

    async putRegistryPolicy(id, policy, expected) {
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: T,
                  Key: tenantKey(id),
                  ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :uninstalled)',
                  ExpressionAttributeValues: { ':uninstalled': 'uninstalled' },
                },
              },
              {
                Put: {
                  TableName: T,
                  Item: { pk: `TENANT#${id}`, sk: 'EGRESS', hosts: policy.hosts, updatedAt: policy.updatedAt, updatedBy: policy.updatedBy, version: expected + 1 },
                  ConditionExpression: expected === 0 ? 'attribute_not_exists(pk) OR attribute_not_exists(version)' : 'version = :v',
                  ...(expected === 0 ? {} : { ExpressionAttributeValues: { ':v': expected } }),
                },
              },
            ],
          }),
        );
        return 'stored';
      } catch (err) {
        if (err instanceof TransactionCanceledException) {
          const [tenant, row] = err.CancellationReasons ?? [];
          if (tenant?.Code === 'ConditionalCheckFailed') return 'uninstalled';
          if (row?.Code === 'ConditionalCheckFailed') return 'conflict';
        }
        throw err;
      }
    },

    async recordTelemetryExport(id, result) {
      await tryUpdate({
        TableName: T,
        Key: { pk: `TENANT#${id}`, sk: 'TELEMETRY' },
        UpdateExpression: 'SET lastExport = :e',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':e': result },
      });
    },

    async recordAgentModels(id, m) {
      // Never over a listing made with a newer key, nor one of the same key that a later job made.
      // A row from before key versions were kept (no keyUpdatedAt) is always replaced.
      await tryUpdate({
        TableName: T,
        Key: { pk: `TENANT#${id}`, sk: `MODELS#${m.adapter}` },
        UpdateExpression: 'SET adapter = :adapter, models = :models, seenAt = :at, jobId = :job, defaultModel = :default, cliVersion = :version, keyUpdatedAt = :key',
        ConditionExpression: 'attribute_not_exists(keyUpdatedAt) OR keyUpdatedAt < :key OR (keyUpdatedAt = :key AND seenAt <= :at)',
        ExpressionAttributeValues: { ':adapter': m.adapter, ':models': m.models, ':at': m.seenAt, ':job': m.jobId, ':default': m.defaultModel ?? null, ':version': m.cliVersion ?? null, ':key': m.keyUpdatedAt },
      });
    },

    async listAgentModels(id) {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'MODELS#' },
        }),
      );
      return (out.Items ?? [])
        .filter((item) => typeof item.adapter === 'string' && Array.isArray(item.models) && typeof item.seenAt === 'string')
        .map((item) => ({
          adapter: item.adapter as string,
          models: (item.models as unknown[]).filter((v): v is string => typeof v === 'string'),
          seenAt: item.seenAt as string,
          jobId: String(item.jobId ?? ''),
          keyUpdatedAt: typeof item.keyUpdatedAt === 'string' ? item.keyUpdatedAt : '',
          ...(typeof item.defaultModel === 'string' ? { defaultModel: item.defaultModel } : {}),
          ...(typeof item.cliVersion === 'string' ? { cliVersion: item.cliVersion } : {}),
        }))
        .sort((a, b) => a.adapter.localeCompare(b.adapter));
    },

    async listAgentKeyMeta(id) {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'KEY#' },
        }),
      );
      return (out.Items ?? [])
        .map(agentKeyMetaOf)
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async deleteAgentKeyMeta(id, name, expected) {
      try {
        await client.send(new DeleteCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `KEY#${name}` }, ...keyValueCondition(expected) }));
        return 'deleted';
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        const now = await client.send(new GetCommand({ TableName: T, Key: { pk: `TENANT#${id}`, sk: `KEY#${name}` }, ConsistentRead: true }));
        return now.Item ? 'rotated' : 'absent';
      }
    },

    async recordAgentKeyUse(id, name, use) {
      // Only a key that is set, and only the value the job could have read: a key rotated after
      // the job started is a newer value, whose status this job says nothing about.
      await tryUpdate({
        TableName: T,
        Key: { pk: `TENANT#${id}`, sk: `KEY#${name}` },
        UpdateExpression: 'SET lastUsedAt = :at, lastUsedOk = :ok',
        ConditionExpression: 'attribute_exists(pk) AND updatedAt <= :started',
        ExpressionAttributeValues: { ':at': use.at, ':ok': use.ok, ':started': use.jobStartedAt },
      });
    },

    async recordRefusal(id, r) {
      await client.send(
        new PutCommand({ TableName: T, Item: { pk: `TENANT#${id}`, sk: `REFUSAL#${r.at}#${r.deliveryId}`, ...r, ttl: usageTtl(30) } }),
      );
    },

    async listRefusals(id, limit) {
      const out = await client.send(
        new QueryCommand({
          TableName: T,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'REFUSAL#' },
          ScanIndexForward: false,
          Limit: limit,
        }),
      );
      return (out.Items ?? []).map((i) => ({ at: String(i.at), deliveryId: String(i.deliveryId), repository: String(i.repository), issue: Number(i.issue), reason: String(i.reason) }));
    },
  };
}

function agentKeyMetaOf(i: Record<string, unknown>): AgentKeyMeta {
  return {
    name: String(i.name),
    updatedAt: String(i.updatedAt),
    updatedBy: String(i.updatedBy),
    ...(typeof i.credentialId === 'string' ? { credentialId: i.credentialId } : {}),
    ...(typeof i.lastUsedAt === 'string' ? { lastUsedAt: i.lastUsedAt, lastUsedOk: i.lastUsedOk === true } : {}),
  };
}

/** The condition that a key's row is still `expected` (store.ts sameKeyValue): `null`, no row. */
function keyValueCondition(expected: AgentKeyMeta | null): { ConditionExpression: string; ExpressionAttributeValues?: Record<string, string> } {
  if (!expected) return { ConditionExpression: 'attribute_not_exists(pk)' };
  if (expected.credentialId !== undefined) return { ConditionExpression: 'credentialId = :credential', ExpressionAttributeValues: { ':credential': expected.credentialId } };
  return { ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(credentialId) AND updatedAt = :at', ExpressionAttributeValues: { ':at': expected.updatedAt } };
}
