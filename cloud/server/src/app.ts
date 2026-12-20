import type { NativeTrigger } from './native/route.js';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AdminAccess } from './admin/access.js';
import type { AdminService } from './admin/admin.js';
import { ReplayRateLimitedError, type JobFinishedReplay } from './admin/job-finished-replay.js';
import type { Caller } from './caller.js';
import { safeMessage } from './tenants/redact.js';
import { FlowError, type GitHubFlows } from './flows/github.js';
import type { TenantLimits } from './store/store.js';
import type { RoutineService } from './routines/service.js';
import type { BenchmarkKeyService } from './benchmarks/key-service.js';
import type { AgentKeyService } from './tenants/agent-key-service.js';
import type { StatusService } from './tenants/status-service.js';
import type { StatsService } from './tenants/stats-service.js';
import type { TelemetryService } from './tenants/telemetry-service.js';
import type { ConfigService, PublishOutcome } from './tenants/config-service.js';
import type { NativeSettingsService } from './native/settings.js';
import type { ReadinessService } from './tenants/readiness-service.js';
import type { RegistryPolicyService } from './native/registries.js';
import { inProcessAllowed, inProcessCaller } from './mcp/backend.js';
import { handleMcp, type McpEndpointDeps } from './mcp/endpoint.js';
import type { McpKeyService } from './mcp/key-service.js';

