import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Who may ask for a connection, and where a code may be sent (mcp/oauth/service.ts).
 *
 * A client is either registered (RFC 7591 Dynamic Client Registration: it sends its name and
 * redirect URIs to /api/oauth/register and gets a client id) or identified by a Client ID Metadata
 * Document (its client id is an https URL serving its name and redirect URIs, fetched here).
 *
 * Either way, a code is only ever sent to a redirect URI on the allow list: the assistants this
 * deployment trusts (MCP_OAUTH_REDIRECT_URIS; by default Claude's and Muse's callbacks), or a loopback address
 * on the person's own machine (RFC 8252: a native client such as Claude Code, on any port). The
 * consent page shows where the code goes, since a registered client's name is only its own claim.
 */

/** Where the Claude app's custom connectors send people back to. */
export const CLAUDE_CALLBACKS: readonly string[] = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
/** Where Meta's Muse agent sends people back to after connecting. */
export const MUSE_CALLBACK = 'https://agent.meta.ai/api/hatch/oauth/callback';
/** The assistants trusted when MCP_OAUTH_REDIRECT_URIS is not set. */
export const DEFAULT_REDIRECT_URIS: readonly string[] = [...CLAUDE_CALLBACKS, MUSE_CALLBACK];

/**
 * Whether the Claude app's custom connectors can finish signing in: one of its callbacks is on the
 * allow list. A custom MCP_OAUTH_REDIRECT_URIS replaces the defaults and may leave them out, which
 * leaves OAuth on for loopback clients (Claude Code) but not for the Claude app.
 */
export function allowsClaudeConnector(allowed: readonly string[]): boolean {
  return CLAUDE_CALLBACKS.some((uri) => allowed.includes(uri));
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A loopback redirect (http, localhost / 127.0.0.1 / ::1, any port): the code never leaves the person's machine. */
export function isLoopback(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname) && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

/** Whether a code may be sent to this redirect URI at all: an exact match on the allow list, or loopback. */
export function redirectAllowed(uri: string, allowed: readonly string[]): boolean {
  return allowed.includes(uri) || isLoopback(uri);
}

/**
 * Whether `given` matches one of a client's registered redirect URIs: exactly, or for a loopback
 * URI with any port (RFC 8252 §7.3: a native app picks its port when it runs).
 */
export function redirectMatches(given: string, registered: readonly string[]): boolean {
  if (registered.includes(given)) return true;
  if (!isLoopback(given)) return false;
  const g = new URL(given);
  return registered.some((r) => {
    if (!isLoopback(r)) return false;
    const u = new URL(r);
    return u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
  });
}

/** What a client is shown as, and where it may send codes. */
export interface ResolvedClient {
  clientId: string;
  clientName: string;
  kind: 'registered' | 'metadata';
  redirectUris: string[];
}

const printable = (s: string) => !Array.from(s).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
const cleanName = (raw: unknown, fallback: string) => {
  const name = typeof raw === 'string' ? raw.trim() : '';
  return name && name.length <= 100 && printable(name) ? name : fallback;
};

export class ClientError extends Error {
  constructor(readonly code: 'invalid_client_metadata' | 'invalid_redirect_uri' | 'invalid_client', message: string) {
    super(message);
  }
}

/**
 * A registration request's metadata (RFC 7591 §2), checked: redirect URIs on the allow list, the
 * authorization code grant, and no client secret (every client here is public and uses PKCE).
 */
export function checkRegistration(body: unknown, allowed: readonly string[]): { clientName: string; redirectUris: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ClientError('invalid_client_metadata', 'The registration must be a JSON object');
  const b = body as Record<string, unknown>;
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (uris.length === 0 || uris.length > 10 || !uris.every((u): u is string => typeof u === 'string' && u.length <= 500)) {
    throw new ClientError('invalid_redirect_uri', 'redirect_uris must list 1-10 URIs');
  }
  const refused = uris.filter((u) => !redirectAllowed(u, allowed));
  if (refused.length) throw new ClientError('invalid_redirect_uri', `This server does not send codes to ${refused.join(', ')}`);
  const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code'];
  if (!grants.every((g) => g === 'authorization_code' || g === 'refresh_token') || !grants.includes('authorization_code')) {
    throw new ClientError('invalid_client_metadata', 'Only the authorization_code and refresh_token grants are supported');
  }
  const responses = Array.isArray(b.response_types) ? b.response_types : ['code'];
  if (!responses.every((r) => r === 'code')) throw new ClientError('invalid_client_metadata', 'Only the code response type is supported');
  return { clientName: cleanName(b.client_name, 'An MCP client'), redirectUris: [...new Set(uris)] };
}

/** A client id that names a Client ID Metadata Document: an https URL with a path, no fragment or credentials. */
export function isMetadataClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === 'https:' && u.pathname !== '/' && !u.hash && !u.username && !u.password && isIP(u.hostname.replace(/^\[|\]$/g, '')) === 0;
  } catch {
    return false;
  }
}

/** No private, loopback, link-local or otherwise internal address: a metadata URL must be the public internet. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224);
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPublicAddress(v6.slice(7));
  return !(v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
    v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff'));
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type Resolve = (host: string) => Promise<string[]>;

const MAX_DOCUMENT_BYTES = 64 * 1024;
const CACHE_MS = 5 * 60 * 1000;

/**
 * Fetches and checks a Client ID Metadata Document: https only, a public address, no redirects, at
 * most 64 KiB, within 5 seconds; its `client_id` must be the URL it was fetched from, and its
 * redirect URIs must each be allowed here. Kept for five minutes.
 */
export function metadataClients({ fetch: fetchImpl = fetch as FetchLike, resolve = async (h) => (await lookup(h, { all: true })).map((a) => a.address), allowed, now = Date.now }:
  { fetch?: FetchLike; resolve?: Resolve; allowed: readonly string[]; now?: () => number }) {
  const cache = new Map<string, { at: number; client: ResolvedClient }>();
  return async (clientId: string): Promise<ResolvedClient> => {
    const hit = cache.get(clientId);
    if (hit && now() - hit.at < CACHE_MS) return hit.client;
    if (!isMetadataClientId(clientId)) throw new ClientError('invalid_client', 'The client id is not a client metadata URL');
    const url = new URL(clientId);
    const addresses = await resolve(url.hostname).catch(() => []);
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) throw new ClientError('invalid_client', `The client metadata host ${url.hostname} is not reachable from here`);
    let res: Response;
    try {
      res = await fetchImpl(clientId, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    } catch {
      throw new ClientError('invalid_client', `The client metadata at ${clientId} could not be fetched`);
    }
    if (!res.ok) throw new ClientError('invalid_client', `The client metadata at ${clientId} answered ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_DOCUMENT_BYTES) throw new ClientError('invalid_client', 'The client metadata document is too large');
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ClientError('invalid_client', 'The client metadata document is not JSON');
    }
    if (doc.client_id !== clientId) throw new ClientError('invalid_client', 'The client metadata document names another client_id');
    const method = doc.token_endpoint_auth_method;
    if (method !== undefined && method !== 'none') throw new ClientError('invalid_client', 'Only public clients (token_endpoint_auth_method none) are supported');
    const { redirectUris } = checkRegistration({ ...doc, client_name: undefined }, allowed);
    const client: ResolvedClient = { clientId, kind: 'metadata', clientName: cleanName(doc.client_name, url.hostname), redirectUris };
    cache.set(clientId, { at: now(), client });
    return client;
  };
}
