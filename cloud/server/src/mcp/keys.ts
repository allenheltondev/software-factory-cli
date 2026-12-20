import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { expandScopes, isMcpScope, type Grant } from './grant.js';

/**
 * Personal assistant keys (docs/mcp-server.md): what an AI assistant sends to /api/mcp, as
 * `Authorization: Bearer updraft_mcp_<keyId>.<secret>`, to act as the person who made it.
 *
 * Only a SHA-256 of the secret is stored, with the key's label, scopes, the person it acts as, when
 * it expires and when it was last used. The plaintext is in the answer to the create and nowhere
 * else. A person holds at most MAX_MCP_KEYS live keys, a cap held in the same write as the key.
 * Keys are made and revoked in the console only, with a Cognito session: no MCP tool, and no key,
 * reaches the key routes (app.ts).
 */

export const MAX_MCP_KEYS = 5;
export const DEFAULT_MCP_KEY_DAYS = 90;
export const MAX_MCP_KEY_DAYS = 366;
/** A new key needs a sign-in this recent, so a session token taken from a browser cannot mint a key that outlives it. */
export const MCP_KEY_SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

const KEY = /^updraft_mcp_([0-9a-f]{16})\.([0-9a-f]{64})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface McpKey {
  keyId: string;
  /** Absent or `key`: a key the person made. `oauth`: an app connected with OAuth (mcp/oauth/service.ts), which has no key of its own. */
  kind?: 'key' | 'oauth';
  /** A connection's OAuth client id, and where its codes went (a host, or `localhost`). */
  clientId?: string;
  returnsTo?: string;
  label: string;
  /** As granted (`all:read` stays `all:read`); expanded only when a request is checked. */
  scopes: string[];
  /** `updraft_mcp_<keyId>`: no secret, safe to show. */
  prefix: string;
  userSub: string;
  username: string;
  email?: string;
  name?: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  /** SHA-256 of the secret, hex. Never leaves the server. */
  hash: string;
}
export type PublicMcpKey = Omit<McpKey, 'hash' | 'userSub' | 'username'>;
export const publicMcpKey = ({ hash: _hash, userSub: _sub, username: _username, ...key }: McpKey): PublicMcpKey => key;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const mcpKeyPrefix = (keyId: string) => `updraft_mcp_${keyId}`;

export function mintMcpKey(): { plaintext: string; keyId: string; prefix: string; hash: string } {
  const keyId = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const prefix = mcpKeyPrefix(keyId);
  return { plaintext: `${prefix}.${secret}`, keyId, prefix, hash: sha256(secret) };
}

/** The parts of a well-formed key, or null. Says nothing about whether it is live. */
export function parseMcpKey(raw: string): { keyId: string; secret: string } | null {
  const m = KEY.exec(raw);
  return m ? { keyId: m[1]!, secret: m[2]! } : null;
}

export interface McpKeyStore {
  /** The person's keys, expired ones included (until they are pruned). */
  list(sub: string): Promise<McpKey[]>;
  get(keyId: string): Promise<McpKey | null>;
  /** Only a new id, and only while the person holds fewer than `max` keys ('full' otherwise). */
  put(key: McpKey, max: number): Promise<'stored' | 'conflict' | 'full'>;
  /** Deletes the key if it is this person's, and gives its place under the cap back; false when there was none. */
  remove(sub: string, keyId: string): Promise<boolean>;
  /** Best effort: the key's last use, only while it still exists. */
  touch(keyId: string, at: string): Promise<void>;
}

const strOf = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

