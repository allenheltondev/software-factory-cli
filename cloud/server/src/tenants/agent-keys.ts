import type { AgentKeyMeta, Store } from '../store/store.js';
// Not from config.ts: that pulls in the CLI's whole validator, which nothing here needs.
import { AGENT_KEY_ENV, SUPPORTED_AGENT_KEY_ENV } from './agents.js';
import { randomUUID } from 'node:crypto';
import type { KeyChecker } from './key-check.js';

/**
 * A tenant's agent API keys (bring your own, #64). Each saved value is its own Secrets Manager
 * secret, `updraft/tenants/<installationId>/agent-keys/<NAME>/<credentialId>`, whose value is the
 * key itself, and the key's row (AgentKeyMeta) names the one in use. The job broker reads a
 * tenant's keys for that tenant's jobs only, through the rows.
 *
 * One secret per value, not one JSON secret per tenant, nor one per key: writing a key never reads
 * or rewrites another, and a save or removal only ever deletes a value it retired itself (one no
 * row names any more), so a save and a removal racing can never lose the value that won.
 * A key saved before values had their own secrets lives at `<NAME>`, until it is saved again.
 *
 * Write-only: nothing here, or anywhere in the API, returns a value. What can be read is that a
 * key is set, when, and by whom (AgentKeyMeta in the table).
 */

/** The keys Updraft Cloud asks for: one per supported agent. */
export const AGENT_KEY_NAMES = Object.values(AGENT_KEY_ENV) as string[];
/** Every key any deployment may have stored: what a job may be handed and an uninstall deletes, whatever is offered now. */
/** Keys no provider call checks when saved (Kiro's): only a job that ran its agent says whether it works. */
export const UNCHECKED_AGENT_KEYS: ReadonlySet<string> = new Set([SUPPORTED_AGENT_KEY_ENV.kiro]);

export const ALL_AGENT_KEY_NAMES = Object.values(SUPPORTED_AGENT_KEY_ENV) as string[];
/** Every key secret of a tenant starts with this (the uninstall cleanup deletes them by name). */
export const agentKeySecretPrefix = (installationId: number) => `updraft/tenants/${installationId}/agent-keys/`;
/**
 * Where one saved value of a key lives: `<prefix><NAME>/<credentialId>`, a new name for every save,
 * so no write or delete of one value can touch another. Without a credential, the key's own name:
 * a key saved before values had their own secrets, and the telemetry key.
 */
export const agentKeySecretName = (installationId: number, name: string, credentialId?: string) =>
  `${agentKeySecretPrefix(installationId)}${name}${credentialId ? `/${credentialId}` : ''}`;
/** The secret a key's row names (AgentKeyMeta.credentialId). */
export const agentKeyMetaSecretName = (installationId: number, meta: Pick<AgentKeyMeta, 'name' | 'credentialId'>) => agentKeySecretName(installationId, meta.name, meta.credentialId);

/** The Secrets Manager calls this needs, so tests need no AWS. */
export interface SecretsPort {
  /** Writes a new value, creating the secret (with these tags) when it does not exist; says which version it wrote. */
  put(name: string, value: string, tags: Record<string, string>): Promise<{ versionId?: string } | void>;
  /** Deletes the secret at once (no recovery window); nothing when it does not exist. */
  remove(name: string): Promise<void>;
}

/** Shapes of the keys we know, to catch a value pasted into the wrong name. Not a validity check. */
const KEY_SHAPE: Record<string, RegExp> = {
  ANTHROPIC_API_KEY: /^sk-ant-[A-Za-z0-9_-]{20,}$/,
  CODEX_API_KEY: /^sk-[A-Za-z0-9_-]{20,}$/,
  // Kiro documents no format: one token of key characters, and never another provider's key.
  KIRO_API_KEY: /^(?!sk-)[A-Za-z0-9_.:+/=-]{20,512}$/,
  MISTRAL_API_KEY: /^[A-Za-z0-9_.-]{20,512}$/,
};

const PROVIDER: Record<string, string> = { ANTHROPIC_API_KEY: 'Anthropic', CODEX_API_KEY: 'OpenAI', KIRO_API_KEY: 'Kiro', MISTRAL_API_KEY: 'Mistral' };
const providerOf = (name: string) => PROVIDER[name] ?? name;

export type SetKeyResult = { ok: true; meta: AgentKeyMeta } | { ok: false; message: string; conflict?: true };

