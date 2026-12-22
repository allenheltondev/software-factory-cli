import type { Caller } from '../caller.js';
import { FlowError, type GitHubFlows } from '../flows/github.js';
import type { AgentModels, DispatchRefusal, Store } from '../store/store.js';
import { SUPPORTED_AGENT_KEY_ENV } from './agents.js';
import { AGENT_KEY_NAMES, removeAgentKey, setAgentKey, type SecretsPort } from './agent-keys.js';
import type { KeyChecker } from './key-check.js';
import { keysOfRules, type BundleKeys } from './key-needs.js';
import { readSubscriptions, subscriptionCoverage, type SubscriptionLookups } from './subscription-keys.js';

/**
 * A tenant's agent keys in the console (#70), for its members only. Values are write-only:
 * `PUT` takes one, nothing returns one. What a member sees per key is whether it is set, when it
 * was last rotated, and whether the last job that used it worked. `DELETE` removes a key.
 */

export interface AgentKeyView {
  name: string;
  configured: boolean;
  /**
   * The active config runs an agent that needs this key: without it that agent's jobs do not start.
   * False when a subscription takes every trigger that needs it, connected right now or not: what
   * those jobs then wait for is a sign-in, never this key.
   */
  required: boolean;
  lastRotatedAt?: string;
  lastRotatedBy?: string;
  /** Absent until a job has used the key. */
  lastUsed?: { at: string; ok: boolean };
}

export interface AgentKeysView {
  keys: AgentKeyView[];
  /** Launches refused recently, and why (a key not set is one reason). */
  refusals: DispatchRefusal[];
}

/** Providers whose CLI lists the models a key may use; jobs report the list (agentModelsOf in broker.ts). */
export const MODEL_LISTING_PROVIDERS = ['kiro'] as const;

export interface AgentModelsView {
  provider: string;
  /** Whether the installation has this provider's key set: jobs list models only with it. */
  keyConfigured: boolean;
  /** Model ids, in the CLI's order; empty until a job has listed them. */
  models: string[];
  /** The one the CLI marked as its default: what runs when an agent sets no model. */
  defaultModel?: string;
  cliVersion?: string;
  /** When the job that listed them finished. */
  seenAt?: string;
  jobId?: string;
  /** Whether the list was made with the key set now; false: an earlier or removed key's. */
  listedWithCurrentKey?: boolean;
  /** What to know before relying on the list. */
  note: string;
}

/** One provider's model listing as a member sees it. Pure. */
export function agentModelsView(provider: string, listed: AgentModels | undefined, key: { updatedAt: string } | undefined): AgentModelsView {
  const out: AgentModelsView = { provider, keyConfigured: key !== undefined, models: listed?.models ?? [], note: '' };
  if (listed) {
    if (listed.defaultModel) out.defaultModel = listed.defaultModel;
    if (listed.cliVersion) out.cliVersion = listed.cliVersion;
    out.seenAt = listed.seenAt;
    out.jobId = listed.jobId;
  }
  const env = SUPPORTED_AGENT_KEY_ENV[provider as keyof typeof SUPPORTED_AGENT_KEY_ENV] ?? provider;
  if (!listed) {
    out.note = `No job has listed ${provider} models yet. The list is recorded after a job finishes with ${env} set${key ? '' : ' (it is not set)'}; until then, type the model id.`;
    return out;
  }
  // The key version the list was made with: a row from before versions were kept has only seenAt.
  out.listedWithCurrentKey = key !== undefined && key.updatedAt <= (listed.keyUpdatedAt || listed.seenAt);
  out.note = !key
    ? `Listed with a ${env} that has since been removed. Set the key; the next job refreshes the list.`
    : !out.listedWithCurrentKey
      ? `Listed with an earlier ${env}: the current key may allow other models. The next job refreshes the list.`
      : `As the ${provider} CLI listed them for this installation's current key after its last job. Any id it accepts can be set; an agent without a model uses the CLI's default.`;
  return out;
}

export interface AgentKeyServiceDeps {
  store: Store;
  github: Pick<GitHubFlows, 'configContext' | 'member'>;
  secrets: SecretsPort;
  check: KeyChecker;
  /** Reads key needs from the bundle of a version published before they were recorded. */
  bundleKeys?: BundleKeys;
  /** Each provider's subscription routing, as dispatch reads it. Absent: none deployed. */
  subscriptions?: SubscriptionLookups;
  now?: () => number;
}

