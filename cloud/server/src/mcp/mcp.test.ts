import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Caller } from '../caller.js';
import { FlowError, consoleStartNote, type GitHubFlows } from '../flows/github.js';
import type { StatusService } from '../tenants/status-service.js';
import { MCP_CALLER } from './backend.js';
import type { UserDirectory } from './directory.js';
import { expandScopes } from './grant.js';
import { createMcpKeyService } from './key-service.js';
import { MAX_MCP_KEYS, createMemoryMcpKeyStore, mintMcpKey, parseMcpKey, verifyMcpKey, type McpKey, type McpKeyStore } from './keys.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const person: Caller = { sub: 'user-1', email: 'pat@example.com', name: 'Pat Lee', username: 'pat', authTime: NOW / 1000 - 60 };

/** A key stored for `person` with these scopes; its plaintext. */
async function keyFor(keys: McpKeyStore, scopes: string[], extra: Partial<McpKey> = {}): Promise<string> {
  const m = mintMcpKey();
  await keys.put({ keyId: m.keyId, label: 'laptop', scopes, prefix: m.prefix, hash: m.hash, userSub: person.sub, username: 'pat', email: person.email!,
    createdAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 86_400_000).toISOString(), ...extra }, MAX_MCP_KEYS);
  return m.plaintext;
}

