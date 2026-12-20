import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Caller } from '../caller.js';
import { inProcessBackend, type AppFetch } from './backend.js';
import type { UserDirectory } from './directory.js';
import type { Grant } from './grant.js';
import { verifyMcpKey, type McpKeyStore } from './keys.js';
import { buildServer } from './server.js';
import { isOAuthToken, type OAuth } from './oauth/service.js';

/**
 * The MCP endpoint (docs/mcp-server.md): `POST /api/mcp`, Streamable HTTP served statelessly by the
 * official SDK. One fresh server per request, bound to the caller's grant, answering in plain JSON
 * (no event stream, which a Lambda behind API Gateway could not hold open anyway). In stateless
 * mode every request is taken as initialized, so a client that skips `initialize` works too.
 *
 * It has no API Gateway authorizer (infra/template.yaml): every request is checked here, in order:
 *
 *  1. a bearer key that verifyMcpKey accepts, or an OAuth access token for this endpoint
 *     (mcp/oauth/service.ts), else 401, whose challenge names the protected resource metadata
 *     when OAuth is on (RFC 9728), so an MCP client can find where to connect;
 *  2. its person still enabled in the user pool, else 403, and 503 when the pool cannot say (fail
 *     closed: a disabled person must not get in because Cognito blinked);
 *  3. no browser `Origin`, or one on MCP_ALLOWED_ORIGINS, else 403;
 *  4. POST, else 405: stateless, there is no session to stream to (GET) or end (DELETE).
 */

export const CORRELATION_HEADER = 'x-correlation-id';
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** A caller's correlation id is echoed only when it looks like one, so a log line never carries what a caller chose. */
export const correlationId = (presented: string | null | undefined) => (presented && CORRELATION_ID.test(presented) ? presented : crypto.randomUUID());

export interface McpEndpointDeps {
  keys: McpKeyStore;
  /** Absent: the endpoint refuses every request (503), never lets one in unchecked. */
  directory?: UserDirectory;
  /** Browser origins allowed to call the endpoint. Agents send no Origin. */
  allowedOrigins: readonly string[];
  /** OAuth connections (the Claude app and other clients that cannot send a key). Absent: keys only. */
  oauth?: OAuth;
  /** The app's own fetch, which the tools call routes through (mcp/backend.ts). */
  fetch: AppFetch;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

function refusal(status: number, message: string, cid: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }), {
    status,
    headers: { 'content-type': 'application/json', [CORRELATION_HEADER]: cid, ...headers },
  });
}

export const originAllowed = (origin: string | null, allowed: readonly string[]) =>
  origin === null || allowed.some((a) => a.replace(/\/+$/, '') === origin.replace(/\/+$/, ''));

const bearer = (header: string | null) => {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return m ? m[1] : undefined;
};

export async function handleMcp(req: Request, deps: McpEndpointDeps): Promise<Response> {
  const log = deps.log ?? ((e) => console.log(JSON.stringify(e)));
  const cid = correlationId(req.headers.get(CORRELATION_HEADER));
  if (!deps.directory) return refusal(503, 'Assistant keys are not configured on this deployment', cid);

  let grant: Grant | null;
  const presented = bearer(req.headers.get('authorization'));
  try {
    grant = isOAuthToken(presented)
      ? (deps.oauth ? await deps.oauth.verifyAccessToken(presented!) : null)
      : await verifyMcpKey(presented, { keys: deps.keys, ...(deps.now ? { now: deps.now } : {}), logError: (err) => log({ mcp: 'key last use not recorded', correlationId: cid, error: String(err) }) });
  } catch (err) {
    log({ mcp: 'key check failed', correlationId: cid, error: err instanceof Error ? err.message : String(err) });
    return refusal(503, 'Could not check the assistant key. Try again shortly.', cid);
  }
  if (!grant) {
    const challenge = [
      ...(presented ? ['error="invalid_token"'] : []),
      ...(deps.oauth ? [`resource_metadata="${deps.oauth.resourceMetadataUrl}"`] : []),
    ];
    return refusal(401, 'Connect with OAuth, or send a live Updraft assistant key (Authorization: Bearer updraft_mcp_...).', cid,
      { 'www-authenticate': challenge.length ? `Bearer ${challenge.join(', ')}` : 'Bearer' });
  }

  let allowed: boolean;
  try {
    allowed = await deps.directory.mayUse(grant.user);
  } catch (err) {
    log({ mcp: 'user check failed', keyId: grant.keyId, correlationId: cid, error: err instanceof Error ? err.message : String(err) });
    return refusal(503, "Could not confirm this key's person may still use Updraft. Try again shortly.", cid);
  }
  if (!allowed) {
    log({ mcp: 'key refused: its person may no longer use Updraft', keyId: grant.keyId, correlationId: cid });
    return refusal(403, "This key's person may no longer use Updraft.", cid);
  }

  const origin = req.headers.get('origin');
  if (!originAllowed(origin, deps.allowedOrigins)) {
    log({ mcp: 'browser origin refused', origin, correlationId: cid });
    return refusal(403, 'Browser origin not allowed.', cid);
  }
  if (req.method !== 'POST') return refusal(405, 'Method not allowed: send MCP messages with POST.', cid, { allow: 'POST' });

  log({ mcp: 'request', keyId: grant.keyId, label: grant.label, correlationId: cid });
  const caller: Caller = {
    sub: grant.user.sub, via: 'assistant',
    ...(grant.user.email ? { email: grant.user.email } : {}), ...(grant.user.name ? { name: grant.user.name } : {}),
  };
  const logError = (entry: Record<string, unknown>) => log({ ...entry, keyId: grant.keyId });
  const { server } = buildServer({ grant, backend: inProcessBackend(deps.fetch, caller, cid, logError), correlationId: cid, logError });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    const headers = new Headers(res.headers);
    headers.set(CORRELATION_HEADER, cid);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } finally {
    await server.close().catch(() => undefined);
  }
}
