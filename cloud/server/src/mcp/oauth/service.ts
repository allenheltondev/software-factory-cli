import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Caller } from '../../caller.js';
import { FlowError } from '../../flows/github.js';
import { MCP_SCOPES, expandScopes, isMcpScope, type Grant } from '../grant.js';
import {
  DEFAULT_MCP_KEY_DAYS, MAX_MCP_KEY_DAYS, MAX_MCP_KEYS, daysToMs, mcpKeyPrefix, type McpKey, type McpKeyStore,
} from '../keys.js';
import { ClientError, allowsClaudeConnector, checkRegistration, isMetadataClientId, redirectMatches, type ResolvedClient } from './clients.js';
import type { AuthRequest, OAuthStore, OAuthToken } from './store.js';

/**
 * Connecting an assistant with OAuth (docs/mcp-server.md#connecting-with-oauth): what the Claude
 * app and other MCP clients use where a person cannot paste a key. Updraft is the authorization
 * server for its own MCP endpoint; the person signs in to the console as ever (Cognito), and
 * approves the connection there.
 *
 *  1. Discovery: /api/mcp answers 401 with the protected resource metadata's URL (RFC 9728), which
 *     names this deployment as the authorization server (RFC 8414 metadata).
 *  2. The client registers (RFC 7591), or names a Client ID Metadata Document as its client id.
 *  3. /api/oauth/authorize checks the client, its redirect URI and PKCE (S256, required), keeps the
 *     request for ten minutes and sends the browser to the console's /connect page.
 *  4. There the signed-in person sees the client and where the code goes,
 *     chooses scopes and how long the connection lasts, and approves or denies.
 *  5. Approving makes the connection (an assistant key row of kind `oauth`: listed, capped and
 *     revoked with the person's keys) and sends back a one-time code, good for a minute.
 *  6. /api/oauth/token exchanges the code, with its PKCE verifier, for an hour's access token and a
 *     refresh token. Each refresh token is used once; a second use revokes the connection.
 *
 * Every token names this endpoint as its resource (RFC 8707): a token for anything else is refused.
 */

export const ACCESS_TOKEN_SECONDS = 3600;
const REQUEST_SECONDS = 10 * 60;
const CODE_SECONDS = 60;
const CLIENT_IDLE_DAYS = 90;

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

const TOKEN = /^updraft_mcp_(at|rt)_([0-9a-f]{16})\.([0-9a-f]{64})$/;
export const isOAuthToken = (raw: string | undefined) => !!raw && TOKEN.test(raw);

export interface OAuthDeps {
  /** The deployment's public origin, e.g. https://updraft.readysetcloud.io. */
  origin: string;
  store: OAuthStore;
  keys: McpKeyStore;
  /** Redirect URIs (beside loopback) codes may be sent to. */
  redirectUris: readonly string[];
  /** Resolves a Client ID Metadata Document client (mcp/oauth/clients.ts metadataClients). */
  metadataClient: (clientId: string) => Promise<ResolvedClient>;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

/** An answer of the token, registration or revocation endpoint: its status and JSON body. */
export interface OAuthAnswer { status: 200 | 201 | 400 | 401; body: Record<string, unknown> }
/** The client id from `Authorization: Basic base64(id:secret)`, each part form-encoded (RFC 6749 §2.3.1), or null. */
export function basicClientId(header: string | undefined): string | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header?.trim() ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  const id = colon === -1 ? decoded : decoded.slice(0, colon);
  try {
    const out = decodeURIComponent(id.replace(/\+/g, ' '));
    return out || null;
  } catch {
    return null;
  }
}

const oauthError = (error: string, description: string, status: 400 | 401 = 400): OAuthAnswer => ({ status, body: { error, error_description: description } });