describe('assistant keys', () => {
  it('mints keys that parse, and refuses anything else', () => {
    const m = mintMcpKey();
    expect(m.plaintext).toMatch(/^updraft_mcp_[0-9a-f]{16}\.[0-9a-f]{64}$/);
    expect(parseMcpKey(m.plaintext)).toEqual({ keyId: m.keyId, secret: m.plaintext.split('.')[1] });
    expect(parseMcpKey(`${m.plaintext}0`)).toBeNull();
    expect(parseMcpKey('updraft_bk_1_0123456789abcdef_' + 'a'.repeat(64))).toBeNull();
  });

  it('verifies a live key as its person, with its scopes expanded; wrong, unknown and expired keys alike are null', async () => {
    const keys = createMemoryMcpKeyStore();
    const good = await keyFor(keys, ['all:read']);
    const expired = await keyFor(keys, ['jobs:write'], { expiresAt: new Date(NOW - 1).toISOString() });
    const grant = await verifyMcpKey(good, { keys, now: () => NOW });
    expect(grant).toMatchObject({ label: 'laptop', scopes: ['jobs:read', 'config:read', 'insights:read'], user: { sub: 'user-1', username: 'pat', email: 'pat@example.com' } });
    expect(await verifyMcpKey(expired, { keys, now: () => NOW })).toBeNull();
    expect(await verifyMcpKey(good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'), { keys, now: () => NOW })).toBeNull();
    expect(await verifyMcpKey(mintMcpKey().plaintext, { keys, now: () => NOW })).toBeNull();
    expect(await verifyMcpKey(undefined, { keys })).toBeNull();
    // A row left from an old OAuth connection is never a key, even with the right secret.
    const old = await keyFor(keys, ['all:read'], { kind: 'oauth' });
    expect(await verifyMcpKey(old, { keys, now: () => NOW })).toBeNull();
    // Its last use is recorded.
    expect((await keys.get(grant!.keyId))?.lastUsedAt).toBe(new Date(NOW).toISOString());
  });

  it('expands all:write to write only where an area has it', () => {
    expect(expandScopes(['all:write'])).toEqual(['jobs:write', 'config:write', 'insights:read']);
    expect(expandScopes(['insights:read', 'nonsense', 'insights:write'])).toEqual(['insights:read']);
  });
});

describe('assistant key service', () => {
  const service = (keys = createMemoryMcpKeyStore(), now = NOW) => ({ keys, svc: createMcpKeyService({ keys, now: () => now }) });

  it('creates a key shown once, lists it without its secret or hash, and revokes it', async () => {
    const { svc } = service();
    const out = await svc.create(person, { label: 'Claude on my laptop', scopes: ['all:read', 'jobs:write'] });
    expect(out.plaintext).toMatch(/^updraft_mcp_/);
    expect(out.key).toMatchObject({ label: 'Claude on my laptop', scopes: ['all:read', 'jobs:write'], expiresAt: new Date(NOW + 90 * 86_400_000).toISOString() });
    expect(JSON.stringify(await svc.list(person))).not.toMatch(/hash|plaintext|userSub|updraft_mcp_[0-9a-f]{16}\./);
    await svc.revoke(person, out.key.keyId);
    expect((await svc.list(person)).keys).toEqual([]);
  });

  it('needs a recent sign-in and a username', async () => {
    const { svc } = service();
    await expect(svc.create({ ...person, authTime: NOW / 1000 - 16 * 60 }, { label: 'x', scopes: ['jobs:read'] })).rejects.toMatchObject({ code: 'sign_in_again', status: 403 });
    await expect(svc.create({ ...person, authTime: undefined }, { label: 'x', scopes: ['jobs:read'] })).rejects.toMatchObject({ code: 'sign_in_again' });
    await expect(svc.create({ ...person, username: undefined }, { label: 'x', scopes: ['jobs:read'] })).rejects.toMatchObject({ code: 'sign_in_again' });
  });

  it('refuses a bad label, scope or lifetime', async () => {
    const { svc } = service();
    await expect(svc.create(person, { label: '', scopes: ['jobs:read'] })).rejects.toMatchObject({ code: 'invalid_mcp_key' });
    await expect(svc.create(person, { label: 'x', scopes: [] })).rejects.toMatchObject({ code: 'invalid_mcp_key' });
    await expect(svc.create(person, { label: 'x', scopes: ['insights:write'] })).rejects.toMatchObject({ code: 'invalid_mcp_key' });
    await expect(svc.create(person, { label: 'x', scopes: ['jobs:read'], days: 367 })).rejects.toMatchObject({ code: 'invalid_mcp_key' });
  });

  it('holds at most five keys a person, an expired one giving its place back', async () => {
    const { keys, svc } = service();
    for (let i = 0; i < MAX_MCP_KEYS; i++) await svc.create(person, { label: `k${i}`, scopes: ['jobs:read'], days: i === 0 ? 1 : 30 });
    await expect(svc.create(person, { label: 'six', scopes: ['jobs:read'] })).rejects.toMatchObject({ code: 'invalid_mcp_key' });
    // Two days later the one-day key has expired: it is removed, and the new key takes its place.
    const later = createMcpKeyService({ keys, now: () => NOW + 2 * 86_400_000 });
    const out = await later.create({ ...person, authTime: (NOW + 2 * 86_400_000) / 1000 }, { label: 'six', scopes: ['jobs:read'] });
    expect(out.keys.map((k) => k.label)).toEqual(['k1', 'k2', 'k3', 'k4', 'six']);
  });

  it("never revokes someone else's key", async () => {
    const { svc } = service();
    const { key } = await svc.create(person, { label: 'mine', scopes: ['jobs:read'] });
    await expect(svc.revoke({ sub: 'user-2' }, key.keyId)).rejects.toMatchObject({ status: 404 });
    expect((await svc.list(person)).keys).toHaveLength(1);
  });
});

/** The app with stand-ins for the services the tools reach, and what each was called with. */
function setup({ directory = { mayUse: async () => true } as UserDirectory | null, origins = [] as string[] } = {}) {
  const keys = createMemoryMcpKeyStore();
  const seen: { method: string; caller: Caller; args: unknown[] }[] = [];
  const record = (method: string, result: (...args: unknown[]) => unknown) => vi.fn(async (caller: Caller, ...args: unknown[]) => {
    seen.push({ method, caller, args });
    return result(...args);
  });
  const github = {
    status: record('status', () => ({ configured: true, linked: { githubLogin: 'pat', githubUserId: 1 }, tenants: [{ installationId: 7, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' }] })),
    startIssue: record('startIssue', () => ({ repository: 'acme/app', issue: 12, label: 'ready', requestedBy: 'pat', appliedBy: 'updraft[bot]' })),
    repositories: record('repositories', () => ({ repositories: [{ id: 9, fullName: 'acme/app' }] })),
  } as unknown as GitHubFlows;
  const status = {
    jobs: record('jobs', () => ({ jobs: [
      { jobId: 'job_running01', status: 'launched', repository: 'acme/app', issue: 12, telemetry: { spans: 9 } },
      { jobId: 'job_finished1', status: 'finished', repository: 'acme/app', issue: 11 },
    ] })),
    queue: record('queue', () => ({ queue: [{ jobId: 'job_queued001', status: 'queued', repository: 'acme/app', issue: 13 }] })),
    retry: record('retry', () => { throw new FlowError('not_retryable', 409, 'This job finished its work; there is nothing to retry'); }),
    resumeWorkflow: record('resumeWorkflow', (_, workflowId) => ({ workflowId, resumed: false, priorState: 'unpaused' })),
    stop: record('stop', () => { throw new Error('the database is on fire'); }),
    overview: record('overview', () => ({ ok: true })),
  } as unknown as StatusService;
  const logs: Record<string, unknown>[] = [];
  const mcpKeys = createMcpKeyService({ keys, now: () => NOW });
  const app = createApp({
    resolveCaller: () => ({ ...person, groups: ['updraft-admins'] }),
    github, status, mcpKeys,
    mcp: { keys, allowedOrigins: origins, ...(directory ? { directory } : {}), now: () => NOW, log: (e) => logs.push(e) },
  });
  return { app, keys, seen, logs };
}

const rpc = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify(body),
});
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

async function connect(app: ReturnType<typeof setup>['app'], key: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('http://updraft.test/api/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    fetch: async (input, init) => app.fetch(new Request(input as string | URL, init)),
  });
  await client.connect(transport);
  return client;
}
const textOf = (r: unknown) => ((r as CallToolResult).content[0] as { text: string }).text;

describe('the MCP endpoint', () => {
  it('refuses a missing or wrong key with 401 and a Bearer challenge', async () => {
    const { app } = setup();
    const res = await app.request('/api/mcp', rpc(LIST));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(res.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect((await app.request('/api/mcp', rpc(LIST, { authorization: `Bearer ${mintMcpKey().plaintext}` }))).status).toBe(401);
  });

  it("refuses a key whose person was disabled (403), and fails closed when the pool can't say (503) or isn't configured", async () => {
    for (const [directory, code] of [[{ mayUse: async () => false }, 403], [{ mayUse: async () => { throw new Error('throttled'); } }, 503], [null, 503]] as const) {
      const { app, keys } = setup({ directory: directory as UserDirectory | null });
      const key = await keyFor(keys, ['all:write']);
      expect((await app.request('/api/mcp', rpc(LIST, { authorization: `Bearer ${key}` }))).status).toBe(code);
    }
  });

  it('refuses browser origins not on the list, and anything but POST; echoes a sensible correlation id only', async () => {
    const { app, keys } = setup({ origins: ['https://claude.ai'] });
    const auth = { authorization: `Bearer ${await keyFor(keys, ['jobs:read'])}` };
    expect((await app.request('/api/mcp', rpc(LIST, { ...auth, origin: 'https://evil.example' }))).status).toBe(403);
    expect((await app.request('/api/mcp', rpc(LIST, { ...auth, origin: 'https://claude.ai' }))).status).toBe(200);
    const get = await app.request('/api/mcp', { method: 'GET', headers: auth });
    expect(get.status).toBe(405);
    expect((await app.request('/api/mcp', rpc(LIST, { ...auth, 'x-correlation-id': 'abc.123' }))).headers.get('x-correlation-id')).toBe('abc.123');
    expect((await app.request('/api/mcp', rpc(LIST, { ...auth, 'x-correlation-id': 'bad id\n' }))).headers.get('x-correlation-id')).not.toBe('bad id\n');
  });

  it('answers tools/list without initialize, offering only what the key reaches', async () => {
    const { app, keys } = setup();
    const names = async (scopes: string[]) => {
      const res = await app.request('/api/mcp', rpc(LIST, { authorization: `Bearer ${await keyFor(keys, scopes)}` }));
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    };
    const reader = await names(['jobs:read']);
    expect(reader).toEqual(expect.arrayContaining(['whoami', 'list_installations', 'whats_running', 'get_job', 'list_workflows']));
    expect(reader).not.toEqual(expect.arrayContaining(['start_issue']));
    expect(reader.filter((n) => ['start_issue', 'retry_job', 'stop_job', 'resume_job', 'resume_workflow', 'cancel_queued_job', 'get_config', 'get_insights'].includes(n))).toEqual([]);
    expect(await names(['config:read'])).toEqual(['whoami', 'list_installations', 'get_config', 'list_config_versions', 'get_config_version', 'get_readiness',
      'get_teams', 'preview_config', 'get_agent_keys', 'get_agent_models', 'get_telemetry', 'get_package_registries', 'get_subscription']);
    const writer = await names(['all:write']);
    expect(writer).toEqual(expect.arrayContaining(['start_issue', 'retry_job', 'stop_job', 'cancel_queued_job', 'get_config', 'get_insights']));
  });

  it('runs tools as the key\'s person, never with their admin groups, and starts an issue as an assistant', async () => {
    const { app, keys, seen } = setup();
    const client = await connect(app, await keyFor(keys, ['all:write']));
    expect(JSON.parse(textOf(await client.callTool({ name: 'whoami', arguments: {} })))).toMatchObject({ label: 'laptop', scopes: ['jobs:write', 'config:write', 'insights:read'], user: { email: 'pat@example.com' } });

    const running = await client.callTool({ name: 'whats_running', arguments: {} });
    expect(running.structuredContent).toEqual({ installations: [{ installationId: 7,
      running: [{ jobId: 'job_running01', status: 'launched', repository: 'acme/app', issue: 12 }],
      waiting: [],
      queued: [{ jobId: 'job_queued001', status: 'queued', repository: 'acme/app', issue: 13 }],
      blockedWorkflows: [] }] });

    // installation_id left out: the person's only installation.
    const started = await client.callTool({ name: 'start_issue', arguments: { repository: 'acme/app', issue: 12, label: 'ready' } });
    expect(started.isError).toBeFalsy();
    const start = seen.find((s) => s.method === 'startIssue')!;
    expect(start.caller).toEqual({ sub: 'user-1', email: 'pat@example.com', via: 'assistant' });
    expect(start.args).toEqual([7, { repository: 'acme/app', issue: 12, label: 'ready' }]);
    expect(seen.every((s) => s.caller.groups === undefined && s.caller.via === 'assistant')).toBe(true);
    await client.close();
  });

  it('resumes by instance or repository and issue, rejecting ambiguous targets', async () => {
    const { app, keys, seen } = setup();
    const client = await connect(app, await keyFor(keys, ['jobs:write']));
    const resume = (args: Record<string, unknown>) => client.callTool({ name: 'resume_workflow', arguments: args });
    for (const args of [{ workflow_id: '9-i12' }, { installation_id: 7, repository: 'Acme/App', issue: 12 }]) {
      expect((await resume(args)).structuredContent).toEqual({ workflowId: '9-i12', priorState: 'unpaused', resumed: false });
    }
    const pause = { jobId: 'job_oldtrial', at: 1000, subject: 12 };
    expect((await resume({ workflow_id: '9-i12', pause })).isError).toBeFalsy();
    for (const args of [{ workflow_id: '9-i13', pause }, { workflow_id: '9-i12', pause: { at: 1000 } }, {}, { repository: 'acme/app' }, { repository: 'acme/other', issue: 12 }, { workflow_id: '9-i12', issue: 13 }]) {
      expect((await resume(args)).isError).toBe(true);
    }
    expect(seen.filter(s => s.method === 'resumeWorkflow').map(s => s.args)).toEqual([
      [7, '9-i12', undefined, true], [7, '9-i12', undefined, true], [7, '9-i12', pause, true],
    ]);
    await client.close();
  });

  it("gives the model a route's refusal, and only 'Internal error' for anything unexpected", async () => {
    const { app, keys, logs } = setup();
    const client = await connect(app, await keyFor(keys, ['jobs:write']));
    const refused = await client.callTool({ name: 'retry_job', arguments: { job_id: 'job_finished1' } });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toBe('This job finished its work; there is nothing to retry');
    const failed = await client.callTool({ name: 'stop_job', arguments: { installation_id: 7, job_id: 'job_running01' } });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).not.toContain('fire');
    expect(logs.some((l) => l.mcp === 'in-process call failed')).toBe(true);
    // A tool this key does not reach is unknown.
    const config = await client.callTool({ name: 'get_config', arguments: {} });
    expect(config.isError).toBe(true);
    await client.close();
  });

  it('lets an in-process call reach only installation routes and the GitHub status, never keys or admin', async () => {
    const { app } = setup();
    const env = { [MCP_CALLER]: { sub: 'user-1', via: 'assistant' } };
    for (const path of ['/api/v1/mcp-keys', '/api/v1/me', '/api/v1/admin/tenants', '/api/v1/github/link']) {
      expect((await app.fetch(new Request(`http://x${path}`), env)).status).toBe(403);
    }
    expect((await app.fetch(new Request('http://x/api/v1/github'), env)).status).toBe(200);
    // From outside, the key routes take the Cognito session as ever.
    expect((await app.request('/api/v1/mcp-keys')).status).toBe(200);
  });
});

describe('the issue note', () => {
  it('says when an assistant asked', () => {
    expect(consoleStartNote('pat', 'ready', 'assistant')).toContain('through an AI assistant connected to their Updraft account');
    expect(consoleStartNote('pat', 'ready')).toContain('from the Updraft console');
  });
});