/**
 * The API, mounted at /api because CloudFront forwards `/api/*` paths to API Gateway unchanged.
 *
 *   GET    /api/health                               unauthenticated (no authorizer on the route)
 *   GET    /api/v1/me                                the signed-in caller
 *   GET    /api/v1/github                            App configured? linked identity, tenants
 *   POST   /api/v1/github/link                       start linking: { url } on github.com
 *   DELETE /api/v1/github/link                       unlink the GitHub identity
 *   POST   /api/v1/github/install                    start installing the App: { url }
 *   POST   /api/v1/github/callback                   finish either: { code, state, installationId?, setupAction? }
 *   POST   /api/v1/github/connect/:id                connect an installation the last link offered
 *   GET    /api/v1/installations/:id/repositories    a tenant's repositories (members only)
 *   POST   /api/v1/installations/:id/issues/start    { repository, issue, label }: the App applies the label for the caller
 *
 * A tenant's configuration (tenants/config-service.ts), members only:
 *   GET    /api/v1/installations/:id/config          what the editor loads: settings, repositories, keys set
 *   POST   /api/v1/installations/:id/config/preview  { config }: the generated YAML, or every problem
 *   POST   /api/v1/installations/:id/config/publish  { config, baseVersion, confirmAutoMerge? }
 *   GET    /api/v1/installations/:id/config/versions             the history, newest first
 *   GET    /api/v1/installations/:id/config/versions/:v          one version's files
 *   POST   /api/v1/installations/:id/config/versions/:v/reactivate  { confirmAutoMerge? }: publish a copy
 *
 * A tenant's agent keys (tenants/agent-key-service.ts), members only. Values are write-only: no route returns one.
 *   GET    /api/v1/installations/:id/agent-keys          per key: configured, last rotated, last used OK/failed; recent refusals
 *   PUT    /api/v1/installations/:id/agent-keys/:name    { value }: checked with the provider, then saved as a new value that replaces the old (409 when the key changed meanwhile)
 *   DELETE /api/v1/installations/:id/agent-keys/:name    removes it (?updatedAt=<last rotated seen>: kept, 409, if rotated since)
 *
 * A tenant's benchmark API keys (benchmarks/key-service.ts, #241), members only. Only a hash is stored:
 *   GET    /api/v1/installations/:id/benchmark-keys          name, scopes, prefix, created, last used; never a key
 *   POST   /api/v1/installations/:id/benchmark-keys          { name, scopes }: the new key's `plaintext`, this once
 *   DELETE /api/v1/installations/:id/benchmark-keys/:keyId   revokes it at once
 *
 * A tenant's status and diagnostics (tenants/status-service.ts), members only:
 *   GET    /api/v1/installations/:id/overview                   installation status, repositories, config, keys, activity
 *   GET    /api/v1/installations/:id/deliveries?limit=          recent webhook deliveries, one disposition each
 *   GET    /api/v1/installations/:id/jobs?limit=                recent jobs and how each ended
 *   GET    /api/v1/installations/:id/jobs/:jobId                one job, with its deliveries
 *   POST   /api/v1/installations/:id/jobs/:jobId/retry          run a job that did not finish its work again: 202 { jobId } of the new job
 *   GET    /api/v1/installations/:id/jobs/:jobId/logs/:name     the end of updraft.log or run.log
 *
 * A tenant's repository readiness (tenants/readiness-service.ts), members only, read only:
 *   GET    /api/v1/installations/:id/readiness?refresh=1        per repository: verified, failing (with the fix) or
 *                                                               unverified prerequisites, as of a time; cached a minute
 *
 * A tenant's agent telemetry (tenants/telemetry-service.ts), members only. The key is write-only:
 *   GET    /api/v1/installations/:id/telemetry           settings, whether a key is set, where it sends, the last export
 *   PUT    /api/v1/installations/:id/telemetry           { enabled?, serviceName?, captureContent?, links? }
 *   PUT    /api/v1/installations/:id/telemetry/key       { value, region } (Honeycomb: checked with /1/auth), or
 *                                                        { provider: 'otlp', value, endpoint, header } or { provider: 'cloudwatch', value, awsRegion } (an empty export), then saved
 *   DELETE /api/v1/installations/:id/telemetry/key       telemetry is off until a new key is set
 *
 * A tenant's package registries for Claude subscription jobs (native/registries.ts, #157). Members read, owners write:
 *   GET    /api/v1/installations/:id/package-registries  { hosts, defaults, max, canEdit, version, problem? }
 *   PUT    /api/v1/installations/:id/package-registries  { hosts, version }: every host checked, saved over `version`
 *
 * A tenant's insights (tenants/stats-service.ts), members only:
 *   GET    /api/v1/installations/:id/insights?window=&repo=     `updraft stats` over the shared state: issues worked,
 *                                                               review findings, rounds, by repository and by model
 *
 * The caller's own AI assistant keys (mcp/key-service.ts), a Cognito session only: no key reaches these.
 *   GET    /api/v1/mcp-keys                          label, scopes, prefix, created, expires, last used; never a key
 *   POST   /api/v1/mcp-keys                          { label, scopes, days? }: the new key's `plaintext`, this once
 *   DELETE /api/v1/mcp-keys/:keyId                   revokes it at once
 *
 * The MCP endpoint (mcp/endpoint.ts, docs/mcp-server.md), no authorizer: it checks its own bearer key or token.
 *   POST   /api/mcp                                  Streamable HTTP (stateless, JSON); tools call the routes above in-process
 *
 * OAuth for it (mcp/oauth/service.ts), when the deployment has a public origin. No authorizer:
 *   GET    /.well-known/oauth-protected-resource[/api/mcp]   RFC 9728
 *   GET    /.well-known/oauth-authorization-server          RFC 8414
 *   POST   /api/oauth/register                       RFC 7591 (public clients); Client ID Metadata Documents need none
 *   GET    /api/oauth/authorize                      PKCE S256; sends the browser to the console's /connect
 *   POST   /api/oauth/token                          authorization_code, refresh_token (rotated)
 *   POST   /api/oauth/revoke                         RFC 7009
 * and the consent page's own routes, a Cognito session only:
 *   GET    /api/v1/oauth/requests/:requestId         what is asking, and where the code goes
 *   POST   /api/v1/oauth/requests/:requestId/approve { scopes, days? }: { redirect } with the code
 *   POST   /api/v1/oauth/requests/:requestId/deny    { redirect } with access_denied
 *
 * Admins only, the members of the stack's admin Cognito group (admin/access.ts; anyone else gets 403):
 *   GET    /api/v1/admin/tenants                     every tenant: quotas, usage, failures
 *   GET    /api/v1/admin/tenants/:id                 one tenant, with its recent and running jobs
 *   POST   /api/v1/admin/tenants/:id/disable         { reason? }: jobs stop at once
 *   POST   /api/v1/admin/tenants/:id/enable
 *   PUT    /api/v1/admin/tenants/:id/limits          { limits: { concurrentJobs?, jobsPerDay?, microvmMinutesPerMonth? } | null }
 *   PUT    /api/v1/admin/tenants/:id/job-finished-events          { enabled }: the tenant's Job Finished events on or off
 *   POST   /api/v1/admin/tenants/:id/job-finished-events/replay   { since, until }: send the events of jobs that finished
 *                                                                 in the window again (admin/job-finished-replay.ts)
 *   POST   /api/v1/admin/jobs/:jobId/release         give back a job's capacity (its microVM is not running)
 *
 * Everything under /api/v1 needs a caller. How one is found depends on where the app runs
 * (`lambda.ts`: the Cognito authorizer's claims; `local.ts`: a token verified in process), so the
 * entry points pass `resolveCaller` in. The GitHub webhook is a separate function (webhook.ts).
 */

