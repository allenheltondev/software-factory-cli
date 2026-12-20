import { createHash, randomBytes } from 'node:crypto';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Caller } from '../../caller.js';
import type { GitHubFlows } from '../../flows/github.js';
import { createMcpKeyService } from '../key-service.js';
import { createMemoryMcpKeyStore, verifyMcpKey } from '../keys.js';
import { CLAUDE_CALLBACKS, DEFAULT_REDIRECT_URIS, MUSE_CALLBACK, isPublicAddress, metadataClients, redirectMatches, type FetchLike } from './clients.js';
import { basicClientId, createOAuth } from './service.js';
import { createMemoryOAuthStore } from './store.js';

const ORIGIN = 'https://updraft.test';
const CLAUDE = CLAUDE_CALLBACKS[0]!;
const CIMD = 'https://client.example.com/oauth/client.json';

function setup({ authTime = () => Math.floor(Date.now() / 1000) - 60, cimd, redirectUris = DEFAULT_REDIRECT_URIS }: { authTime?: () => number; cimd?: Record<string, unknown>; redirectUris?: readonly string[] } = {}) {
  const keys = createMemoryMcpKeyStore();
  const store = createMemoryOAuthStore();
  const fetchDoc: FetchLike = async (url) => (url === CIMD && cimd ? new Response(JSON.stringify(cimd), { headers: { 'content-type': 'application/json' } }) : new Response('nope', { status: 404 }));
  const logs: Record<string, unknown>[] = [];
  const oauth = createOAuth({
    origin: ORIGIN, store, keys, redirectUris, log: (e) => void logs.push(e as Record<string, unknown>),
    metadataClient: metadataClients({ fetch: fetchDoc, resolve: async (h) => (h === 'client.example.com' ? ['93.184.216.34'] : ['10.0.0.5']), allowed: redirectUris }),
  });
  const person = (): Caller => ({ sub: 'user-1', email: 'pat@example.com', username: 'pat', authTime: authTime() });
  const github = { status: async () => ({ configured: true, linked: null, tenants: [] }) } as unknown as GitHubFlows;
  const app = createApp({ resolveCaller: () => person(), github, mcpKeys: createMcpKeyService({ keys, oauth }), mcp: { keys, oauth, allowedOrigins: [], directory: { mayUse: async () => true }, log: () => undefined } });
  const fetchApp = async (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init));
  return { app, keys, store, oauth, fetchApp, logs };
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const LIST = { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) };

