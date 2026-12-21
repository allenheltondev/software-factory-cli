import type { Caller } from '../caller.js';
import { FlowError, type GitHubFlows } from '../flows/github.js';
import { TEAM_RUN_SCOPES, MAX_TEAM_RUN_KEYS, mintTeamRunKey, publicTeamRunKey, type TeamRunKey, type TeamRunKeyStore, type TeamRunScope, type PublicTeamRunKey } from './api-keys.js';

export interface TeamRunKeysView {
  keys: PublicTeamRunKey[];
  max: number;
  scopes: readonly TeamRunScope[];
}

/**
 * An installation's team run API keys in the console (#241), for its members only. The plaintext
 * of a key is in the answer to `create` and nowhere else; the rest is the key's name, scopes,
 * prefix, who created it and when, and when it was last used.
 */
export function createTeamRunKeyService({ keys, github, now = Date.now }: {
  keys: TeamRunKeyStore;
  /** The local membership check: creating and revoking a key never wait on GitHub. */
  github: Pick<GitHubFlows, 'member'>;
  now?: () => number;
}) {
  const view = async (id: number): Promise<TeamRunKeysView> => ({
    keys: (await keys.list(id)).map(publicTeamRunKey),
    max: MAX_TEAM_RUN_KEYS,
    scopes: TEAM_RUN_SCOPES,
  });
  return {
    async list(caller: Caller, installationId: number) {
      await github.member(caller, installationId);
      return view(installationId);
    },
    async create(caller: Caller, installationId: number, raw: unknown): Promise<TeamRunKeysView & { key: PublicTeamRunKey; plaintext: string }> {
      const ctx = await github.member(caller, installationId);
      if (ctx.tenant.disabledReason === 'uninstalled') throw new FlowError('tenant_disabled', 409, 'The installation has been uninstalled');
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (name.length < 1 || name.length > 64 || Array.from(name).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
        throw new FlowError('invalid_team_run_key', 400, 'Name the key (1–64 characters)');
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (scopes.length === 0 || !scopes.every((s) => (TEAM_RUN_SCOPES as readonly unknown[]).includes(s)))
        throw new FlowError('invalid_team_run_key', 400, `Choose one or more scopes: ${TEAM_RUN_SCOPES.join(', ')}`);
      const full = () => new FlowError('invalid_team_run_key', 400, `An installation can have at most ${MAX_TEAM_RUN_KEYS} team run API keys; revoke one first`);
      if ((await keys.list(installationId)).length >= MAX_TEAM_RUN_KEYS) throw full();
      const minted = mintTeamRunKey(installationId);
      const row: TeamRunKey = { keyId: minted.keyId, name, scopes: scopes as TeamRunScope[], prefix: minted.prefix, hash: minted.hash,
        createdAt: new Date(now()).toISOString(), createdBy: ctx.githubLogin ?? caller.email ?? caller.sub };
      // The cap is enforced again in the write itself (a counter in the same transaction), so two
      // creates racing at MAX - 1 cannot both get in.
      const stored = await keys.put(installationId, row, MAX_TEAM_RUN_KEYS);
      if (stored === 'full') throw full();
      if (stored === 'uninstalled') throw new FlowError('tenant_disabled', 409, 'The installation has been uninstalled');
      // A 64-bit id taken already: nothing was written, and the member can simply try again.
      if (stored === 'conflict') throw new FlowError('key_changed', 409, 'The key could not be created; try again');
      return { ...(await view(installationId)), key: publicTeamRunKey(row), plaintext: minted.plaintext };
    },
    async revoke(caller: Caller, installationId: number, keyId: string) {
      await github.member(caller, installationId);
      if (!/^[0-9a-f]{16}$/.test(keyId) || !(await keys.remove(installationId, keyId))) throw new FlowError('not_found', 404, 'No such team run API key');
      return view(installationId);
    },
  };
}
export type TeamRunKeyService = ReturnType<typeof createTeamRunKeyService>;