function keyOf(raw: Record<string, unknown> | undefined): McpKey | null {
  if (!raw) return null;
  const keyId = strOf(raw.keyId), label = strOf(raw.label), prefix = strOf(raw.prefix), userSub = strOf(raw.userSub);
  const username = strOf(raw.username), createdAt = strOf(raw.createdAt), expiresAt = strOf(raw.expiresAt), hash = strOf(raw.hash);
  if (!keyId || !label || !prefix || !userSub || !username || !createdAt || !expiresAt || !hash || !/^[0-9a-f]{64}$/.test(hash) || !Array.isArray(raw.scopes)) return null;
  const email = strOf(raw.email), name = strOf(raw.name), lastUsedAt = strOf(raw.lastUsedAt);
  const clientId = strOf(raw.clientId), returnsTo = strOf(raw.returnsTo);
  return { keyId, label, prefix, userSub, username, createdAt, expiresAt, hash, scopes: raw.scopes.filter(isMcpScope),
    ...(raw.kind === 'oauth' ? { kind: 'oauth' as const } : {}), ...(clientId ? { clientId } : {}), ...(returnsTo ? { returnsTo } : {}),
    ...(email ? { email } : {}), ...(name ? { name } : {}), ...(lastUsedAt ? { lastUsedAt } : {}) };
}

export function createMemoryMcpKeyStore(): McpKeyStore {
  const rows = new Map<string, McpKey>();
  const byUser = new Map<string, Set<string>>();
  return {
    async list(sub) {
      return [...(byUser.get(sub) ?? [])].map((id) => rows.get(id)).filter((k): k is McpKey => !!k).map((k) => ({ ...k }));
    },
    async get(keyId) {
      const k = rows.get(keyId);
      return k ? { ...k, scopes: [...k.scopes] } : null;
    },
    async put(key, max) {
      if (rows.has(key.keyId)) return 'conflict';
      const ids = byUser.get(key.userSub) ?? new Set();
      if (ids.size >= max) return 'full';
      ids.add(key.keyId);
      byUser.set(key.userSub, ids);
      rows.set(key.keyId, { ...key, scopes: [...key.scopes] });
      return 'stored';
    },
    async remove(sub, keyId) {
      byUser.get(sub)?.delete(keyId);
      const k = rows.get(keyId);
      if (!k || k.userSub !== sub) return false;
      rows.delete(keyId);
      return true;
    },
    async touch(keyId, at) {
      const k = rows.get(keyId);
      if (k) k.lastUsedAt = at;
    },
  };
}

