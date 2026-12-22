import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

/** Exact image approvals, never a version ordering. This control plane implements protocol 1. */
export const WORKER_PROTOCOL = 'tenant-browser-1';
export interface ImagePolicy {
  imageVersion: string;
  revision: number;
  state: 'approved' | 'draining' | 'revoked' | 'unknown';
  protocol: string;
  reason: string;
}
export const imagePolicyKey = (imageVersion: string) => ({ pk: `NATIVE_IMAGE#${imageVersion}`, sk: 'POLICY' });
export type ImageDecision = 'approved' | 'image-draining' | 'image-revoked' | 'image-unapproved' | 'protocol-incompatible';
export function imageDecision(policy: ImagePolicy, workerVersion = WORKER_PROTOCOL): ImageDecision {
  if (policy.state === 'revoked') return 'image-revoked';
  if (policy.state === 'unknown') return 'image-unapproved';
  if (policy.protocol !== WORKER_PROTOCOL || workerVersion !== policy.protocol) return 'protocol-incompatible';
  return policy.state === 'draining' ? 'image-draining' : 'approved';
}

/** Reads one image's policy; `durable` writes down a bootstrap approval (see below). */
export type ImagePolicyReader = ((imageVersion: string) => Promise<ImagePolicy>) & {
  durable?(policy: ImagePolicy): Promise<ImagePolicy>;
};
export const BOOTSTRAP_REASON = 'Launched as the latest verified image';

export function createImagePolicies(table: string, latest: string, db = DynamoDBDocumentClient.from(new DynamoDBClient({}))): ImagePolicyReader {
  const read = async (imageVersion: string): Promise<ImagePolicy> => {
    const { Item } = await db.send(new GetCommand({ TableName: table, Key: imagePolicyKey(imageVersion), ConsistentRead: true }));
    if (!Item) return { imageVersion, revision: 0, state: imageVersion === latest ? 'approved' : 'unknown',
      protocol: WORKER_PROTOCOL, reason: imageVersion === latest ? 'Latest verified image' : 'Image has no compatibility approval' };
    if (Item.imageVersion !== imageVersion || !Number.isSafeInteger(Item.revision) || Number(Item.revision) < 1 ||
      !['approved', 'draining', 'revoked'].includes(String(Item.state)) || typeof Item.protocol !== 'string' || typeof Item.reason !== 'string') {
      return { imageVersion, revision: 0, state: 'unknown', protocol: '', reason: 'Invalid image compatibility policy' };
    }
    return { imageVersion, revision: Number(Item.revision), state: Item.state as 'approved' | 'draining' | 'revoked',
      protocol: Item.protocol, reason: Item.reason };
  };
  /**
   * A session launched on the bootstrap approval (the deployed latest image, which has no record
   * yet) keeps that approval through later rollouts only if it is written down: once `latest`
   * moves on, an unrecorded image reads as unapproved (#176). So a launch records exactly the
   * decision it already made and nothing more: only the current latest, only when no record
   * exists. A concurrent drain or revocation always wins, and is what this then returns. Any
   * other policy is returned unchanged.
   */
  const durable = async (policy: ImagePolicy): Promise<ImagePolicy> => {
    if (!latest || policy.revision !== 0 || policy.state !== 'approved' || policy.imageVersion !== latest) return policy;
    const recorded: ImagePolicy = { imageVersion: latest, revision: 1, state: 'approved', protocol: WORKER_PROTOCOL, reason: BOOTSTRAP_REASON };
    try {
      await db.send(new PutCommand({ TableName: table, Item: { ...imagePolicyKey(latest), ...recorded }, ConditionExpression: 'attribute_not_exists(pk)' }));
      return recorded;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      return read(latest);
    }
  };
  return Object.assign(read, { durable });
}

/**
 * What a subscription worker image version was verified to run (#125), beside its policy record
 * (`NATIVE_IMAGE#<version>` / `CAPABILITIES`, a separate item, so a policy write never drops it).
 * `codex` is recorded by the image build (build-job-image.ts --native-claude) only after that
 * version passed both the Claude and the Codex smoke checks; the image itself proved at build
 * time that its pinned Codex accepts the worker's launch arguments (codex-config-check.mjs). A
 * version without the record (every image built before Codex) runs Claude only.
 *
 * `codexLoginPort` is the port that version's Codex sign-in listener is on. Images with a sign-in
 * port per CLI (docs/shared-subscription-worker.md) listen on 8082, and their smoke check proved
 * it, so the build records 8082 with `codex`. A record without it is from an image before that
 * split, whose Codex VMs still listen on 8081; a session retained on such an image keeps getting
 * grants for 8081 until it ends.
 */
export const imageCapabilityKey = (imageVersion: string) => ({ pk: `NATIVE_IMAGE#${imageVersion}`, sk: 'CAPABILITIES' });
/**
 * What an image version was verified to run: `codex`, a Codex-only session (#125); `logins`, a
 * shared session holding both logins, each under its own credential identity
 * (docs/shared-subscription-worker.md). Codex on a subscription runs only where `logins` is true.
 * `codexLoginPort`: see above (8082, or absent for 8081 on an image before the per-CLI ports).
 */
export interface ImageCapabilities { codex: boolean; codexVersion?: string; codexLoginPort?: 8082; logins: boolean }
/** The port of a verified image's Codex sign-in listener: 8082, or 8081 on an image before the split. */
export const codexLoginPort = (c: ImageCapabilities): 8081 | 8082 => c.codexLoginPort ?? 8081;