export type ResolveCaller = (c: Context) => Caller | null | Promise<Caller | null>;

export interface AppOptions {
  resolveCaller: ResolveCaller;
  github?: GitHubFlows;
  admin?: { access: AdminAccess; service: AdminService; replay?: JobFinishedReplay };
  config?: ConfigService;
  agentKeys?: AgentKeyService;
  routines?: RoutineService;
  benchmarkKeys?: BenchmarkKeyService;
  nativeClaude?: NativeSettingsService;
  /** Codex on a ChatGPT plan (#125): the same API under codex-subscription. */
  nativeCodex?: NativeSettingsService;
  status?: StatusService;
  /** Workflows: an issue's jobs as one timeline (#139). */
  workflows?: import('./tenants/workflow-service.js').WorkflowService;
  stats?: StatsService;
  telemetry?: TelemetryService;
  readiness?: ReadinessService;
  registries?: RegistryPolicyService;
  /** The MCP endpoint, and the keys it takes. Absent: /api/mcp answers 404. */
  mcp?: Omit<McpEndpointDeps, 'fetch'>;
  mcpKeys?: McpKeyService;
  /** Logs unexpected errors. The response never carries their details. */
  logError?: (err: unknown) => void;
}

type Env = { Variables: { caller: Caller } };

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const LIMIT_NAMES = ['concurrentJobs', 'jobsPerDay', 'microvmMinutesPerMonth'] as const;
const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Who did it, for the admin's actions: their email, else their sub. */
const adminName = (caller: Caller) => `admin:${caller.email ?? caller.sub}`;

