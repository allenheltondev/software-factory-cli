import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Store, TenantBenchmark } from '../store/store.js';

/**
 * Benchmark API keys (#241): per-installation keys a benchmark harness sends as `x-api-key` to
 * /api/benchmark/*, in place of a SigV4 signature, so it can call the well-known
 * `https://updraft.<domain>/api/...` through CloudFront from any account.
 *
 * A key is `updraft_bk_<installationId>_<keyId>_<secret>`: the installation and key id say which
 * row to read, and only a SHA-256 of the secret is stored. The plaintext is returned once, when it
 * is created, and never again. Revoking deletes the row, so a revoked key is an unknown one.
 */

// A key stored with the removed `benchmark:validate` scope keeps its other scopes (keyOf drops it).
export const BENCHMARK_SCOPES = ['benchmark:read', 'benchmark:dispatch'] as const;
export type BenchmarkScope = (typeof BENCHMARK_SCOPES)[number];
export const MAX_BENCHMARK_KEYS = 10;
export const BENCHMARK_KEY_HEADER = 'x-api-key';

const KEY = /^updraft_bk_([1-9][0-9]{0,15})_([0-9a-f]{16})_([0-9a-f]{64})$/;

export interface BenchmarkKey {
  keyId: string;
  name: string;
  scopes: BenchmarkScope[];
  /** The key's first part, `updraft_bk_<installationId>_<keyId>`: no secret, safe to show. */
  prefix: string;
  createdAt: string;
  createdBy: string;
  lastUsedAt?: string;
  /** SHA-256 of the secret, hex. Never leaves the server. */
  hash: string;
}
export type PublicBenchmarkKey = Omit<BenchmarkKey, 'hash'>;
export const publicBenchmarkKey = ({ hash: _hash, ...key }: BenchmarkKey): PublicBenchmarkKey => key;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const benchmarkKeyPrefix = (installationId: number, keyId: string) => `updraft_bk_${installationId}_${keyId}`;

/** A new key: its plaintext (shown once) and the row that stores only its hash. */
export function mintBenchmarkKey(installationId: number): { plaintext: string; keyId: string; prefix: string; hash: string } {
  const keyId = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const prefix = benchmarkKeyPrefix(installationId, keyId);
  return { plaintext: `${prefix}_${secret}`, keyId, prefix, hash: sha256(secret) };
}

/** The parts of a well-formed key, or null. Says nothing about whether it is valid. */
export function parseBenchmarkKey(raw: string): { installationId: number; keyId: string; secret: string } | null {
  const m = KEY.exec(raw);
  if (!m) return null;
  const installationId = Number(m[1]);
  return Number.isSafeInteger(installationId) ? { installationId, keyId: m[2]!, secret: m[3]! } : null;
}

export interface BenchmarkKeyStore {
  list(installationId: number): Promise<BenchmarkKey[]>;
  get(installationId: number, keyId: string): Promise<BenchmarkKey | null>;
  /**
   * Only a new row, only while the tenant is not uninstalled, and only while the installation holds
   * fewer than `max` keys: a counter moved in the same transaction ('full' otherwise).
   */
  put(installationId: number, key: BenchmarkKey, max: number): Promise<'stored' | 'uninstalled' | 'conflict' | 'full'>;
  /** Deletes the row, and gives its place under the cap back; false when there was none. */
  remove(installationId: number, keyId: string): Promise<boolean>;
  /** Best effort: the key's last use, only while it still exists. */
  touch(installationId: number, keyId: string, at: string): Promise<void>;
}

function keyOf(raw: Record<string, unknown> | undefined): BenchmarkKey | null {
  if (!raw || typeof raw.keyId !== 'string' || typeof raw.name !== 'string' || typeof raw.prefix !== 'string' ||
      typeof raw.hash !== 'string' || !/^[0-9a-f]{64}$/.test(raw.hash) || typeof raw.createdAt !== 'string' ||
      typeof raw.createdBy !== 'string' || !Array.isArray(raw.scopes)) return null;
  const scopes = raw.scopes.filter((s): s is BenchmarkScope => (BENCHMARK_SCOPES as readonly unknown[]).includes(s));
  return { keyId: raw.keyId, name: raw.name, scopes, prefix: raw.prefix, hash: raw.hash, createdAt: raw.createdAt, createdBy: raw.createdBy,
    ...(typeof raw.lastUsedAt === 'string' ? { lastUsedAt: raw.lastUsedAt } : {}) };
}