export async function setAgentKey(
  input: { installationId: number; name: string; value: string; updatedBy: string },
  deps: { secrets: SecretsPort; store: Store; check: KeyChecker; now?: () => number },
): Promise<SetKeyResult> {
  const { installationId, name, updatedBy } = input;
  const value = input.value.trim();
  if (!AGENT_KEY_NAMES.includes(name)) return { ok: false, message: `${name} is not an agent key Updraft Cloud uses (${AGENT_KEY_NAMES.join(', ')})` };
  // The value is never repeated, in any message.
  if (!KEY_SHAPE[name]!.test(value)) return { ok: false, message: `that does not look like a ${name}; nothing was changed` };
  const tenant = await deps.store.getTenant(installationId);
  if (!tenant) return { ok: false, message: `there is no tenant for installation ${installationId}` };
  if (tenant.disabledReason === 'uninstalled') return { ok: false, message: `installation ${installationId} was uninstalled` };

  // One cheap call to the provider, before anything is saved: a key it rejects is never stored.
  // If the provider cannot be reached, nothing is saved either (a bad key would break jobs later).
  const verdict = await deps.check(name, value);
  if (verdict === 'invalid') return { ok: false, message: `${providerOf(name)} rejected that key; nothing was changed` };
  if (verdict === 'unavailable') return { ok: false, message: `could not check the key with ${providerOf(name)} just now; nothing was changed, try again` };
  // 'unchecked': the provider has no call to check a key with (Kiro). Saved on its shape; the
  // first job that uses it tells, and the key's "last used" says how that went.

  // The value goes to a secret of its own, which no row names yet; then the row is moved to it, only
  // while it is still the row read here. Another save or a removal in between wins: this value is
  // deleted again (no row ever named it) and the member is told. Only once the row names the new
  // value is the one it replaced deleted, and no row names that one any more either.
  const previous = await deps.store.getAgentKeyMeta(installationId, name);
  const meta: AgentKeyMeta = { name, updatedAt: new Date((deps.now ?? Date.now)()).toISOString(), updatedBy, credentialId: randomUUID() };
  const secretName = agentKeyMetaSecretName(installationId, meta);
  await deps.secrets.put(secretName, value, { installationId: String(installationId), app: 'updraft-cloud' });
  // Guarded: refused once the tenant is uninstalled, so no key row escapes the uninstall sweep.
  // A secret left by a failure here names no row: the uninstall cleanup deletes every secret
  // under the tenant's prefix.
  const stored = await deps.store.putAgentKeyMeta(installationId, meta, previous);
  if (stored !== 'stored') {
    await deps.secrets.remove(secretName).catch(() => {});
    return stored === 'conflict'
      ? { ok: false, conflict: true, message: `the ${name} was changed at the same moment; nothing was saved. Reload and try again` }
      : { ok: false, message: `installation ${installationId} was uninstalled` };
  }
  // Best effort: a job handed the old value before this keeps reading it until it is gone, and a
  // secret left here names no row (the uninstall cleanup deletes it).
  if (previous) await deps.secrets.remove(agentKeyMetaSecretName(installationId, previous)).catch(() => {});
  return { ok: true, meta };
}

export type RemoveKeyResult = { ok: true } | { ok: false; status: 400 | 409; message: string };

/**
 * Removes a key: its row first, only while it is still the value read here, then the secret that
 * row named. From the row's delete on, no job is launched with the key (the launcher reads the
 * rows) or handed it (the broker reads them too). A value saved meanwhile is a secret of its own,
 * which this never deletes: it either published its row before (this removal then finds a row it
 * did not read, and refuses) or after (the key is set again, with that value).
 *
 * Stopped between the two, the secret is left unreferenced: no row names it, and the uninstall
 * cleanup deletes every secret under the tenant's prefix.
 *
 * `updatedAt` is the "last rotated" the caller saw: a key saved since is a value the caller has not
 * seen, and is kept.
 */
export async function removeAgentKey(
  input: { installationId: number; name: string; updatedAt?: string },
  deps: { secrets: SecretsPort; store: Store },
): Promise<RemoveKeyResult> {
  const { installationId, name } = input;
  if (!ALL_AGENT_KEY_NAMES.includes(name)) return { ok: false, status: 400, message: `${name} is not an agent key Updraft Cloud uses (${AGENT_KEY_NAMES.join(', ')})` };
  const changed = { ok: false as const, status: 409 as const, message: `the ${name} was replaced since this page loaded; nothing was removed. Reload and try again` };
  const current = await deps.store.getAgentKeyMeta(installationId, name);
  // Nothing to remove. No secret is deleted without a row naming it: one with no row is either a
  // save in progress (about to publish its row) or left over, for the uninstall cleanup.
  if (!current) return { ok: true };
  if (input.updatedAt !== undefined && input.updatedAt !== current.updatedAt) return changed;
  const out = await deps.store.deleteAgentKeyMeta(installationId, name, current);
  if (out === 'rotated') return changed;
  if (out === 'absent') return { ok: true };
  await deps.secrets.remove(agentKeyMetaSecretName(installationId, current));
  return { ok: true };
}
