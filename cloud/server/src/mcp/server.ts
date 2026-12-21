import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { ToolError, type Backend } from './backend.js';
import { allows, type Area, type Grant } from './grant.js';
import { registerConfigTools } from './config-tools.js';
import { registerTools } from './tools.js';

/**
 * The MCP server, built per request for one verified caller (docs/mcp-server.md).
 *
 * A tool belongs to an area (mcp/grant.ts). A grant with `<area>:write` gets every tool in it; one
 * with `<area>:read` only the tools annotated `readOnlyHint`, the single source of truth for it. A
 * tool the caller may not use is never registered: it is absent from `tools/list`, and calling it
 * is an unknown-tool error.
 */

export const SERVER_NAME = 'updraft';
export const SERVER_VERSION = '1.0.0';

export const INSTRUCTIONS =
  'Operate Updraft Cloud, which runs coding agents on GitHub issues, as this key\'s person. ' +
  'Start with whats_running for jobs running or queued and workflows that need a person. ' +
  'list_installations gives the installation ids every other tool takes (leave installation_id out when there is only one). ' +
  'Job tools list and show jobs, their logs, workflows (an issue\'s jobs as one timeline), the admission queue and webhook deliveries; ' +
  'with write access they start work on an issue (the Updraft App applies its trigger label for this person and says so on the issue), ' +
  'retry, stop or resume a job, cancel a queued one and resume a paused workflow. Starting, retrying and resuming run agents that ' +
  'spend the installation\'s quota and agent keys: say what will run and get the person\'s confirmation first. ' +
  'Config tools read the configuration (get_teams first: agents, teams of agents, workflows and repositories), its history and repository readiness; ' +
  'with write access they add or change agents, teams, workflows, repositories and who may start work. Before setting a Kiro agent\'s model, ' +
  'get_agent_models lists the ids the installation\'s key may use. A configuration change previews unless ' +
  'confirm is true: show the person the changes and any problems, and publish only once they agree, passing the preview\'s base_version. ' +
  'Insight tools read outcomes over time. ' +
  'Every change goes through the same API the Updraft console uses, as this key\'s person. whoami says who this key is and what it may do.';

/** Reads nothing but Updraft's own records. The only tools a `<area>:read` key gets. */
export const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
/** Starts or changes something. Touches GitHub (a label, a comment) and runs agents. */
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
/** Stops or removes something: a running job, a queued one. */
export const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

/** Deliberately says nothing: the details are in the log under the request's correlation id. */
export const INTERNAL_ERROR = 'Internal error. Try again later.';

export interface ToolContext {
  grant: Grant;
  backend: Backend;
  correlationId: string;
  logError: (entry: Record<string, unknown>) => void;
}

/** `structuredContent` must be an object: a list becomes `{ items }`, anything else `{ result }`. */
export function jsonResult(data: unknown): CallToolResult {
  const structured: Record<string, unknown> =
    data === null || data === undefined ? {} : Array.isArray(data) ? { items: data } : typeof data === 'object' ? (data as Record<string, unknown>) : { result: data };
  return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
}

export const errorResult = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

type Shape = Record<string, z.ZodType>;
type Args<S extends Shape> = { [K in keyof S]: z.infer<S[K]> };

export interface ToolSpec<S extends Shape> {
  title: string;
  description: string;
  annotations: ToolAnnotations;
  input: S;
  run: (args: Args<S>) => unknown;
}

/** Registers the tools of one area that this caller may use; the rest are silently skipped. */
export class ScopedRegistrar {
  readonly registered: string[] = [];
  constructor(private readonly server: McpServer, private readonly ctx: ToolContext) {}

  register<S extends Shape>(area: Area | null, name: string, spec: ToolSpec<S>): boolean {
    if (area !== null && !allows(this.ctx.grant, area, spec.annotations.readOnlyHint === true)) return false;
    if (this.registered.includes(name)) throw new Error(`MCP tool ${name} is registered twice`);
    const { correlationId, logError } = this.ctx;
    // The SDK validates the arguments against `input` before the body runs.
    const handler = async (args: Args<S>): Promise<CallToolResult> => {
      try {
        return jsonResult(await spec.run(args));
      } catch (err) {
        if (err instanceof ToolError) return errorResult(err.message);
        logError({ mcp: 'tool failed', tool: name, correlationId, error: err instanceof Error ? err.message : String(err) });
        return errorResult(INTERNAL_ERROR);
      }
    };
    this.server.registerTool(name, { title: spec.title, description: spec.description, inputSchema: spec.input, annotations: spec.annotations },
      handler as never);
    this.registered.push(name);
    return true;
  }
}

export function whoamiBody(grant: Grant) {
  return {
    label: grant.label,
    scopes: grant.scopes,
    expiresAt: grant.expiresAt,
    user: { ...(grant.user.email ? { email: grant.user.email } : {}), ...(grant.user.name ? { name: grant.user.name } : {}) },
  };
}

/** The server for one request: whoami, and every tool `grant` reaches. */
export function buildServer(ctx: ToolContext): { server: McpServer; tools: string[] } {
  const scopes = ctx.grant.scopes.join(', ') || 'nothing';
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: `${INSTRUCTIONS} This key may: ${scopes}.` });
  const registrar = new ScopedRegistrar(server, ctx);
  registrar.register(null, 'whoami', {
    title: 'Who am I', description: "This key's label, scopes, expiry, and the person it acts as.", annotations: READ, input: {},
    run: () => whoamiBody(ctx.grant),
  });
  registerTools(registrar, ctx);
  registerConfigTools(registrar, ctx);
  return { server, tools: registrar.registered };
}
