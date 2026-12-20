/**
 * What an assistant key may do (docs/mcp-server.md). Tools are grouped by area; a key is granted
 * `<area>:read` or `<area>:write` per area, or `all:read` / `all:write` for every area.
 *
 * `<area>:write` reaches every tool in the area; `<area>:read` only the tools annotated
 * `readOnlyHint`, and that annotation is the single source of truth (mcp/server.ts). An area with
 * no write tools has no write scope, so a key is never shown a scope that grants nothing.
 */

export const AREAS = ['jobs', 'config', 'insights'] as const;
export type Area = (typeof AREAS)[number];

/** The levels each area offers. Only `jobs` changes anything. */
const LEVELS: Record<Area, readonly ('read' | 'write')[]> = { jobs: ['read', 'write'], config: ['read'], insights: ['read'] };

export const AREA_SCOPES = AREAS.flatMap((area) => LEVELS[area].map((level) => `${area}:${level}`));
export const MCP_SCOPES = [...AREA_SCOPES, 'all:read', 'all:write'] as const;
export type McpScope = string;

export const isMcpScope = (s: unknown): s is McpScope => typeof s === 'string' && (MCP_SCOPES as readonly string[]).includes(s);

/** `all:read` / `all:write` as the area scopes they stand for (write where the area has it, else read). */
export function expandScopes(scopes: readonly string[]): string[] {
  const out = new Set<string>();
  for (const scope of scopes) {
    if (scope === 'all:read' || scope === 'all:write') {
      for (const area of AREAS) {
        const level = scope === 'all:write' && LEVELS[area].includes('write') ? 'write' : 'read';
        out.add(`${area}:${level}`);
      }
    } else if ((AREA_SCOPES as readonly string[]).includes(scope)) {
      out.add(scope);
    }
  }
  return AREA_SCOPES.filter((s) => out.has(s));
}

/** A verified caller of the MCP endpoint: the key, its scopes (expanded), and the person it acts as. */
export interface Grant {
  keyId: string;
  label: string;
  scopes: string[];
  expiresAt: string;
  user: { sub: string; username: string; email?: string; name?: string };
}

export function allows(grant: Pick<Grant, 'scopes'>, area: Area, readOnly: boolean): boolean {
  if (grant.scopes.includes(`${area}:write`)) return true;
  return readOnly && grant.scopes.includes(`${area}:read`);
}