async function register(app: ReturnType<typeof setup>['app'], redirect = CLAUDE) {
  const res = await app.request('/api/oauth/register', json({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_post' }));
  return { res, body: (await res.json()) as Record<string, string> };
}

/** Authorize, approve on the consent page, and return the code. */
async function approveFlow(s: ReturnType<typeof setup>, clientId: string, opts: { scopes?: string[]; redirect?: string; challenge?: string } = {}) {
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: opts.redirect ?? CLAUDE, code_challenge: opts.challenge ?? challenge,
    code_challenge_method: 'S256', state: 'st8', scope: 'jobs:read', resource: `${ORIGIN}/api/mcp` });
  const go = await s.app.request(`/api/oauth/authorize?${q}`);
  expect(go.status).toBe(302);
  const consent = new URL(go.headers.get('location')!);
  expect(consent.origin + consent.pathname).toBe(`${ORIGIN}/connect`);
  const requestId = consent.searchParams.get('request')!;
  const view = (await (await s.app.request(`/api/v1/oauth/requests/${requestId}`)).json()) as Record<string, unknown>;
  const approved = await s.app.request(`/api/v1/oauth/requests/${requestId}/approve`, json({ scopes: opts.scopes ?? ['all:read'] }));
  const back = new URL(((await approved.json()) as { redirect: string }).redirect);
  return { view, back, code: back.searchParams.get('code')!, verifier };
}

describe('OAuth discovery', () => {
  it('points an unauthenticated MCP client at the protected resource metadata, and that at this server', async () => {
    const { app } = setup();
    const res = await app.request('/api/mcp', LIST);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`);
    const prm = (await (await app.request('/.well-known/oauth-protected-resource/api/mcp')).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN] });
    const as = (await (await app.request('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
    expect(as).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
      registration_endpoint: `${ORIGIN}/api/oauth/register`, client_id_metadata_document_supported: true });
    expect((await app.request('/.well-known/oauth-authorization-server', { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'GET' } })).headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe("the keys page's connection flags", () => {
  it('says the Claude app cannot connect when a custom allow list leaves out its callbacks, though OAuth stays on for loopback', async () => {
    const s = setup({ redirectUris: ['https://assistant.example.com/oauth/callback'] });
    expect(await (await s.app.request('/api/v1/mcp-keys')).json()).toMatchObject({ oauth: true, claudeConnectorAvailable: false });
    // The server agrees: Claude's callback is refused, a loopback one (Claude Code) is not.
    expect((await register(s.app, CLAUDE)).body.error).toBe('invalid_redirect_uri');
    expect((await register(s.app, 'http://127.0.0.1:33418/callback')).res.status).toBe(201);
  });

  it('offers the Claude app with either Claude callback allowed, and reports no OAuth without the OAuth server', async () => {
    const s = setup({ redirectUris: ['https://claude.com/api/mcp/auth_callback'] });
    expect(await (await s.app.request('/api/v1/mcp-keys')).json()).toMatchObject({ oauth: true, claudeConnectorAvailable: true });
    const view = await createMcpKeyService({ keys: createMemoryMcpKeyStore() }).list({ sub: 'user-1' } as Caller);
    expect(view).toMatchObject({ oauth: false, claudeConnectorAvailable: false });
  });
});

describe('client registration', () => {
  it('registers a public client for an allowed redirect, whatever authentication it asked for', async () => {
    const { res, body } = await register(setup().app);
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ client_name: 'Claude', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' });
    expect(body.client_id).toMatch(/^updraft_client_[0-9a-f]{32}$/);
  });

  it("allows Muse's callback by default, but not something else on its host", async () => {
    const { app } = setup();
    expect(MUSE_CALLBACK).toBe('https://agent.meta.ai/api/hatch/oauth/callback');
    const { res, body } = await register(app, MUSE_CALLBACK);
    expect(res.status).toBe(201);
    expect(body.redirect_uris).toEqual([MUSE_CALLBACK]);
    expect((await register(app, 'https://agent.meta.ai/api/hatch/oauth/other')).body.error).toBe('invalid_redirect_uri');
  });

  it('refuses a redirect it does not trust, and takes any loopback port', async () => {
    const { app } = setup();
    expect((await register(app, 'https://evil.example/cb')).body.error).toBe('invalid_redirect_uri');
    expect((await register(app, 'http://localhost:53682/callback')).res.status).toBe(201);
    expect(redirectMatches('http://127.0.0.1:9999/callback', ['http://127.0.0.1:1234/callback'])).toBe(true);
    expect(redirectMatches('http://127.0.0.1:9999/other', ['http://127.0.0.1:1234/callback'])).toBe(false);
  });
});

describe('connecting', () => {
  it('connects a registered client end to end: consent, code, tokens, tools, refresh', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const { view, back, code, verifier } = await approveFlow(s, client.client_id!);
    expect(view).toMatchObject({ clientName: 'Claude', clientKind: 'registered', returnsTo: 'claude.ai', requestedScopes: ['jobs:read'] });
    expect(back.origin + back.pathname).toBe(CLAUDE);
    expect(back.searchParams.get('state')).toBe('st8');
    expect(back.searchParams.get('iss')).toBe(ORIGIN);

    const tokenRes = await s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id!, redirect_uri: CLAUDE, resource: `${ORIGIN}/api/mcp` }));
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get('cache-control')).toBe('no-store');
    const tokens = (await tokenRes.json()) as Record<string, string | number>;
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'all:read' });

    const listed = await s.app.request('/api/mcp', { ...LIST, headers: { ...LIST.headers, authorization: `Bearer ${tokens.access_token}` } });
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } }).result.tools;
    expect(tools.some((t) => t.name === 'whats_running')).toBe(true);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);

    // The connection is listed with the person's keys, and is no key itself.
    const keys = (await (await s.app.request('/api/v1/mcp-keys')).json()) as { oauth: boolean; keys: { kind?: string; label: string; returnsTo?: string; keyId: string }[] };
    expect(keys).toMatchObject({ oauth: true, claudeConnectorAvailable: true });
    expect(keys.keys).toEqual([expect.objectContaining({ kind: 'oauth', label: 'Claude', returnsTo: 'claude.ai' })]);
    expect(await verifyMcpKey(`updraft_mcp_${keys.keys[0]!.keyId}.${'0'.repeat(64)}`, { keys: s.keys })).toBeNull();

    // A refresh gives new tokens; the old refresh token used again revokes the connection.
    const refreshed = (await (await s.app.request('/api/oauth/token', form({ grant_type: 'refresh_token', refresh_token: String(tokens.refresh_token), client_id: client.client_id! }))).json()) as Record<string, string>;
    expect(refreshed.access_token).toMatch(/^updraft_mcp_at_/);
    const reused = await s.app.request('/api/oauth/token', form({ grant_type: 'refresh_token', refresh_token: String(tokens.refresh_token), client_id: client.client_id! }));
    expect(((await reused.json()) as { error: string }).error).toBe('invalid_grant');
    expect((await s.app.request('/api/mcp', { ...LIST, headers: { ...LIST.headers, authorization: `Bearer ${refreshed.access_token}` } })).status).toBe(401);
    expect(((await (await s.app.request('/api/v1/mcp-keys')).json()) as { keys: unknown[] }).keys).toEqual([]);
  });

  it('takes the client id from HTTP Basic auth too, ignoring a secret, and refuses one that disagrees with the body', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const basic = (id: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:whatever-secret`).toString('base64')}`;
    const { code, verifier } = await approveFlow(s, client.client_id!);
    const viaBasic = await s.app.request('/api/oauth/token', { ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CLAUDE }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic(client.client_id!) } });
    expect(viaBasic.status).toBe(200);
    const tokens = (await viaBasic.json()) as Record<string, string>;
    expect(tokens.access_token).toMatch(/^updraft_mcp_at_/);

    const other = await s.app.request('/api/oauth/token', { ...form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: client.client_id! }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic('updraft_client_someone_else') } });
    expect(other.status).toBe(401);
    expect(((await other.json()) as { error: string }).error).toBe('invalid_client');
    expect(basicClientId('Bearer abc')).toBeNull();
    expect(basicClientId(undefined)).toBeNull();
  });

  it('logs why each refused step was refused, without codes or tokens', async () => {
    const s = setup();
    await register(s.app, 'https://evil.example/cb');
    await s.app.request(`/api/oauth/authorize?client_id=updraft_client_${'0'.repeat(32)}`);
    await s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code: 'f'.repeat(64), client_id: 'x' }));
    expect(s.logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ mcpOAuth: 'refused', error: 'invalid_redirect_uri' }),
      expect.objectContaining({ mcpOAuth: 'authorize refused', error: 'invalid_client' }),
      expect.objectContaining({ mcpOAuth: 'refused', error: 'invalid_grant' }),
    ]));
    expect(JSON.stringify(s.logs)).not.toContain('f'.repeat(64));
  });

  it('refuses a wrong PKCE verifier, a second use of a code, and a token for another resource', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const { code, verifier } = await approveFlow(s, client.client_id!);
    const exchange = (fields: Record<string, string>) => s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code, client_id: client.client_id!, ...fields }));
    expect(((await (await exchange({ code_verifier: verifier, resource: 'https://elsewhere.example/mcp' })).json()) as { error: string }).error).toBe('invalid_target');
    expect(((await (await exchange({ code_verifier: pkce().verifier })).json()) as { error: string }).error).toBe('invalid_grant');
    // The failed exchange used the code up.
    expect(((await (await exchange({ code_verifier: verifier })).json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('sends errors back to a known redirect, and to the console for an unknown client or redirect', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const noPkce = await s.app.request(`/api/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id!, redirect_uri: CLAUDE, state: 'x' })}`);
    const back = new URL(noPkce.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(CLAUDE);
    expect(back.searchParams.get('error')).toBe('invalid_request');
    const wrongRedirect = await s.app.request(`/api/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id!, redirect_uri: 'https://evil.example/cb' })}`);
    expect(wrongRedirect.headers.get('location')).toMatch(new RegExp(`^${ORIGIN}/connect\\?error=invalid_request`));
    const unknown = await s.app.request(`/api/oauth/authorize?client_id=updraft_client_${'0'.repeat(32)}`);
    expect(unknown.headers.get('location')).toMatch(new RegExp(`^${ORIGIN}/connect\\?error=invalid_client`));
  });

  it('tells the client when the person denies, and only once', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const { challenge } = pkce();
    const go = await s.app.request(`/api/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id!, redirect_uri: CLAUDE, code_challenge: challenge, code_challenge_method: 'S256' })}`);
    const requestId = new URL(go.headers.get('location')!).searchParams.get('request')!;
    const denied = (await (await s.app.request(`/api/v1/oauth/requests/${requestId}/deny`, { method: 'POST' })).json()) as { redirect: string };
    expect(new URL(denied.redirect).searchParams.get('error')).toBe('access_denied');
    // Answered once: the request is gone.
    expect((await s.app.request(`/api/v1/oauth/requests/${requestId}/approve`, json({ scopes: ['all:read'] }))).status).toBe(404);
  });

  it('lets a session signed in hours ago approve, as a long-open console tab would', async () => {
    const s = setup({ authTime: () => Math.floor(Date.now() / 1000) - 8 * 3600 });
    const { body: client } = await register(s.app, MUSE_CALLBACK);
    const { back, code } = await approveFlow(s, client.client_id!, { redirect: MUSE_CALLBACK });
    expect(back.origin + back.pathname).toBe(MUSE_CALLBACK);
    expect(code).toMatch(/^[0-9a-f]{64}$/);
  });

  it('connects a Client ID Metadata Document client, showing its verified host', async () => {
    const s = setup({ cimd: { client_id: CIMD, client_name: 'Example Assistant', redirect_uris: [CLAUDE], token_endpoint_auth_method: 'none' } });
    const { view, code, verifier } = await approveFlow(s, CIMD);
    expect(view).toMatchObject({ clientName: 'Example Assistant', clientKind: 'metadata', clientHost: 'client.example.com' });
    const tokens = (await (await s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CIMD }))).json()) as Record<string, string>;
    expect(tokens.access_token).toMatch(/^updraft_mcp_at_/);
  });

  it('refuses a metadata document that names another client, or a host on a private network', async () => {
    const wrong = setup({ cimd: { client_id: 'https://other.example/c.json', redirect_uris: [CLAUDE] } });
    const go = await wrong.app.request(`/api/oauth/authorize?${new URLSearchParams({ client_id: CIMD, redirect_uri: CLAUDE })}`);
    expect(go.headers.get('location')).toMatch(/error=invalid_client/);
    const internal = await wrong.app.request(`/api/oauth/authorize?${new URLSearchParams({ client_id: 'https://internal.example/c.json', redirect_uri: CLAUDE })}`);
    expect(new URL(internal.headers.get('location')!).searchParams.get('error_description')).toMatch(/not reachable/);
    expect(['10.1.2.3', '127.0.0.1', '169.254.169.254', '192.168.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1'].some(isPublicAddress)).toBe(false);
    expect(isPublicAddress('93.184.216.34')).toBe(true);
  });

  it('ends a connection when its refresh token is revoked, or it is removed in the console', async () => {
    const s = setup();
    const { body: client } = await register(s.app);
    const first = await approveFlow(s, client.client_id!);
    const t1 = (await (await s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code: first.code, code_verifier: first.verifier, client_id: client.client_id! }))).json()) as Record<string, string>;
    expect((await s.app.request('/api/oauth/revoke', form({ token: t1.refresh_token!, client_id: client.client_id! }))).status).toBe(200);
    expect((await s.app.request('/api/mcp', { ...LIST, headers: { ...LIST.headers, authorization: `Bearer ${t1.access_token}` } })).status).toBe(401);

    const second = await approveFlow(s, client.client_id!);
    const t2 = (await (await s.app.request('/api/oauth/token', form({ grant_type: 'authorization_code', code: second.code, code_verifier: second.verifier, client_id: client.client_id! }))).json()) as Record<string, string>;
    const [conn] = ((await (await s.app.request('/api/v1/mcp-keys')).json()) as { keys: { keyId: string }[] }).keys;
    await s.app.request(`/api/v1/mcp-keys/${conn!.keyId}`, { method: 'DELETE' });
    expect((await s.app.request('/api/mcp', { ...LIST, headers: { ...LIST.headers, authorization: `Bearer ${t2.access_token}` } })).status).toBe(401);
  });

  it("works with the official MCP SDK's OAuth client: discovery, registration, consent and token exchange", async () => {
    const s = setup();
    const saved: { client?: OAuthClientInformationMixed; tokens?: OAuthTokens; verifier?: string; authUrl?: URL } = {};
    const provider: OAuthClientProvider = {
      redirectUrl: CLAUDE,
      clientMetadata: { client_name: 'SDK test client', redirect_uris: [CLAUDE], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
      state: () => 'sdk-state',
      clientInformation: () => saved.client,
      saveClientInformation: (c) => void (saved.client = c),
      tokens: () => saved.tokens,
      saveTokens: (t) => void (saved.tokens = t),
      redirectToAuthorization: (u) => void (saved.authUrl = u),
      saveCodeVerifier: (v) => void (saved.verifier = v),
      codeVerifier: () => saved.verifier!,
    };
    expect(await auth(provider, { serverUrl: `${ORIGIN}/api/mcp`, fetchFn: s.fetchApp })).toBe('REDIRECT');
    expect(saved.authUrl!.searchParams.get('resource')).toBe(`${ORIGIN}/api/mcp`);
    // The person's browser follows the authorize URL to the console and approves.
    const go = await s.app.request(saved.authUrl!.pathname + saved.authUrl!.search);
    const requestId = new URL(go.headers.get('location')!).searchParams.get('request')!;
    const { redirect } = (await (await s.app.request(`/api/v1/oauth/requests/${requestId}/approve`, json({ scopes: ['jobs:read'] }))).json()) as { redirect: string };
    expect(await auth(provider, { serverUrl: `${ORIGIN}/api/mcp`, authorizationCode: new URL(redirect).searchParams.get('code')!, fetchFn: s.fetchApp })).toBe('AUTHORIZED');
    expect(saved.tokens!.access_token).toMatch(/^updraft_mcp_at_/);
    expect((await s.app.request('/api/mcp', { ...LIST, headers: { ...LIST.headers, authorization: `Bearer ${saved.tokens!.access_token}` } })).status).toBe(200);
  });
});