export function createAgentKeyService({ store, github, secrets, check, bundleKeys, subscriptions, now }: AgentKeyServiceDeps) {
  /** What the active version's enabled repositories need; a version from before #70 from its bundle. */
  async function requiredKeys(installationId: number, active: number | undefined): Promise<string[]> {
    if (active === undefined) return [];
    const version = await store.getConfigVersion(installationId, active, { consistent: true });
    const fromRules = keysOfRules(version?.dispatch);
    if (fromRules) {
      if (!fromRules.length || !subscriptions || !version?.dispatch) return fromRules;
      const { covered } = await subscriptionCoverage(await readSubscriptions(subscriptions, installationId), version.dispatch, { workers: false });
      return fromRules.filter((k) => !covered.has(k));
    }
    const paused = new Set(Object.entries(version!.dispatch!.repositories).filter(([, r]) => r.paused).map(([name]) => name));
    // Unknown (no bundle reader, or a bundle that cannot tell): every key is shown as required,
    // which is what the launcher assumes too (it refuses such a version).
    return (bundleKeys ? await bundleKeys.forVersion(installationId, active, paused).catch(() => null) : null) ?? [...AGENT_KEY_NAMES];
  }

  async function view(installationId: number): Promise<AgentKeysView> {
    const [metas, refusals, tenant] = await Promise.all([store.listAgentKeyMeta(installationId), store.listRefusals(installationId, 10), store.getTenant(installationId, { consistent: true })]);
    const needed = new Set(await requiredKeys(installationId, tenant?.activeConfigVersion));
    const byName = new Map(metas.map((m) => [m.name, m]));
    return {
      keys: AGENT_KEY_NAMES.map((name) => {
        const m = byName.get(name);
        if (!m) return { name, configured: false, required: needed.has(name) };
        return {
          name,
          configured: true,
          required: needed.has(name),
          lastRotatedAt: m.updatedAt,
          lastRotatedBy: m.updatedBy,
          ...(m.lastUsedAt ? { lastUsed: { at: m.lastUsedAt, ok: m.lastUsedOk === true } } : {}),
        };
      }),
      refusals,
    };
  }

  // The config context is the membership check, as for the configuration (not_authorized otherwise).
  const member = (caller: Caller, installationId: number) => github.configContext(caller, installationId);

  return {
    /** The models each listing provider's key may use, as the last job saw them. Members only. */
    async models(caller: Caller, installationId: number): Promise<{ models: AgentModelsView[] }> {
      await github.member(caller, installationId);
      const [listed, metas] = await Promise.all([store.listAgentModels(installationId), store.listAgentKeyMeta(installationId)]);
      return {
        models: MODEL_LISTING_PROVIDERS.map((provider) =>
          agentModelsView(provider, listed.find((m) => m.adapter === provider), metas.find((m) => m.name === SUPPORTED_AGENT_KEY_ENV[provider])),
        ),
      };
    },
    async list(caller: Caller, installationId: number): Promise<AgentKeysView> {
      // The cheap membership check: nothing here needs GitHub.
      await github.member(caller, installationId);
      return view(installationId);
    },
    async set(caller: Caller, installationId: number, name: string, value: unknown): Promise<AgentKeysView> {
      const ctx = await member(caller, installationId);
      if (typeof value !== 'string' || value === '' || value.length > 512) throw new FlowError('invalid_key', 400, 'Send the key as a string in `value`');
      const out = await setAgentKey({ installationId, name, value, updatedBy: ctx.githubLogin }, { secrets, store, check, ...(now ? { now } : {}) });
      if (!out.ok) throw out.conflict ? new FlowError('key_changed', 409, out.message) : new FlowError('invalid_key', 400, out.message);
      return view(installationId);
    },
    /**
     * Deletes a key. `updatedAt` is the "last rotated" the caller saw: when given, a key rotated
     * since is kept (409). Removing a key the published configuration needs is allowed: its jobs
     * are then refused for want of the key, as before it was first saved.
     */
    async remove(caller: Caller, installationId: number, name: string, updatedAt?: string): Promise<AgentKeysView> {
      await member(caller, installationId);
      const out = await removeAgentKey({ installationId, name, ...(updatedAt !== undefined ? { updatedAt } : {}) }, { secrets, store });
      if (!out.ok) throw new FlowError(out.status === 409 ? 'key_changed' : 'invalid_key', out.status, out.message);
      return view(installationId);
    },
  };
}

export type AgentKeyService = ReturnType<typeof createAgentKeyService>;