export function createDynamoBenchmarkKeyStore(tableName: string, client = DynamoDBDocumentClient.from(new DynamoDBClient({}))): BenchmarkKeyStore {
  const key = (id: number, keyId: string) => ({ pk: `TENANT#${id}`, sk: `BENCHKEY#${keyId}` });
  // Not under BENCHKEY#, so a list never reads it.
  const countKey = (id: number) => ({ pk: `TENANT#${id}`, sk: 'BENCHKEYS' });
  return {
    async list(id) {
      const result: BenchmarkKey[] = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': `TENANT#${id}`, ':prefix': 'BENCHKEY#' },
          ConsistentRead: true, ExclusiveStartKey,
        }));
        for (const raw of page.Items ?? []) { const k = keyOf(raw); if (k) result.push(k); }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.keyId.localeCompare(b.keyId));
    },
    async get(id, keyId) {
      const out = await client.send(new GetCommand({ TableName: tableName, Key: key(id, keyId), ConsistentRead: true }));
      return keyOf(out.Item);
    },
    async put(id, row, max) {
      // With the uninstall check in the same transaction, as agent keys and routines: no key row is
      // written after the uninstall sweep. The count row (`BENCHKEYS`) holds the cap.
      try {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: { TableName: tableName, Key: { pk: `TENANT#${id}`, sk: 'META' },
              ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(disabledReason) OR disabledReason <> :gone)',
              ExpressionAttributeValues: { ':gone': 'uninstalled' } } },
            { Put: { TableName: tableName, Item: { ...key(id, row.keyId), ...row }, ConditionExpression: 'attribute_not_exists(pk)' } },
            { Update: { TableName: tableName, Key: countKey(id), UpdateExpression: 'ADD #count :one',
              ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
              ExpressionAttributeNames: { '#count': 'count' }, ExpressionAttributeValues: { ':one': 1, ':max': max } } },
          ],
        }));
        return 'stored';
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') return 'uninstalled';
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[1]?.Code === 'ConditionalCheckFailed') return 'conflict';
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[2]?.Code === 'ConditionalCheckFailed') return 'full';
        throw err;
      }
    },
    async remove(id, keyId) {
      // The row and its place under the cap together. A count already at zero (a row written
      // before the count existed) is left at zero rather than refusing the revoke.
      try {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: tableName, Key: key(id, keyId), ConditionExpression: 'attribute_exists(pk)' } },
            { Update: { TableName: tableName, Key: countKey(id), UpdateExpression: 'ADD #count :minus',
              ConditionExpression: '#count > :zero', ExpressionAttributeNames: { '#count': 'count' }, ExpressionAttributeValues: { ':minus': -1, ':zero': 0 } } },
          ],
        }));
        return true;
      } catch (err) {
        if (!(err instanceof TransactionCanceledException)) throw err;
        const [row, count] = err.CancellationReasons ?? [];
        if (row?.Code === 'ConditionalCheckFailed') return false;
        if (count?.Code !== 'ConditionalCheckFailed') throw err;
      }
      try {
        await client.send(new DeleteCommand({ TableName: tableName, Key: key(id, keyId), ConditionExpression: 'attribute_exists(pk)' }));
        return true;
      } catch (err) {
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    async touch(id, keyId, at) {
      try {
        await client.send(new UpdateCommand({ TableName: tableName, Key: key(id, keyId), UpdateExpression: 'SET lastUsedAt = :at',
          ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':at': at } }));
      } catch (err) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      }
    },
  };
}

export type BenchmarkAuth =
  | { ok: true; installationId: number; keyId: string; benchmark: TenantBenchmark }
  | { ok: false; status: 401; body: { disposition: 'unauthorized' } }
  | { ok: false; status: 403; body: { disposition: 'installation_not_enabled' } | { disposition: 'scope_missing'; scope: BenchmarkScope } };

/** The `x-api-key` header, whatever its case. */
export function apiKeyHeader(headers: Record<string, string | undefined> | null | undefined): string | undefined {
  for (const [name, value] of Object.entries(headers ?? {})) if (name.toLowerCase() === BENCHMARK_KEY_HEADER) return value;
  return undefined;
}

/** A last use is recorded at most this often per key: one write a minute, not one per request. */
const TOUCH_EVERY_MS = 60_000;

/**
 * Checks a benchmark request's key. 401 for a missing, malformed, unknown or revoked key, or one
 * whose installation was uninstalled; 403 for a valid key of an installation with benchmarks off
 * (no benchmark repository: `installation_not_enabled`) or without the route's scope
 * (`scope_missing`, with the `scope` it needs). The key is never logged or returned. On success it
 * names the key's installation and its benchmark repository, the only ones the request may reach.
 */
export async function authenticateBenchmarkKey(
  raw: string | undefined,
  scope: BenchmarkScope,
  deps: { keys: BenchmarkKeyStore; tenants: Pick<Store, 'getTenant'>; now?: () => number; logError?: (err: unknown) => void },
): Promise<BenchmarkAuth> {
  const unauthorized = { ok: false as const, status: 401 as const, body: { disposition: 'unauthorized' as const } };
  const parsed = raw ? parseBenchmarkKey(raw.trim()) : null;
  if (!parsed) return unauthorized;
  const row = await deps.keys.get(parsed.installationId, parsed.keyId);
  // Hash even when there is no row, so an unknown key takes as long as a wrong one.
  const given = Buffer.from(sha256(parsed.secret), 'hex');
  const stored = Buffer.from(row?.hash ?? '0'.repeat(64), 'hex');
  if (!timingSafeEqual(given, stored) || !row) return unauthorized;
  // Strongly consistent: an uninstall just committed refuses the key at once (its rows linger on a TTL).
  const tenant = await deps.tenants.getTenant(parsed.installationId, { consistent: true });
  if (!tenant || tenant.disabledReason === 'uninstalled') return unauthorized;
  if (!tenant.benchmark) return { ok: false, status: 403, body: { disposition: 'installation_not_enabled' } };
  if (!row.scopes.includes(scope)) return { ok: false, status: 403, body: { disposition: 'scope_missing', scope } };
  const now = (deps.now ?? Date.now)();
  if (!row.lastUsedAt || now - Date.parse(row.lastUsedAt) >= TOUCH_EVERY_MS) {
    await deps.keys.touch(parsed.installationId, parsed.keyId, new Date(now).toISOString()).catch((err) => deps.logError?.(err));
  }
  return { ok: true, installationId: parsed.installationId, keyId: parsed.keyId, benchmark: tenant.benchmark };
}
