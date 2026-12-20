import type { Caller } from '../caller.js';

/**
 * How tools reach Updraft: the API's own routes, called in-process as the key's person. A tool
 * holds no business logic. `start_issue` is `POST /v1/installations/:id/issues/start`, with that
 * route's validation, membership check and records, because it is that route.
 *
 * The call never leaves the process: the Hono app's `fetch` is invoked directly with an env that
 * carries the caller under MCP_CALLER, a Symbol, which nothing built from a request can hold (API
 * Gateway's env is `{ event, lambdaContext }`, plain strings and objects). The `/v1/*` middleware
 * (app.ts) takes such a call as that caller, and lets it reach only the routes in IN_PROCESS_ROUTES.
 */

export const MCP_CALLER: unique symbol = Symbol('updraft.mcp.caller');

/** The caller an in-process call carries, or null for a request from outside. */
export function inProcessCaller(env: unknown): Caller | null {
  if (!env || typeof env !== 'object') return null;
  const caller = (env as { [MCP_CALLER]?: unknown })[MCP_CALLER];
  return caller && typeof caller === 'object' && typeof (caller as Caller).sub === 'string' ? (caller as Caller) : null;
}

/**
 * What an assistant may reach: a person's GitHub status (to list their installations) and their
 * installations' routes. Never the key routes, admin routes, or linking and installing on GitHub.
 */
export const IN_PROCESS_ROUTES: readonly RegExp[] = [/^\/api\/v1\/github$/, /^\/api\/v1\/installations\/[0-9]+\//];
export const inProcessAllowed = (path: string) => IN_PROCESS_ROUTES.some((r) => r.test(path));

/** An expected failure whose message is safe, and useful, to show the model. */
export class ToolError extends Error {}

export type AppFetch = (request: Request, env: object) => Response | Promise<Response>;

export interface Backend {
  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: { query?: Record<string, string | number | boolean | undefined>; json?: unknown }): Promise<unknown>;
}

/** Where every in-process call is addressed. Never resolved: there is no network. */
const BASE_URL = 'http://updraft.in-process';

/**
 * What the model is told when a route refuses: the route's own message. The API's refusals carry
 * `{ error, message }` written for a person (FlowError); a refusal with none, and every 5xx
 * without one, says only what was refused.
 */
export function errorMessage(status: number, body: unknown, method: string, path: string): string {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const message = typeof b.message === 'string' && b.message ? b.message : '';
  const code = typeof b.error === 'string' ? b.error : '';
  if (code === 'invalid_config' && Array.isArray(b.errors)) {
    const problems = (b.errors as { path?: string; message?: string }[]).slice(0, 5).map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join('; ');
    return `The configuration is not valid: ${problems}`;
  }
  if (message) return message;
  if (status >= 500) return `${method} ${path} failed (${status}). Try again later.`;
  return `${method} ${path} was refused (${status}${code ? `: ${code}` : ''}).`;
}

export function inProcessBackend(fetch: AppFetch, caller: Caller, correlationId: string, logError: (entry: Record<string, unknown>) => void = (e) => console.error(JSON.stringify(e))): Backend {
  return {
    async request(method, path, { query, json } = {}) {
      const url = new URL(`/api${path}`, BASE_URL);
      for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
      const headers: Record<string, string> = { 'x-correlation-id': correlationId };
      if (json !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(new Request(url, { method, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }), { [MCP_CALLER]: caller });
      const text = await res.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      if (res.ok) return body;
      if (res.status >= 500) logError({ mcp: 'in-process call failed', method, path, status: res.status, correlationId });
      throw new ToolError(errorMessage(res.status, body, method, path));
    },
  };
}
