import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/**
 * What the OAuth side of the MCP endpoint keeps (mcp/oauth/service.ts): registered clients, sign-in
 * requests waiting for the person's consent, one-time codes, and tokens. A connection itself is an
 * assistant key row of kind `oauth` (mcp/keys.ts), so it is listed, capped and revoked with the
 * person's keys; tokens only point at it, and a token whose connection is gone is refused.
 *
 * Secrets are never stored: a code or token is kept as a SHA-256 of its secret part.
 */

/** A client that registered itself (RFC 7591). A Client ID Metadata Document client is never stored. */
export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
  /** Epoch seconds: an unused registration goes away (CLIENT_IDLE_DAYS after its last use). */
  expiresAt: number;
}

/** An authorize request waiting for the person to approve or deny it on the console's /connect page. */
export interface AuthRequest {
  requestId: string;
  clientId: string;
  clientName: string;
  /** `registered` (RFC 7591: its name is its own claim) or `metadata` (a Client ID Metadata Document: its URL's host is checked). */
  clientKind: 'registered' | 'metadata';
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  /** Scopes the client asked for (may be none). */
  scopes: string[];
  resource: string;
  createdAt: string;
  expiresAt: number;
}

/** A code issued on approval: exchanged once, within a minute, by the client that asked, with its PKCE verifier. */
export interface AuthCode {
  codeHash: string;
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scopes: string[];
  expiresAt: number;
}

export interface OAuthToken {
  tokenId: string;
  kind: 'access' | 'refresh';
  grantId: string;
  clientId: string;
  hash: string;
  scopes: string[];
  expiresAt: number;
  /** A refresh token is used once: set when it is, and a second use revokes the connection. */
  usedAt?: string;
}

export interface OAuthStore {
  putClient(c: OAuthClient): Promise<void>;
  getClient(clientId: string): Promise<OAuthClient | null>;
  putRequest(r: AuthRequest): Promise<void>;
  getRequest(requestId: string): Promise<AuthRequest | null>;
  /** Removes the request, returning it: an approval and a denial cannot both win. */
  takeRequest(requestId: string): Promise<AuthRequest | null>;
  putCode(c: AuthCode): Promise<void>;
  /** Removes the code, returning it: a code is exchanged at most once. */
  takeCode(codeHash: string): Promise<AuthCode | null>;
  putToken(t: OAuthToken): Promise<void>;
  getToken(tokenId: string): Promise<OAuthToken | null>;
  /** Marks a refresh token used; false when it already was (or is gone). */
  useRefresh(tokenId: string, at: string): Promise<boolean>;
  deleteToken(tokenId: string): Promise<void>;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function createMemoryOAuthStore(now: () => number = Date.now): OAuthStore {
  const live = <T extends { expiresAt: number }>(v: T | undefined) => (v && v.expiresAt > Math.floor(now() / 1000) ? structuredClone(v) : null);
  const clients = new Map<string, OAuthClient>();
  const requests = new Map<string, AuthRequest>();
  const codes = new Map<string, AuthCode>();
  const tokens = new Map<string, OAuthToken>();
  return {
    async putClient(c) { clients.set(c.clientId, structuredClone(c)); },
    async getClient(id) { return live(clients.get(id)); },
    async putRequest(r) { requests.set(r.requestId, structuredClone(r)); },
    async getRequest(id) { return live(requests.get(id)); },
    async takeRequest(id) { const r = live(requests.get(id)); requests.delete(id); return r; },
    async putCode(c) { codes.set(c.codeHash, structuredClone(c)); },
    async takeCode(h) { const c = live(codes.get(h)); codes.delete(h); return c; },
    async putToken(t) { tokens.set(t.tokenId, structuredClone(t)); },
    async getToken(id) { return live(tokens.get(id)); },
    async useRefresh(id, at) {
      const t = tokens.get(id);
      if (!t || t.usedAt) return false;
      t.usedAt = at;
      return true;
    },
    async deleteToken(id) { tokens.delete(id); },
  };
}

export function createDynamoOAuthStore(tableName: string, client = DynamoDBDocumentClient.from(new DynamoDBClient({}))): OAuthStore {
  const T = tableName;
  const key = (kind: string, id: string) => ({ pk: `MCPOAUTH#${kind}#${id}`, sk: kind });
  // Everything here carries its own expiry as the table's TTL; a read checks it too, since TTL deletes late.
  const put = (kind: string, id: string, item: { expiresAt: number }) =>
    client.send(new PutCommand({ TableName: T, Item: { ...key(kind, id), ...item, ttl: item.expiresAt } }));
  const get = async <V extends { expiresAt: number }>(kind: string, id: string): Promise<V | null> => {
    const out = await client.send(new GetCommand({ TableName: T, Key: key(kind, id), ConsistentRead: true }));
    const item = out.Item as (V & { pk?: string; sk?: string; ttl?: number }) | undefined;
    if (!item || !(Number(item.expiresAt) > nowSeconds())) return null;
    const { pk: _pk, sk: _sk, ttl: _ttl, ...rest } = item;
    return rest as unknown as V;
  };
  const take = async <V extends { expiresAt: number }>(kind: string, id: string): Promise<V | null> => {
    const out = await client.send(new DeleteCommand({ TableName: T, Key: key(kind, id), ReturnValues: 'ALL_OLD' }));
    const item = out.Attributes as (V & { pk?: string; sk?: string; ttl?: number }) | undefined;
    if (!item || !(Number(item.expiresAt) > nowSeconds())) return null;
    const { pk: _pk, sk: _sk, ttl: _ttl, ...rest } = item;
    return rest as unknown as V;
  };
  return {
    putClient: async (c) => void (await put('CLIENT', c.clientId, c)),
    getClient: (id) => get<OAuthClient>('CLIENT', id),
    putRequest: async (r) => void (await put('REQUEST', r.requestId, r)),
    getRequest: (id) => get<AuthRequest>('REQUEST', id),
    takeRequest: (id) => take<AuthRequest>('REQUEST', id),
    putCode: async (c) => void (await put('CODE', c.codeHash, c)),
    takeCode: (h) => take<AuthCode>('CODE', h),
    putToken: async (t) => void (await put('TOKEN', t.tokenId, t)),
    getToken: (id) => get<OAuthToken>('TOKEN', id),
    async useRefresh(id, at) {
      try {
        await client.send(new UpdateCommand({ TableName: T, Key: key('TOKEN', id), UpdateExpression: 'SET usedAt = :at',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(usedAt)', ExpressionAttributeValues: { ':at': at } }));
        return true;
      } catch (err) {
        if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    deleteToken: async (id) => void (await client.send(new DeleteCommand({ TableName: T, Key: key('TOKEN', id) }))),
  };
}
