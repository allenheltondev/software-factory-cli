import { readinessAction, type NativeReadiness } from '../jobs/launch.js';
import { providerKeys, type NativeProvider } from '../native/provider.js';
import type { DispatchRules } from '../store/store.js';
import type { ConfigIssue } from './config.js';
import { subscriptionsTaking, type NativeBinding, type SubscriptionBindings } from './readiness-service.js';

/**
 * Which agent keys an installation's subscriptions stand in for, for config validation
 * (config-service.ts). Dispatch (jobs/launch.ts) never hands a subscription job its own provider's
 * API key: a trigger Claude's subscription takes runs without ANTHROPIC_API_KEY, one Codex's
 * ChatGPT plan takes without CODEX_API_KEY. So a key is not required when every trigger of the
 * compiled config that needs it is taken by that provider's subscription, decided exactly as
 * dispatch decides it (readiness-service.ts subscriptionsTaking, route.ts claudeTakes).
 *
 * A worker that is offline, retired or signed out does not move those triggers to the API key:
 * their jobs wait for it to be reconnected. That is said as a warning, never as a missing key.
 */
export interface SubscriptionCoverage {
  /** Keys a subscription stands in for on every trigger that needs them. */
  covered: Set<string>;
  /** Per key still required while a subscription is set up: why the subscription does not cover it. */
  notes: Map<string, string>;
  /** Covered keys whose subscription cannot run a job right now. */
  warnings: ConfigIssue[];
}

export const NO_COVERAGE: SubscriptionCoverage = { covered: new Set(), notes: new Map(), warnings: [] };

const PROVIDERS: NativeProvider[] = ['claude', 'codex'];
const READ_TIMEOUT_MS = 5_000;

function describeReadiness(r: NativeReadiness): string {
  const action = readinessAction(r);
  if (action === 'sign-in') return r === 'not-connected' ? 'not connected' : 'signed out';
  if (action === 'reconnect') return 'offline';
  return 'not ready yet';
}

/** A read that never throws and never takes longer than READ_TIMEOUT_MS: `failed` when it did either. */
async function bounded<T>(read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), READ_TIMEOUT_MS); })]);
    return { ok: true, value };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/** How each provider's subscription binding is read, as dispatch reads it; a provider not deployed has none. */
export type SubscriptionLookups = Partial<Record<NativeProvider, (installationId: number) => Promise<NativeBinding | undefined>>>;

/** The bindings read, and the providers whose routing could not be read (failed or timed out). */
export interface SubscriptionsRead {
  bindings: SubscriptionBindings;
  unreadable: Set<NativeProvider>;
}

/**
 * Each provider's binding, read on its own and concurrently: one that fails or times out never
 * costs the other its coverage (dispatch, too, lets Claude-only work proceed with Codex's routing
 * unreadable: jobs/launch.ts). Only the unreadable provider's key stays required.
 */
export async function readSubscriptions(lookups: SubscriptionLookups | undefined, installationId: number): Promise<SubscriptionsRead> {
  const out: SubscriptionsRead = { bindings: {}, unreadable: new Set() };
  if (!lookups) return out;
  await Promise.all(PROVIDERS.map(async (provider) => {
    const lookup = lookups[provider];
    if (!lookup) return;
    const read = await bounded(() => lookup(installationId));
    if (read.ok) out.bindings[provider] = read.value;
    else out.unreadable.add(provider);
  }));
  return out;
}

/** `workers: false`: only which keys are covered, without asking any worker whether it is connected (no such warnings). */
export async function subscriptionCoverage(read: SubscriptionsRead, rules: DispatchRules, { workers = true } = {}): Promise<SubscriptionCoverage> {
  const { bindings, unreadable } = read;
  const out: SubscriptionCoverage = { covered: new Set(), notes: new Map(), warnings: [] };
  for (const provider of PROVIDERS) {
    const binding = bindings[provider];
    const { apiKey, name } = providerKeys(provider);
    if (!binding) {
      if (unreadable.has(provider)) out.notes.set(apiKey, `add your ${apiKey}: ${name} subscription routing could not be read just now, so it cannot stand in for the key (try again)`);
      continue;
    }
    // Every trigger of an enabled repository whose workflow needs this provider's key.
    const needing: { repository: string; label: string; taken: boolean }[] = [];
    for (const [repository, rule] of Object.entries(rules.repositories)) {
      if (rule.paused) continue;
      for (const t of rule.triggers) {
        if (!(t.keys ?? rule.keys ?? []).includes(apiKey)) continue;
        needing.push({ repository, label: t.label, taken: subscriptionsTaking(bindings, repository, rule, t).includes(provider) });
      }
    }
    if (needing.length === 0) continue;
    if (!binding.enabled) {
      out.notes.set(apiKey, `add your ${apiKey}, or turn ${name} subscription routing back on (it is set up but off)`);
      continue;
    }
    const left = needing.filter((n) => !n.taken);
    if (left.length > 0) {
      const named = left.slice(0, 3).map((n) => `${n.repository} "${n.label}"`).join(', ') + (left.length > 3 ? ` and ${left.length - 3} more` : '');
      out.notes.set(apiKey, `add your ${apiKey}, or route ${named} to the ${name} subscription: ${left.length === 1 ? 'it is' : 'they are'} kept on the API key`);
      continue;
    }
    out.covered.add(apiKey);
    if (!workers) continue;
    if (binding.unavailable) {
      out.warnings.push({ path: `subscriptions.${provider}`, message: `${binding.unavailable}. Jobs routed to the ${name} subscription wait until it can run them; they are never run on ${apiKey}.` });
      continue;
    }
    const r = await bounded(binding.readiness);
    const readiness = r.ok ? r.value : undefined;
    if (readiness === 'ready') continue;
    out.warnings.push({
      path: `subscriptions.${provider}`,
      message: readiness === undefined
        ? `could not check the ${name} subscription worker: jobs routed to it run only once it is connected (${apiKey} is not used for them)`
        : `the ${name} subscription worker is ${describeReadiness(readiness)} (${readiness}): reconnect it. Jobs routed to it wait until then; they are never run on ${apiKey} (to use a key instead, add ${apiKey} and turn subscription routing off)`,
    });
  }
  return out;
}