export function createOAuth(deps: OAuthDeps) {
  const origin = deps.origin.replace(/\/+$/, '');
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((e) => console.log(JSON.stringify(e)));
  // Every refusal is logged with its reason (never a code or token), so a client that fails to
  // connect shows in the logs at the step that refused it.
  const refuse = (error: string, description: string, status: 400 | 401 = 400): OAuthAnswer => {
    log({ mcpOAuth: 'refused', error, description });
    return oauthError(error, description, status);
  };
  const seconds = () => Math.floor(now() / 1000);
  const resource = `${origin}/api/mcp`;
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/api/mcp`;
  const sameResource = (r: string) => r.replace(/\/+$/, '') === resource;

  const resolveClient = async (clientId: string): Promise<ResolvedClient | null> => {
    if (isMetadataClientId(clientId)) return deps.metadataClient(clientId);
    if (!/^updraft_client_[0-9a-f]{32}$/.test(clientId)) return null;
    const c = await deps.store.getClient(clientId);
    if (!c) return null;
    // A registration in use stays; an unused one goes away (CLIENT_IDLE_DAYS).
    if (c.expiresAt - seconds() < (CLIENT_IDLE_DAYS - 1) * 86_400) await deps.store.putClient({ ...c, expiresAt: seconds() + CLIENT_IDLE_DAYS * 86_400 }).catch(() => undefined);
    return { clientId, clientName: c.clientName, kind: 'registered', redirectUris: c.redirectUris };
  };

  /** Tokens for a connection: an access token for an hour (never past the connection) and a refresh token for the connection's life. */
  const issue = async (grant: McpKey, clientId: string, scopes: string[]): Promise<OAuthAnswer> => {
    const grantEnds = Math.floor(Date.parse(grant.expiresAt) / 1000);
    const mint = async (kind: 'access' | 'refresh', expiresAt: number) => {
      const tokenId = randomBytes(8).toString('hex');
      const secret = randomBytes(32).toString('hex');
      const row: OAuthToken = { tokenId, kind, grantId: grant.keyId, clientId, hash: sha256hex(secret), scopes, expiresAt };
      await deps.store.putToken(row);
      return `updraft_mcp_${kind === 'access' ? 'at' : 'rt'}_${tokenId}.${secret}`;
    };
    const accessEnds = Math.min(seconds() + ACCESS_TOKEN_SECONDS, grantEnds);
    const access = await mint('access', accessEnds);
    const refresh = await mint('refresh', grantEnds);
    return { status: 200, body: { access_token: access, token_type: 'Bearer', expires_in: accessEnds - seconds(), refresh_token: refresh, scope: scopes.join(' ') } };
  };

  /** The live connection a token points at, or null: revoked, expired, or not a connection. */
  const connection = async (grantId: string): Promise<McpKey | null> => {
    const grant = await deps.keys.get(grantId);
    return grant && grant.kind === 'oauth' && Date.parse(grant.expiresAt) > now() ? grant : null;
  };

  const parseToken = (raw: string) => {
    const m = TOKEN.exec(raw.trim());
    return m ? { kind: m[1] === 'at' ? ('access' as const) : ('refresh' as const), tokenId: m[2]!, secret: m[3]! } : null;
  };
  const findToken = async (raw: string, kind: 'access' | 'refresh'): Promise<OAuthToken | null> => {
    const parsed = parseToken(raw);
    if (!parsed || parsed.kind !== kind) return null;
    const row = await deps.store.getToken(parsed.tokenId);
    // Hash even when there is no row, so an unknown token takes as long as a wrong one.
    const ok = sameHash(sha256hex(parsed.secret), row?.hash ?? '0'.repeat(64));
    return ok && row && row.kind === kind ? row : null;
  };

  return {
    /** Whether the Claude app's custom connectors can connect: its callback is allowed (clients.ts). */
    claudeConnector: allowsClaudeConnector(deps.redirectUris),
    resource,
    resourceMetadataUrl,

    protectedResourceMetadata: () => ({
      resource,
      authorization_servers: [origin],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: 'Updraft Cloud',
      resource_documentation: 'https://github.com/allenheltondev/software-factory-cli/blob/main/docs/mcp-server.md',
    }),

    authorizationServerMetadata: () => ({
      issuer: origin,
      authorization_endpoint: `${origin}/api/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      revocation_endpoint: `${origin}/api/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...MCP_SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }),

    /** RFC 7591. Every client is public: whatever authentication it asks for, it is told `none`. */
    async register(body: unknown): Promise<OAuthAnswer> {
      let checked: { clientName: string; redirectUris: string[] };
      try {
        checked = checkRegistration(body, deps.redirectUris);
      } catch (err) {
        if (err instanceof ClientError) return refuse(err.code, err.message);
        throw err;
      }
      const clientId = `updraft_client_${randomBytes(16).toString('hex')}`;
      const issuedAt = seconds();
      await deps.store.putClient({ clientId, clientName: checked.clientName, redirectUris: checked.redirectUris, createdAt: new Date(now()).toISOString(), expiresAt: issuedAt + CLIENT_IDLE_DAYS * 86_400 });
      log({ mcpOAuth: 'client registered', clientId, clientName: checked.clientName, redirectUris: checked.redirectUris });
      return { status: 201, body: {
        client_id: clientId, client_id_issued_at: issuedAt, client_name: checked.clientName, redirect_uris: checked.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
      } };
    },

    /**
     * Where to send the browser: the console's consent page, or, once the redirect URI is known to be
     * the client's own, back to it with an error. Before then an error goes to the console, never to
     * a URI nobody has vouched for.
     */
    async authorize(q: URLSearchParams): Promise<string> {
      const toConsole = (error: string, description: string) => {
        log({ mcpOAuth: 'authorize refused', error, description, clientId: q.get('client_id'), redirectUri: q.get('redirect_uri') });
        return `${origin}/connect?${new URLSearchParams({ error, error_description: description })}`;
      };
      const clientId = q.get('client_id') ?? '';
      let client: ResolvedClient | null;
      try {
        client = clientId ? await resolveClient(clientId) : null;
      } catch (err) {
        if (err instanceof ClientError) return toConsole('invalid_client', err.message);
        throw err;
      }
      if (!client) return toConsole('invalid_client', 'This assistant is not registered with Updraft. Try connecting again from the assistant.');
      const given = q.get('redirect_uri');
      const redirectUri = given ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : '');
      if (!redirectUri || !redirectMatches(redirectUri, client.redirectUris)) {
        return toConsole('invalid_request', 'The assistant asked to send you back somewhere it did not register.');
      }
      const state = q.get('state') ?? undefined;
      const back = (error: string, description: string) => {
        log({ mcpOAuth: 'authorize refused', error, description, clientId: client.clientId, redirectUri });
        const u = new URL(redirectUri);
        u.searchParams.set('error', error);
        u.searchParams.set('error_description', description);
        if (state !== undefined) u.searchParams.set('state', state);
        u.searchParams.set('iss', origin);
        return u.toString();
      };
      if (q.get('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported');
      const challenge = q.get('code_challenge') ?? '';
      if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
        return back('invalid_request', 'PKCE is required: code_challenge with code_challenge_method=S256');
      }
      const asked = q.get('resource');
      if (asked !== null && !sameResource(asked)) return back('invalid_target', `This server issues tokens only for ${resource}`);
      const scopes = [...new Set((q.get('scope') ?? '').split(' ').filter(isMcpScope))];
      const requestId = randomBytes(16).toString('hex');
      const request: AuthRequest = {
        requestId, clientId: client.clientId, clientName: client.clientName, clientKind: client.kind, redirectUri, codeChallenge: challenge,
        scopes, resource, createdAt: new Date(now()).toISOString(), expiresAt: seconds() + REQUEST_SECONDS, ...(state !== undefined ? { state } : {}),
      };
      await deps.store.putRequest(request);
      return `${origin}/connect?request=${requestId}`;
    },

    /** What the consent page shows. */
    async consent(_caller: Caller, requestId: string) {
      const r = /^[0-9a-f]{32}$/.test(requestId) ? await deps.store.getRequest(requestId) : null;
      if (!r) throw new FlowError('not_found', 404, 'This connection request has expired. Start connecting again from your assistant.');
      const returnsTo = new URL(r.redirectUri);
      return {
        requestId, clientName: r.clientName, clientKind: r.clientKind,
        // A metadata client's id is its URL: its host is who it is. A registered client's name is its own claim.
        ...(r.clientKind === 'metadata' ? { clientHost: new URL(r.clientId).host } : {}),
        returnsTo: returnsTo.protocol === 'http:' ? 'an app on this computer' : returnsTo.host,
        requestedScopes: r.scopes, scopes: MCP_SCOPES, defaultDays: DEFAULT_MCP_KEY_DAYS, maxDays: MAX_MCP_KEY_DAYS,
        expiresAt: new Date(r.expiresAt * 1000).toISOString(),
      };
    },

    /** The person approves: the connection is made, and the browser goes back to the client with a code. */
    async approve(caller: Caller, requestId: string, raw: unknown): Promise<{ redirect: string }> {
      // Any signed-in session may approve. Unlike creating a key, which shows a secret, approving
      // hands nothing to the page: the code goes only to an allow-listed redirect the person sees,
      // they choose the scopes, and the connection is listed and removable at once. Asking for a
      // fresh sign-in here refused nearly every real connection, since a console session is older.
      if (!caller.username) throw new FlowError('sign_in_again', 403, 'Sign out and sign in again to connect an assistant');
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (scopes.length === 0 || !scopes.every(isMcpScope)) throw new FlowError('invalid_mcp_key', 400, `Choose one or more scopes: ${MCP_SCOPES.join(', ')}`);
      const days = body.days === undefined || body.days === null ? DEFAULT_MCP_KEY_DAYS : Number(body.days);
      if (!Number.isSafeInteger(days) || days < 1 || days > MAX_MCP_KEY_DAYS) throw new FlowError('invalid_mcp_key', 400, `A connection lasts 1–${MAX_MCP_KEY_DAYS} days`);
      const r = /^[0-9a-f]{32}$/.test(requestId) ? await deps.store.takeRequest(requestId) : null;
      if (!r) throw new FlowError('not_found', 404, 'This connection request has expired or was already answered. Start connecting again from your assistant.');

      const at = now();
      for (const k of await deps.keys.list(caller.sub)) if (!(Date.parse(k.expiresAt) > at)) await deps.keys.remove(caller.sub, k.keyId);
      const keyId = randomBytes(8).toString('hex');
      const returnsTo = new URL(r.redirectUri);
      const grant: McpKey = {
        keyId, kind: 'oauth', label: r.clientName, scopes: scopes as string[], prefix: mcpKeyPrefix(keyId),
        // A connection has no key of its own: this hash is of a secret never issued, so no key matches it.
        hash: sha256hex(randomBytes(32).toString('hex')),
        userSub: caller.sub, username: caller.username, ...(caller.email ? { email: caller.email } : {}), ...(caller.name ? { name: caller.name } : {}),
        clientId: r.clientId, returnsTo: returnsTo.protocol === 'http:' ? 'localhost' : returnsTo.host,
        createdAt: new Date(at).toISOString(), expiresAt: new Date(at + daysToMs(days)).toISOString(),
      };
      const stored = await deps.keys.put(grant, MAX_MCP_KEYS);
      if (stored === 'full') throw new FlowError('invalid_mcp_key', 400, `You can hold at most ${MAX_MCP_KEYS} assistant keys and connections; remove one on the AI assistant keys page first`);
      if (stored === 'conflict') throw new FlowError('key_changed', 409, 'The connection could not be made; start again from your assistant');

      const code = randomBytes(32).toString('hex');
      await deps.store.putCode({ codeHash: sha256hex(code), grantId: keyId, clientId: r.clientId, redirectUri: r.redirectUri, codeChallenge: r.codeChallenge,
        resource: r.resource, scopes: scopes as string[], expiresAt: seconds() + CODE_SECONDS });
      log({ mcpOAuth: 'connection approved', keyId, clientId: r.clientId, clientName: r.clientName, scopes });
      const u = new URL(r.redirectUri);
      u.searchParams.set('code', code);
      if (r.state !== undefined) u.searchParams.set('state', r.state);
      u.searchParams.set('iss', origin);
      return { redirect: u.toString() };
    },

    /** The person denies: nothing is made, and the client is told. */
    async deny(_caller: Caller, requestId: string): Promise<{ redirect: string }> {
      const r = /^[0-9a-f]{32}$/.test(requestId) ? await deps.store.takeRequest(requestId) : null;
      if (!r) throw new FlowError('not_found', 404, 'This connection request has expired or was already answered.');
      const u = new URL(r.redirectUri);
      u.searchParams.set('error', 'access_denied');
      u.searchParams.set('error_description', 'The person did not approve the connection');
      if (r.state !== undefined) u.searchParams.set('state', r.state);
      u.searchParams.set('iss', origin);
      return { redirect: u.toString() };
    },

    /** The token endpoint (RFC 6749 §3.2): the authorization code and refresh token grants. */
    async token(form: URLSearchParams, authorization?: string): Promise<OAuthAnswer> {
      // A client may name itself in the body (client_secret_post, none) or with HTTP Basic
      // (client_secret_basic, RFC 6749 §2.3.1). Every client here is public, so a secret it sends
      // is ignored, but the two must not disagree.
      const basic = basicClientId(authorization);
      const given = form.get('client_id');
      if (basic && given && basic !== given) return refuse('invalid_client', 'client_id in the body and in the Authorization header differ', 401);
      const clientId = basic ?? given ?? '';
      const asked = form.get('resource');
      if (asked !== null && !sameResource(asked)) return refuse('invalid_target', `This server issues tokens only for ${resource}`);
      const grantType = form.get('grant_type');

      if (grantType === 'authorization_code') {
        const code = form.get('code') ?? '';
        const row = /^[0-9a-f]{64}$/.test(code) ? await deps.store.takeCode(sha256hex(code)) : null;
        if (!row) return refuse('invalid_grant', 'The code is unknown, used or expired');
        if (row.clientId !== clientId) return refuse('invalid_grant', 'The code was issued to another client');
        const redirect = form.get('redirect_uri');
        if (redirect !== null && redirect !== row.redirectUri) return refuse('invalid_grant', 'redirect_uri does not match the one the code was issued for');
        const verifier = form.get('code_verifier') ?? '';
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || s256(verifier) !== row.codeChallenge) return refuse('invalid_grant', 'The PKCE code_verifier does not match');
        const grant = await connection(row.grantId);
        if (!grant) return refuse('invalid_grant', 'The connection was removed');
        return issue(grant, clientId, grant.scopes);
      }

      if (grantType === 'refresh_token') {
        const row = await findToken(form.get('refresh_token') ?? '', 'refresh');
        if (!row) return refuse('invalid_grant', 'The refresh token is unknown, revoked or expired');
        if (row.clientId !== clientId) return refuse('invalid_grant', 'The refresh token was issued to another client');
        const grant = await connection(row.grantId);
        if (!grant) return refuse('invalid_grant', 'The connection was removed');
        if (!(await deps.store.useRefresh(row.tokenId, new Date(now()).toISOString()))) {
          // A refresh token used twice was copied: end the connection, so neither copy works.
          await deps.keys.remove(grant.userSub, grant.keyId);
          log({ mcpOAuth: 'refresh token reused: connection revoked', keyId: grant.keyId, clientId });
          return refuse('invalid_grant', 'The refresh token was already used; the connection has been revoked');
        }
        const narrowed = form.get('scope');
        const scopes = narrowed ? narrowed.split(' ').filter((s) => grant.scopes.includes(s)) : grant.scopes;
        if (narrowed && scopes.length === 0) return refuse('invalid_scope', 'The scopes asked for are not part of this connection');
        return issue(grant, clientId, scopes);
      }

      return refuse('unsupported_grant_type', 'Use authorization_code or refresh_token');
    },

    /** RFC 7009: always 200. A refresh token ends its connection; an access token only itself. */
    async revoke(form: URLSearchParams, authorization?: string): Promise<OAuthAnswer> {
      const basic = basicClientId(authorization);
      if (basic && !form.get('client_id')) form.set('client_id', basic);
      const raw = form.get('token') ?? '';
      const parsed = parseToken(raw);
      if (parsed) {
        const row = await findToken(raw, parsed.kind);
        if (row && (!form.get('client_id') || row.clientId === form.get('client_id'))) {
          if (row.kind === 'refresh') {
            const grant = await connection(row.grantId);
            if (grant) await deps.keys.remove(grant.userSub, grant.keyId);
          }
          await deps.store.deleteToken(row.tokenId);
        }
      }
      return { status: 200, body: {} };
    },

    /** The grant behind a live access token for this endpoint, or null. */
    async verifyAccessToken(raw: string): Promise<Grant | null> {
      const row = await findToken(raw, 'access');
      if (!row) return null;
      const grant = await connection(row.grantId);
      if (!grant) return null;
      if (!grant.lastUsedAt || now() - Date.parse(grant.lastUsedAt) >= 60_000) {
        await deps.keys.touch(grant.keyId, new Date(now()).toISOString()).catch(() => undefined);
      }
      return {
        keyId: grant.keyId, label: grant.label, scopes: expandScopes(row.scopes), expiresAt: grant.expiresAt,
        user: { sub: grant.userSub, username: grant.username, ...(grant.email ? { email: grant.email } : {}), ...(grant.name ? { name: grant.name } : {}) },
      };
    },
  };
}
export type OAuth = ReturnType<typeof createOAuth>;
