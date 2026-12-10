import fs from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { createNftFilter, credentialEndpoints } from './isolation.mjs';

export const NATIVE_RUNTIME = '/opt/updraft/bin/updraft-native-worker';
export const NATIVE_IMAGE = 'native-claude-worker';
export const NATIVE_GROUP = 'native-claude-worker';
/** The native worker's sign-in listeners (browser-login.mjs LOGIN_PORTS): Claude's, Codex's. */
export const NATIVE_LOGIN_PORTS = [8081, 8082];
const PROVIDERS = ['claude', 'codex'];

/**
 * The packet filter a native worker's isolated job installs (run-job.mjs), from that job's
 * environment: every uid but root kept from the credential endpoints, and the worker's own
 * identities (`uids`) from the hook port and both sign-in ports. The release smoke installs this
 * same filter on its signed-out worker (hooks.mjs), so the gateway is checked through it.
 */
export function nativeJobFilter({ env, hookPort, uids, ...options }) {
  const endpoints = credentialEndpoints(env);
  return { endpoints, filter: createNftFilter({ endpoints, hookPort, localPorts: NATIVE_LOGIN_PORTS, uids, ...options }) };
}

/**
 * The native worker's own identities, from its root dispatcher's `UPDRAFT_NATIVE_GUARD_UIDS`
 * (the job's, Claude's and, where installed, Codex's uids, comma-separated): the per-job filter
 * drops exactly these on the sign-in and hook ports. Throws, so the job is not started, when they
 * are missing or malformed, or leave out the job's own uid: never a rule that drops nobody.
 */
export function nativeGuardUids(text, jobUid) {
  const uids = typeof text === 'string' && /^\d+(,\d+)+$/.test(text) ? text.split(',').map(Number) : undefined;
  if (!uids || uids.some((uid) => !Number.isSafeInteger(uid) || uid < 1000) || new Set(uids).size !== uids.length) {
    throw new Error('the native worker did not name its own identities for the packet filter (UPDRAFT_NATIVE_GUARD_UIDS); rebuild the image so its dispatcher and runner match');
  }
  if (jobUid !== undefined && !uids.includes(jobUid)) throw new Error(`the native worker's identities for the packet filter leave out the job user (uid ${jobUid})`);
  return uids;
}

/** `UPDRAFT_NATIVE_PROVIDERS` (`claude`, `codex` or `claude,codex`); anything else is refused. */
export function parseNativeProviders(text) {
  const list = String(text).split(',');
  if (!list.length || list.some((p, i) => !PROVIDERS.includes(p) || list.indexOf(p) !== i)) throw new Error('invalid native worker providers');
  return PROVIDERS.filter((p) => list.includes(p));
}

/**
 * Root-owned runner policy, applied only after Cloud selected this dedicated worker. `providers`
 * are the CLIs this job runs on their subscriptions: one (`claude`, the default as before, or
 * `codex`, ChatGPT plan, #125), or both on a shared session (docs/shared-subscription-worker.md).
 * Their enabled profiles run on the native worker; every other agent keeps its configured runtime
 * and its own API key. Each listed provider must have an enabled profile.
 */
export function nativeConfig(config, providers = 'claude') {
  if (!config || typeof config !== 'object' || !config.agents || config.triage) throw new Error('native worker requires agent profiles and no triage');
  const list = Array.isArray(providers) ? providers : [providers];
  if (!list.length || list.some((p) => !PROVIDERS.includes(p))) throw new Error('unknown native worker provider');
  config.maxConcurrent = 1;
  config.capacity ??= {};
  config.capacity.groups ??= {};
  config.capacity.groups[NATIVE_GROUP] = { maxConcurrent: 1 };
  const count = { claude: 0, codex: 0 };
  for (const [name, agent] of Object.entries(config.agents)) {
    if (!agent || agent.enabled === false) continue;
    const provider = agent.adapter ?? name;
    if (!list.includes(provider)) continue;
    count[provider]++;
    // No inherited API auth, alternate CLI, flags, container env, settings or mounts. The
    // supervisor checks the CLI's own login before every session (Claude's or ChatGPT's).
    delete agent.authentication;
    agent.command = provider;
    agent.maxConcurrent = 1;
    agent.capacityGroup = NATIVE_GROUP;
    agent.container = { runtime: NATIVE_RUNTIME, image: NATIVE_IMAGE, network: 'none', env: [] };
  }
  for (const provider of list) {
    if (!count[provider]) throw new Error(`native worker configuration has no enabled ${provider === 'codex' ? 'Codex' : 'Claude'} profile`);
  }
  return config;
}

export async function configureNativeJob(stateDir, providers = 'claude') {
  const file = path.join(stateDir, 'config.yaml');
  await fs.writeFile(file, stringify(nativeConfig(parse(await fs.readFile(file, 'utf8')), providers)), { mode: 0o600 });
}