export function createApp({ resolveCaller, github, admin, config, agentKeys, routines, benchmarkKeys, nativeClaude, nativeCodex, status, workflows, stats, telemetry, readiness, registries, mcp, mcpKeys, logError = (err) => console.error(safeMessage(err)) }: AppOptions) {
  const app = new Hono<Env>().basePath('/api');

  app.get('/health', (c) => c.json({ ok: true }));

  if (mcp) app.all('/mcp', (c) => handleMcp(c.req.raw, { ...mcp, fetch: (req, env) => app.fetch(req, env) }));

  // OAuth for the MCP endpoint (mcp/oauth/service.ts, docs/mcp-server.md#connecting-with-oauth).
  // These take no Cognito session: a client registers, a browser is sent to the consent page, and
  // a client exchanges its code. They hold no cookie, so any origin may call them (a browser-based client).
  const oauth = mcp?.oauth;
  if (oauth) {
    const open = cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], allowHeaders: ['content-type', 'authorization', 'mcp-protocol-version'] });
    const answer = (c: Context, out: { status: number; body: Record<string, unknown> }) => {
      c.header('Cache-Control', 'no-store');
      return c.json(out.body, out.status as ContentfulStatusCode);
    };
    const form = async (c: Context) => {
      const body = await c.req.parseBody().catch(() => ({}));
      return new URLSearchParams(Object.entries(body).filter((e): e is [string, string] => typeof e[1] === 'string'));
    };
    app.use('/oauth/*', open);
    app.post('/oauth/register', async (c) => {
      if (Number(c.req.header('content-length') ?? 0) > 16 * 1024) return c.json({ error: 'invalid_client_metadata', error_description: 'Too large' }, 400);
      return answer(c, await oauth.register(await c.req.json().catch(() => null)));
    });
    app.get('/oauth/authorize', async (c) => c.redirect(await oauth.authorize(new URL(c.req.url).searchParams), 302));
    app.post('/oauth/token', async (c) => answer(c, await oauth.token(await form(c), c.req.header('authorization'))));
    app.post('/oauth/revoke', async (c) => answer(c, await oauth.revoke(await form(c), c.req.header('authorization'))));
  }

  app.use('/v1/*', async (c, next) => {
    // An assistant's tool call, in-process (mcp/backend.ts): its caller rides in an env no request
    // can build, and it reaches only an installation's routes and the GitHub status.
    const assistant = inProcessCaller(c.env);
    if (assistant) {
      if (!inProcessAllowed(c.req.path)) return c.json({ error: 'forbidden', message: 'Not available to an AI assistant' }, 403);
      c.set('caller', assistant);
      return next();
    }
    const caller = await resolveCaller(c);
    if (!caller) return c.json({ error: 'unauthorized' }, 401);
    c.set('caller', caller);
    await next();
  });

  app.get('/v1/me', async (c) => {
    const caller = c.get('caller');
    return c.json({ ...caller, admin: admin ? await admin.access.isAdmin(caller) : false });
  });

  if (admin) {
    const { access, service, replay } = admin;
    const tenantId = (raw: string) => {
      const id = Number(raw);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    };
    app.use('/v1/admin/*', async (c, next) => {
      if (!(await access.isAdmin(c.get('caller')))) return c.json({ error: 'forbidden' }, 403);
      await next();
    });
    app.get('/v1/admin/tenants', async (c) => c.json(await service.listTenants()));
    app.get('/v1/admin/tenants/:id', async (c) => {
      const id = tenantId(c.req.param('id'));
      return id ? c.json(await service.tenant(id)) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/admin/tenants/:id/disable', async (c) => {
      const id = tenantId(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
      return c.json(await service.disable(id, adminName(c.get('caller')), str(body.reason)));
    });
    app.post('/v1/admin/tenants/:id/enable', async (c) => {
      const id = tenantId(c.req.param('id'));
      return id ? c.json(await service.enable(id, adminName(c.get('caller')))) : c.json({ error: 'not_found' }, 404);
    });
    app.put('/v1/admin/tenants/:id/limits', async (c) => {
      const id = tenantId(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      let body: { limits?: unknown };
      try {
        body = (await c.req.json()) as { limits?: unknown };
      } catch {
        return c.json({ error: 'bad_request' }, 400);
      }
      if (body.limits !== null && (typeof body.limits !== 'object' || body.limits === undefined)) return c.json({ error: 'bad_request' }, 400);
      const given = body.limits as Record<string, unknown> | null;
      if (given && Object.keys(given).some((k) => !(LIMIT_NAMES as readonly string[]).includes(k))) {
        return c.json({ error: 'invalid_limits', message: `Limits are ${LIMIT_NAMES.join(', ')}` }, 400);
      }
      const limits = given
        ? (Object.fromEntries(Object.entries(given).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [k, Number(v)])) as TenantLimits)
        : null;
      return c.json(await service.setLimits(id, adminName(c.get('caller')), limits));
    });
    app.put('/v1/admin/tenants/:id/job-finished-events', async (c) => {
      const id = tenantId(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      const body = await c.req.json().catch(() => null) as { enabled?: unknown } | null;
      if (typeof body?.enabled !== 'boolean') return c.json({ error: 'bad_request' }, 400);
      return c.json(await service.setJobFinishedEvents(id, adminName(c.get('caller')), body.enabled));
    });
    if (replay) {
      app.post('/v1/admin/tenants/:id/job-finished-events/replay', async (c) => {
        const id = tenantId(c.req.param('id'));
        if (!id) return c.json({ error: 'not_found' }, 404);
        const body = await c.req.json().catch(() => null) as { since?: unknown; until?: unknown } | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'bad_request' }, 400);
        let result;
        try {
          result = await replay.replay(id, adminName(c.get('caller')), body);
        } catch (err) {
          if (!(err instanceof ReplayRateLimitedError)) throw err;
          c.header('Retry-After', String(err.retryAfterSeconds));
          return c.json({ error: err.code, message: err.message }, 429);
        }
        const { replayed, failed, since, until } = result;
        if (failed > 0) {
          return c.json({ error: 'replay_incomplete', message: `PutEvents still rejected ${failed} event(s) after a retry. Consumers deduplicate, so replay again once the 15-minute lock expires.`,
            sent: replayed, failed, since, until }, 502);
        }
        return c.json({ replayed, since, until });
      });
    }
    app.post('/v1/admin/jobs/:jobId/release', async (c) => {
      const jobId = c.req.param('jobId');
      if (!JOB_ID.test(jobId)) return c.json({ error: 'not_found' }, 404);
      return c.json(await service.releaseJob(jobId, adminName(c.get('caller'))));
    });
  }

  if (github) {
    app.get('/v1/github', async (c) => c.json(await github.status(c.get('caller'))));
    app.post('/v1/github/link', async (c) => c.json(await github.startLink(c.get('caller'))));
    app.delete('/v1/github/link', async (c) => {
      await github.unlink(c.get('caller'));
      return c.json({ ok: true });
    });
    app.post('/v1/github/install', async (c) => c.json(await github.startInstall(c.get('caller'))));
    app.post('/v1/github/callback', async (c) => {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ error: 'bad_request' }, 400);
      }
      const input = {
        ...(str(body.code) ? { code: str(body.code) } : {}),
        ...(str(body.state) ? { state: str(body.state) } : {}),
        ...(str(body.installationId) ? { installationId: str(body.installationId) } : {}),
        ...(str(body.setupAction) ? { setupAction: str(body.setupAction) } : {}),
      };
      return c.json(await github.completeCallback(c.get('caller'), input));
    });
    app.post('/v1/github/connect/:id', async (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404);
      return c.json(await github.connect(c.get('caller'), id));
    });
    // Start work on an issue: the App applies a trigger label for the caller (flows/github.ts, startIssue).
    app.post('/v1/installations/:id/issues/start', async (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404);
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ error: 'bad_request' }, 400);
      }
      const repository = str(body.repository), label = str(body.label), issue = Number(body.issue);
      if (!repository || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) || !label || label.length > 50 ||
          !Number.isSafeInteger(issue) || issue <= 0) return c.json({ error: 'bad_request' }, 400);
      return c.json(await github.startIssue(c.get('caller'), id, { repository, issue, label }));
    });
    app.get('/v1/installations/:id/repositories', async (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'not_found' }, 404);
      return c.json(await github.repositories(c.get('caller'), id));
    });
  }

  if (config) {
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    const body = async (c: Context): Promise<Record<string, unknown> | null> => {
      try {
        const b = (await c.req.json()) as unknown;
        return typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };
    // An invalid config is a 400 that carries every problem, with the field it is about.
    const outcome = (c: Context, out: PublishOutcome) => (out.ok ? c.json(out) : c.json({ error: 'invalid_config', errors: out.errors, warnings: out.warnings }, 400));
    const MAX_BODY = 4 * 1024 * 1024;
    const tooLarge = (c: Context) => Number(c.req.header('content-length') ?? 0) > MAX_BODY;

    app.get('/v1/installations/:id/config', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await config.load(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/config/preview', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      if (tooLarge(c)) return c.json({ error: 'too_large' }, 413);
      const b = await body(c);
      if (!b) return c.json({ error: 'bad_request' }, 400);
      return c.json(await config.preview(c.get('caller'), id, b.config));
    });
    app.post('/v1/installations/:id/config/publish', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      if (tooLarge(c)) return c.json({ error: 'too_large' }, 413);
      const b = await body(c);
      if (!b) return c.json({ error: 'bad_request' }, 400);
      const base = b.baseVersion;
      if (base !== undefined && base !== null && positive(String(base)) === null) return c.json({ error: 'bad_request' }, 400);
      return outcome(
        c,
        await config.publish(c.get('caller'), id, {
          config: b.config,
          ...(base !== undefined ? { baseVersion: base === null ? null : Number(base) } : {}),
          confirmAutoMerge: b.confirmAutoMerge === true,
        }),
      );
    });
    app.get('/v1/installations/:id/config/versions', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await config.versions(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.get('/v1/installations/:id/config/versions/:v', async (c) => {
      const id = positive(c.req.param('id'));
      const v = positive(c.req.param('v'));
      return id && v ? c.json(await config.version(c.get('caller'), id, v)) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/config/versions/:v/reactivate', async (c) => {
      const id = positive(c.req.param('id'));
      const v = positive(c.req.param('v'));
      if (!id || !v) return c.json({ error: 'not_found' }, 404);
      const b = (await body(c)) ?? {};
      return outcome(c, await config.reactivate(c.get('caller'), id, v, { confirmAutoMerge: b.confirmAutoMerge === true }));
    });
  }

  if (agentKeys) {
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    app.get('/v1/installations/:id/agent-keys', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await agentKeys.list(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.put('/v1/installations/:id/agent-keys/:name', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      if (Number(c.req.header('content-length') ?? 0) > 4096) return c.json({ error: 'too_large' }, 413);
      let value: unknown;
      try {
        value = ((await c.req.json()) as { value?: unknown }).value;
      } catch {
        return c.json({ error: 'bad_request' }, 400);
      }
      return c.json(await agentKeys.set(c.get('caller'), id, c.req.param('name'), value));
    });
    app.delete('/v1/installations/:id/agent-keys/:name', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      const updatedAt = c.req.query('updatedAt');
      return c.json(await agentKeys.remove(c.get('caller'), id, c.req.param('name'), updatedAt || undefined));
    });
  }

  if (routines) {
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    app.get('/v1/installations/:id/routines', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await routines.list(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.put('/v1/installations/:id/routines', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      if (Number(c.req.header('content-length') ?? 0) > 4096) return c.json({ error: 'too_large' }, 413);
      const input = await c.req.json().catch(() => null);
      return c.json(await routines.set(c.get('caller'), id, input));
    });
    app.delete('/v1/installations/:id/routines/:ruleId', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await routines.remove(c.get('caller'), id, c.req.param('ruleId'))) : c.json({ error: 'not_found' }, 404);
    });
  }

  if (benchmarkKeys) {
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    app.get('/v1/installations/:id/benchmark-keys', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await benchmarkKeys.list(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/benchmark-keys', async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      if (Number(c.req.header('content-length') ?? 0) > 4096) return c.json({ error: 'too_large' }, 413);
      const input = await c.req.json().catch(() => null);
      const created = await benchmarkKeys.create(c.get('caller'), id, input);
      // The plaintext is in this answer only: nothing on the way may keep it.
      c.header('Cache-Control', 'no-store');
      return c.json(created, 201);
    });
    app.delete('/v1/installations/:id/benchmark-keys/:keyId', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await benchmarkKeys.revoke(c.get('caller'), id, c.req.param('keyId'))) : c.json({ error: 'not_found' }, 404);
    });
  }

  // One API per subscription provider: Claude's paths exactly as before, Codex's (ChatGPT, #125) beside them.
  for (const [path, service] of [['claude-subscription', nativeClaude], ['codex-subscription', nativeCodex]] as const) {
    if (!service) continue;
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    app.get(`/v1/installations/:id/${path}`, async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await service.view(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.get(`/v1/installations/:id/${path}/requests/:requestId`, async (c) => {
      const id = positive(c.req.param('id'));
      const requestId = c.req.param('requestId');
      if (!id || !/^job_[A-Za-z0-9_-]{16}$/.test(requestId)) return c.json({ error: 'not_found' }, 404);
      return c.json(await service.waiting(c.get('caller'), id, requestId));
    });
    app.post(`/v1/installations/:id/${path}/connect`, async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await service.start(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.post(`/v1/installations/:id/${path}/requests/:requestId/start`, async (c) => {
      const id = positive(c.req.param('id'));
      const requestId = c.req.param('requestId');
      if (!id || !/^job_[A-Za-z0-9_-]{16}$/.test(requestId)) return c.json({ error: 'not_found' }, 404);
      return c.json(await service.start(c.get('caller'), id, requestId));
    });
    app.post(`/v1/installations/:id/${path}/restart`, async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await service.restart(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.post(`/v1/installations/:id/${path}/login`, async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      c.header('Cache-Control', 'no-store');
      return c.json(await service.login(c.get('caller'), id));
    });
    app.put(`/v1/installations/:id/${path}`, async (c) => {
      const id = positive(c.req.param('id'));
      if (!id) return c.json({ error: 'not_found' }, 404);
      const input = (await c.req.json().catch(() => null)) as { enabled?: unknown; triggers?: unknown; all?: unknown; excluded?: unknown } | null;
      // `triggers`: only these. `all: true` (with any `excluded` kept on the API key): every Claude workflow.
      if (!input || typeof input.enabled !== 'boolean' || Object.keys(input).some((key) => !['enabled', 'triggers', 'all', 'excluded'].includes(key))) return c.json({ error: 'bad_request' }, 400);
      if (input.all !== undefined && input.all !== true) return c.json({ error: 'bad_request' }, 400);
      if (input.excluded !== undefined && input.all !== true) return c.json({ error: 'bad_request' }, 400);
      if (input.all === true && input.triggers !== undefined) return c.json({ error: 'bad_request' }, 400);
      const validList = (list: unknown) => list === undefined || (Array.isArray(list) && list.length <= 200 && !list.some((t) =>
        !t || typeof t !== 'object' || Object.keys(t).sort().join(',') !== 'label,repository,repositoryId' ||
        !Number.isSafeInteger(t.repositoryId) || t.repositoryId <= 0 ||
        typeof t.repository !== 'string' || t.repository.length > 256 || !/^[\w.-]+\/[\w.-]+$/.test(t.repository) ||
        typeof t.label !== 'string' || !t.label.trim() || t.label.length > 100));
      if (!validList(input.triggers) || !validList(input.excluded)) return c.json({ error: 'bad_request' }, 400);
      return c.json(await service.update(c.get('caller'), id, input.enabled, input.triggers as NativeTrigger[] | undefined,
        input.all === true ? { excluded: (input.excluded ?? []) as NativeTrigger[] } : undefined));
    });
  }

  if (status) {
    const positive = (raw: string) => {
      const n = Number(raw);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    // Diagnostics change by the second: never cached on the way.
    app.use('/v1/installations/:id/*', async (c, next) => {
      await next();
      if (/\/(overview|deliveries|jobs|workflows|queue)/.test(c.req.path)) c.header('Cache-Control', 'no-store');
    });
    app.get('/v1/installations/:id/overview', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.overview(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.get('/v1/installations/:id/deliveries', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.deliveries(c.get('caller'), id, c.req.query('limit'))) : c.json({ error: 'not_found' }, 404);
    });
    app.get('/v1/installations/:id/jobs', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.jobs(c.get('caller'), id, c.req.query('limit'))) : c.json({ error: 'not_found' }, 404);
    });
    app.get('/v1/installations/:id/jobs/:jobId', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.job(c.get('caller'), id, c.req.param('jobId'))) : c.json({ error: 'not_found' }, 404);
    });
    if (workflows) {
      app.get('/v1/installations/:id/workflows', async (c) => {
        const id = positive(c.req.param('id'));
        return id ? c.json(await workflows.list(c.get('caller'), id, c.req.query('limit'), { status: c.req.query('status'), repository: c.req.query('repository') })) : c.json({ error: 'not_found' }, 404);
      });
      app.get('/v1/installations/:id/workflows/:workflowId', async (c) => {
        const id = positive(c.req.param('id'));
        return id ? c.json(await workflows.get(c.get('caller'), id, c.req.param('workflowId'))) : c.json({ error: 'not_found' }, 404);
      });
      app.get('/v1/installations/:id/jobs/:jobId/workflow', async (c) => {
        const id = positive(c.req.param('id'));
        return id ? c.json(await workflows.ofJob(c.get('caller'), id, c.req.param('jobId'))) : c.json({ error: 'not_found' }, 404);
      });
    }
    app.get('/v1/installations/:id/queue', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.queue(c.get('caller'), id, c.req.query('limit'))) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/jobs/:jobId/cancel', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.cancelQueued(c.get('caller'), id, c.req.param('jobId'))) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/jobs/:jobId/retry', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.retry(c.get('caller'), id, c.req.param('jobId')), 202) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/jobs/:jobId/stop', async (c) => {
      const id = positive(c.req.param('id'));
      const input: unknown = await c.req.json().catch(() => null);
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => k !== 'reason')) return c.json({ error: 'bad_request' }, 400);
      const reason = (input as { reason?: unknown }).reason;
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) return c.json({ error: 'bad_request' }, 400);
      return id ? c.json(await status.stop(c.get('caller'), id, c.req.param('jobId'), typeof reason === 'string' && reason.trim() ? reason.trim() : 'Stopped from the console'), 202) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/jobs/:jobId/resume', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.resume(c.get('caller'), id, c.req.param('jobId'))) : c.json({ error: 'not_found' }, 404);
    });
    app.post('/v1/installations/:id/workflows/:workflowId/resume', async (c) => {
      const id = positive(c.req.param('id'));
      const input: unknown = await c.req.json().catch(() => ({}));
      // Optional: the pause the owner saw (its job and time), so a newer stop is never lifted.
      // `subject`: the issue or pull request number the pause was shown on (with the pause it names).
      const ok = input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every((k) => k === 'jobId' || k === 'at' || k === 'subject');
      const { jobId, at, subject } = (ok ? input : {}) as { jobId?: unknown; at?: unknown; subject?: unknown };
      if (!ok || (jobId === undefined) !== (at === undefined) || (jobId !== undefined && (typeof jobId !== 'string' || !Number.isSafeInteger(at)))
        || (subject !== undefined && (jobId === undefined || !Number.isSafeInteger(subject) || (subject as number) <= 0))) return c.json({ error: 'bad_request' }, 400);
      return id ? c.json(await status.resumeWorkflow(c.get('caller'), id, c.req.param('workflowId'), jobId !== undefined ? { jobId: jobId as string, at: at as number, ...(subject !== undefined ? { subject: subject as number } : {}) } : undefined)) : c.json({ error: 'not_found' }, 404);
    });
    app.get('/v1/installations/:id/jobs/:jobId/logs/:name', async (c) => {
      const id = positive(c.req.param('id'));
      return id ? c.json(await status.log(c.get('caller'), id, c.req.param('jobId'), c.req.param('name'))) : c.json({ error: 'not_found' }, 404);
    });
  }

  if (telemetry) {
    const idOf = (c: Context) => {
      const n = Number(c.req.param('id'));
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    const body = async (c: Context) => ((await c.req.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    app.get('/v1/installations/:id/telemetry', async (c) => {
      const id = idOf(c);
      return id ? c.json(await telemetry.view(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
    app.put('/v1/installations/:id/telemetry', async (c) => {
      const id = idOf(c);
      return id ? c.json(await telemetry.update(c.get('caller'), id, await body(c))) : c.json({ error: 'not_found' }, 404);
    });
    app.put('/v1/installations/:id/telemetry/key', async (c) => {
      const id = idOf(c);
      return id ? c.json(await telemetry.setKey(c.get('caller'), id, await body(c))) : c.json({ error: 'not_found' }, 404);
    });
    app.delete('/v1/installations/:id/telemetry/key', async (c) => {
      const id = idOf(c);
      return id ? c.json(await telemetry.removeKey(c.get('caller'), id)) : c.json({ error: 'not_found' }, 404);
    });
  }

  if (readiness) {
    app.get('/v1/installations/:id/readiness', async (c) => {
      const n = Number(c.req.param('id'));
      if (!Number.isSafeInteger(n) || n <= 0) return c.json({ error: 'not_found' }, 404);
      // The service keeps its own bounded cache; nothing on the way may keep a stale copy.
      c.header('Cache-Control', 'no-store');
      return c.json(await readiness.readiness(c.get('caller'), n, { refresh: c.req.query('refresh') === '1' }));
    });
  }

  if (registries) {
    const idOf = (c: Context) => {
      const n = Number(c.req.param('id'));
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    };
    app.get('/v1/installations/:id/package-registries', async (c) => {
      const id = idOf(c);
      if (!id) return c.json({ error: 'not_found' }, 404);
      c.header('Cache-Control', 'no-store');
      return c.json(await registries.view(c.get('caller'), id));
    });
    app.put('/v1/installations/:id/package-registries', async (c) => {
      const id = idOf(c);
      if (!id) return c.json({ error: 'not_found' }, 404);
      const input = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'hosts' && key !== 'version')) {
        return c.json({ error: 'bad_request' }, 400);
      }
      return c.json(await registries.update(c.get('caller'), id, input));
    });
  }

  if (stats) {
    app.get('/v1/installations/:id/insights', async (c) => {
      const n = Number(c.req.param('id'));
      if (!Number.isSafeInteger(n) || n <= 0) return c.json({ error: 'not_found' }, 404);
      c.header('Cache-Control', 'no-store');
      return c.json(await stats.insights(c.get('caller'), n, { window: c.req.query('window'), repo: c.req.query('repo') }));
    });
  }

  if (oauth) {
    // The console's consent page: the signed-in person approves or denies a connection.
    app.get('/v1/oauth/requests/:requestId', async (c) => c.json(await oauth.consent(c.get('caller'), c.req.param('requestId'))));
    app.post('/v1/oauth/requests/:requestId/approve', async (c) => c.json(await oauth.approve(c.get('caller'), c.req.param('requestId'), await c.req.json().catch(() => null))));
    app.post('/v1/oauth/requests/:requestId/deny', async (c) => c.json(await oauth.deny(c.get('caller'), c.req.param('requestId'))));
  }

  if (mcpKeys) {
    app.get('/v1/mcp-keys', async (c) => c.json(await mcpKeys.list(c.get('caller'))));
    app.post('/v1/mcp-keys', async (c) => c.json(await mcpKeys.create(c.get('caller'), await c.req.json().catch(() => null)), 201));
    app.delete('/v1/mcp-keys/:keyId', async (c) => c.json(await mcpKeys.revoke(c.get('caller'), c.req.param('keyId'))));
  }

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    if (err instanceof FlowError) return c.json({ error: err.code, message: err.message }, err.status as ContentfulStatusCode);
    logError(err);
    return c.json({ error: 'internal_error' }, 500);
  });

  // Discovery lives at the origin's root, outside /api (CloudFront sends /.well-known/* here too).
  const root = new Hono<Env>();
  if (oauth) {
    root.use('/.well-known/*', cors({ origin: '*', allowMethods: ['GET', 'OPTIONS'] }));
    root.get('/.well-known/oauth-protected-resource', (c) => c.json(oauth.protectedResourceMetadata()));
    root.get('/.well-known/oauth-protected-resource/api/mcp', (c) => c.json(oauth.protectedResourceMetadata()));
    root.get('/.well-known/oauth-authorization-server', (c) => c.json(oauth.authorizationServerMetadata()));
  }
  root.route('/', app);
  root.notFound((c) => c.json({ error: 'not_found' }, 404));
  return root;
}