export function createImageCapabilities(table: string, db = DynamoDBDocumentClient.from(new DynamoDBClient({})), options: { now?: () => number; cacheMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  // Only a complete answer is cached: a capability is never taken back, and a missing one is
  // looked up again, so a freshly verified image is offered within a minute.
  const known = new Map<string, { at: number; value: ImageCapabilities }>();
  return async (imageVersion: string): Promise<ImageCapabilities> => {
    const hit = known.get(imageVersion);
    if (hit && now() - hit.at < cacheMs) return hit.value;
    if (!table || !/^[\w.-]{1,64}$/.test(imageVersion)) return { codex: false, logins: false };
    const { Item } = await db.send(new GetCommand({ TableName: table, Key: imageCapabilityKey(imageVersion), ConsistentRead: true }));
    const own = Item?.imageVersion === imageVersion;
    const value: ImageCapabilities = own && Item.codex === true
      ? { codex: true, ...(typeof Item.codexVersion === 'string' ? { codexVersion: Item.codexVersion } : {}),
        ...(Item.codexLoginPort === 8082 ? { codexLoginPort: 8082 as const } : {}), logins: Item.logins === true } : { codex: false, logins: false };
    if (value.codex && value.logins) known.set(imageVersion, { at: now(), value });
    return value;
  };
}
export type ImageCapabilityReader = ReturnType<typeof createImageCapabilities>;

/**
 * Records that a verified image version runs both logins in one session. Idempotent; needs Codex
 * recorded first. The shared smoke check reached Codex's listener on 8082, so this also records
 * that port: a Codex record written by a build before the per-CLI ports has none.
 *
 * A read and a conditional put rather than an update: the image build's deploy role may get and
 * put image records but not update them. The put is conditional on the record being the one read
 * (same version, Codex recorded, same `recordedAt`), so a record changed in between is never
 * overwritten: the put fails and the build says so.
 */
export async function recordLoginsCapability(db: DynamoDBDocumentClient, table: string, imageVersion: string, at = new Date()) {
  if (!/^[\w.-]{1,64}$/.test(imageVersion)) throw new Error('Invalid image capability');
  const key = imageCapabilityKey(imageVersion);
  const { Item } = await db.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }));
  if (Item?.imageVersion !== imageVersion || Item.codex !== true) throw new Error(`Codex is not recorded for image ${imageVersion}`);
  const recordedAt = typeof Item.recordedAt === 'string' ? Item.recordedAt : undefined;
  await db.send(new PutCommand({ TableName: table,
    Item: { ...Item, ...key, logins: true, codexLoginPort: 8082, loginsRecordedAt: at.toISOString() },
    ConditionExpression: `imageVersion = :version AND codex = :yes AND ${recordedAt ? 'recordedAt = :recordedAt' : 'attribute_not_exists(recordedAt)'}`,
    ExpressionAttributeValues: { ':version': imageVersion, ':yes': true, ...(recordedAt ? { ':recordedAt': recordedAt } : {}) } }));
}

/**
 * Records that a verified image version runs Codex, with its sign-in listener on 8082 (the smoke
 * check this build ran proved that port). Idempotent; never removes anything.
 */
export async function recordCodexCapability(db: DynamoDBDocumentClient, table: string, imageVersion: string, codexVersion: string, at = new Date()) {
  if (!/^[\w.-]{1,64}$/.test(imageVersion) || !/^\d+\.\d+\.\d+$/.test(codexVersion)) throw new Error('Invalid image capability');
  await db.send(new PutCommand({ TableName: table, Item: { ...imageCapabilityKey(imageVersion), imageVersion, codex: true, codexVersion, codexLoginPort: 8082, recordedAt: at.toISOString() } }));
}

/**
 * The team run handshake an image version's runner speaks (`teamRunProtocol`, broker.ts `start`), in a
 * record of its own beside its policy and capabilities (`NATIVE_IMAGE#<version>` / `TEAM_RUNS`). The
 * image build records it for a version built from a checkout whose runner sends it. A version without
 * the record (every image built before) is taken not to: the broker refuses a team run's job there,
 * though the image stays approved for ordinary jobs, which a session retained on it goes on running.
 * Versions here are the managed image's: never look up another image's (an operator-pinned worker's).
 */
export const TEAM_RUN_PROTOCOL = 1;
export const imageTeamRunKey = (imageVersion: string) => ({ pk: `NATIVE_IMAGE#${imageVersion}`, sk: 'TEAM_RUNS' });

export function createImageTeamRuns(table: string, db = DynamoDBDocumentClient.from(new DynamoDBClient({}))) {
  // Never taken back, so only a yes is kept.
  const known = new Set<string>();
  return async (imageVersion: string): Promise<boolean> => {
    if (known.has(imageVersion)) return true;
    const { Item } = await db.send(new GetCommand({ TableName: table, Key: imageTeamRunKey(imageVersion), ConsistentRead: true }));
    const runs = Item?.imageVersion === imageVersion && Item.protocol === TEAM_RUN_PROTOCOL;
    if (runs) known.add(imageVersion);
    return runs;
  };
}

/** Records that a verified image version's runner runs team run jobs. Idempotent. */
export async function recordTeamRunSupport(db: DynamoDBDocumentClient, table: string, imageVersion: string, at = new Date()) {
  if (!/^[\w.-]{1,64}$/.test(imageVersion)) throw new Error('Invalid image capability');
  await db.send(new PutCommand({ TableName: table, Item: { ...imageTeamRunKey(imageVersion), imageVersion, protocol: TEAM_RUN_PROTOCOL, recordedAt: at.toISOString() } }));
}