export function createDynamoMcpKeyStore(tableName: string, client = DynamoDBDocumentClient.from(new DynamoDBClient({}))): McpKeyStore {
  const T = tableName;
  const rowKey = (keyId: string) => ({ pk: `MCPKEY#${keyId}`, sk: 'KEY' });
  // The person's key ids, a string set: what lists them, and what holds the cap.
  const userKey = (sub: string) => ({ pk: `USER#${sub}`, sk: 'MCPKEYS' });
  const forget = async (sub: string, keyIds: string[]) => {
    if (keyIds.length === 0) return;
    await client.send(new UpdateCommand({ TableName: T, Key: userKey(sub), UpdateExpression: 'DELETE keyIds :ids',
      ExpressionAttributeValues: { ':ids': new Set(keyIds) } }));
  };
  return {
    async list(sub) {
      const out = await client.send(new GetCommand({ TableName: T, Key: userKey(sub), ConsistentRead: true }));
      const ids = [...((out.Item?.keyIds as Set<string> | undefined) ?? [])];
      if (ids.length === 0) return [];
      const got = await client.send(new BatchGetCommand({ RequestItems: { [T]: { Keys: ids.map(rowKey), ConsistentRead: true } } }));
      const keys = (got.Responses?.[T] ?? []).map((raw) => keyOf(raw)).filter((k): k is McpKey => !!k && k.userSub === sub);
      // An id whose row is gone (its TTL passed after it expired) no longer holds a place.
      // A row the batch left unprocessed is not gone: only ids it did not return and did not leave.
      const unprocessed = new Set(((got.UnprocessedKeys?.[T]?.Keys ?? []) as { pk: string }[]).map((k) => k.pk.replace(/^MCPKEY#/, '')));
      const gone = ids.filter((id) => !unprocessed.has(id) && !keys.some((k) => k.keyId === id));
      await forget(sub, gone).catch(() => undefined);
      return keys.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.keyId.localeCompare(b.keyId));
    },
    async get(keyId) {
      const out = await client.send(new GetCommand({ TableName: T, Key: rowKey(keyId), ConsistentRead: true }));
      return keyOf(out.Item);
    },
    async put(key, max) {
      try {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName: T, Item: { ...rowKey(key.keyId), ...key, ttl: Math.ceil(Date.parse(key.expiresAt) / 1000) + 30 * 24 * 3600 },
              ConditionExpression: 'attribute_not_exists(pk)' } },
            { Update: { TableName: T, Key: userKey(key.userSub), UpdateExpression: 'ADD keyIds :id',
              ConditionExpression: 'attribute_not_exists(keyIds) OR size(keyIds) < :max',
              ExpressionAttributeValues: { ':id': new Set([key.keyId]), ':max': max } } },
          ],
        }));
        return 'stored';
      } catch (err) {
        if (err instanceof TransactionCanceledException) {
          const [row, cap] = err.CancellationReasons ?? [];
          if (row?.Code === 'ConditionalCheckFailed') return 'conflict';
          if (cap?.Code === 'ConditionalCheckFailed') return 'full';
        }
        throw err;
      }
    },
    async remove(sub, keyId) {
      try {
        await client.send(new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: T, Key: rowKey(keyId), ConditionExpression: 'userSub = :sub', ExpressionAttributeValues: { ':sub': sub } } },
            { Update: { TableName: T, Key: userKey(sub), UpdateExpression: 'DELETE keyIds :ids', ExpressionAttributeValues: { ':ids': new Set([keyId]) } } },
          ],
        }));
        return true;
      } catch (err) {
        if (err instanceof TransactionCanceledException && err.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
          // Not this person's key, or gone already: at most its id is left in their list.
          await forget(sub, [keyId]).catch(() => undefined);
          return false;
        }
        throw err;
      }
    },
    async touch(keyId, at) {
      try {
        await client.send(new UpdateCommand({ TableName: T, Key: rowKey(keyId), UpdateExpression: 'SET lastUsedAt = :at',
          ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':at': at } }));
      } catch (err) {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      }
    },
  };
}

/** A last use is recorded at most this often per key. */
const TOUCH_EVERY_MS = 60_000;

/**
 * The grant of a live key, or null for anything else: malformed, unknown, revoked, expired and wrong
 * all look the same. A failure to record the last use never fails the check.
 */
export async function verifyMcpKey(raw: string | undefined, deps: { keys: McpKeyStore; now?: () => number; logError?: (err: unknown) => void }): Promise<Grant | null> {
  const parsed = raw ? parseMcpKey(raw.trim()) : null;
  if (!parsed) return null;
  const row = await deps.keys.get(parsed.keyId);
  // Hash even when there is no row, so an unknown key takes as long as a wrong one.
  const given = Buffer.from(sha256(parsed.secret), 'hex');
  const stored = Buffer.from(row?.hash ?? '0'.repeat(64), 'hex');
  // A connection (kind oauth) is reached only with its access tokens, never as a key.
  if (!timingSafeEqual(given, stored) || !row || row.kind === 'oauth') return null;
  const now = (deps.now ?? Date.now)();
  if (!(Date.parse(row.expiresAt) > now)) return null;
  if (!row.lastUsedAt || now - Date.parse(row.lastUsedAt) >= TOUCH_EVERY_MS) {
    await deps.keys.touch(row.keyId, new Date(now).toISOString()).catch((err) => deps.logError?.(err));
  }
  return {
    keyId: row.keyId, label: row.label, scopes: expandScopes(row.scopes), expiresAt: row.expiresAt,
    user: { sub: row.userSub, username: row.username, ...(row.email ? { email: row.email } : {}), ...(row.name ? { name: row.name } : {}) },
  };
}

export const daysToMs = (days: number) => days * DAY_MS;
