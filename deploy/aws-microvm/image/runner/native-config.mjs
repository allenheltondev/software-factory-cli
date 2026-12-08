import fs from 'node:fs/promises';
import path from 'node:path';
import { parse, stringify } from 'yaml';

export const NATIVE_RUNTIME = '/opt/updraft/bin/updraft-native-worker';
export const NATIVE_IMAGE = 'native-claude-worker';
export const NATIVE_GROUP = 'native-claude-worker';
/** The native worker's sign-in listeners (browser-login.mjs LOGIN_PORTS): Claude's, Codex's. */
export const NATIVE_LOGIN_PORTS = [8081, 8082];
const PROVIDERS = ['claude', 'codex'];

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
