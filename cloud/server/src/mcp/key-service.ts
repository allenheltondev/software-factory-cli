import type { Caller } from '../caller.js';
import { FlowError } from '../flows/github.js';
import { MCP_SCOPES, isMcpScope } from './grant.js';
import {
  DEFAULT_MCP_KEY_DAYS, MAX_MCP_KEY_DAYS, MAX_MCP_KEYS, MCP_KEY_SIGN_IN_WINDOW_MS, daysToMs, mintMcpKey, publicMcpKey,
  type McpKey, type McpKeyStore, type PublicMcpKey,
} from './keys.js';

export interface McpKeysView {
  keys: PublicMcpKey[];
  max: number;
  scopes: readonly string[];
  defaultDays: number;
  maxDays: number;
  /** Whether apps can connect with OAuth at all (docs/mcp-server.md#connecting-with-oauth): Claude Code's loopback sign-in needs only this. */
  oauth: boolean;
  /** Whether the Claude app's custom connectors can: OAuth is on and one of Claude's callbacks is on the redirect allow list. */
  claudeConnectorAvailable: boolean;
}

/**
 * The signed-in person's assistant keys, in the console (Settings → AI assistant keys). Each key is
 * the person's own: no one else, an admin included, lists or revokes it. The plaintext is in the
 * answer to `create` and nowhere else.
 */
export function createMcpKeyService({ keys, oauth, now = Date.now }: { keys: McpKeyStore; oauth?: { claudeConnector: boolean } | undefined; now?: () => number }) {
  const view = async (sub: string): Promise<McpKeysView> => ({
    keys: (await keys.list(sub)).map(publicMcpKey),
    max: MAX_MCP_KEYS,
    scopes: MCP_SCOPES,
    defaultDays: DEFAULT_MCP_KEY_DAYS,
    maxDays: MAX_MCP_KEY_DAYS,
    oauth: oauth !== undefined,
    claudeConnectorAvailable: oauth?.claudeConnector === true,
  });
  const invalid = (message: string) => new FlowError('invalid_mcp_key', 400, message);
  return {
    list: (caller: Caller) => view(caller.sub),

    async create(caller: Caller, raw: unknown): Promise<McpKeysView & { key: PublicMcpKey; plaintext: string }> {
      if (!caller.username) throw new FlowError('sign_in_again', 403, 'Sign out and sign in again to create an assistant key');
      if (!caller.authTime || now() - caller.authTime * 1000 > MCP_KEY_SIGN_IN_WINDOW_MS) {
        throw new FlowError('sign_in_again', 403, 'For your security, sign out and sign in again, then create the key within 15 minutes');
      }
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      if (label.length < 1 || label.length > 64 || Array.from(label).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
        throw invalid('Name the key (1–64 characters)');
      }
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (scopes.length === 0 || !scopes.every(isMcpScope)) throw invalid(`Choose one or more scopes: ${MCP_SCOPES.join(', ')}`);
      const days = body.days === undefined || body.days === null ? DEFAULT_MCP_KEY_DAYS : Number(body.days);
      if (!Number.isSafeInteger(days) || days < 1 || days > MAX_MCP_KEY_DAYS) throw invalid(`A key lasts 1–${MAX_MCP_KEY_DAYS} days`);

      // An expired key still holds a place under the cap until it is removed: remove those first.
      const at = now();
      for (const k of await keys.list(caller.sub)) {
        if (!(Date.parse(k.expiresAt) > at)) await keys.remove(caller.sub, k.keyId);
      }
      const minted = mintMcpKey();
      const row: McpKey = {
        keyId: minted.keyId, label, scopes: scopes as string[], prefix: minted.prefix, hash: minted.hash,
        userSub: caller.sub, username: caller.username,
        ...(caller.email ? { email: caller.email } : {}), ...(caller.name ? { name: caller.name } : {}),
        createdAt: new Date(at).toISOString(), expiresAt: new Date(at + daysToMs(days)).toISOString(),
      };
      const stored = await keys.put(row, MAX_MCP_KEYS);
      if (stored === 'full') throw invalid(`You can hold at most ${MAX_MCP_KEYS} assistant keys; revoke one first`);
      // A 64-bit id taken already: nothing was written, and trying again works.
      if (stored === 'conflict') throw new FlowError('key_changed', 409, 'The key could not be created; try again');
      return { ...(await view(caller.sub)), key: publicMcpKey(row), plaintext: minted.plaintext };
    },

    async revoke(caller: Caller, keyId: string): Promise<McpKeysView> {
      if (!/^[0-9a-f]{16}$/.test(keyId) || !(await keys.remove(caller.sub, keyId))) throw new FlowError('not_found', 404, 'No such assistant key');
      return view(caller.sub);
    },
  };
}
export type McpKeyService = ReturnType<typeof createMcpKeyService>;
