import type { Caller } from '../caller.js';
import { FlowError, type GitHubFlows } from '../flows/github.js';
import { BENCHMARK_SCOPES, MAX_BENCHMARK_KEYS, mintBenchmarkKey, publicBenchmarkKey, type BenchmarkKey, type BenchmarkKeyStore, type BenchmarkScope, type PublicBenchmarkKey } from './api-keys.js';

export interface BenchmarkKeysView {
  keys: PublicBenchmarkKey[];
  /** This installation is the stack's benchmark installation: only its keys are accepted. */
  enabled: boolean;
  max: number;
  scopes: readonly BenchmarkScope[];
}

/**
 * An installation's benchmark API keys in the console (#241), for its members only. The plaintext
 * is in the answer to `create` and nowhere else; the rest is the key's name, scopes, prefix, who
 * created it and when, and when it was last used.
 */
export function createBenchmarkKeyService({ keys, github, benchmarkInstallationId, now = Date.now }: {
  keys: BenchmarkKeyStore;
  /** Only the local membership check: creating and revoking (a compromised key) never wait on GitHub. */
  github: Pick<GitHubFlows, 'member'>;
  /** The stack's benchmark installation; absent when benchmarks are off. */
  benchmarkInstallationId?: number;
  now?: () => number;
}) {
  const view = async (id: number): Promise<BenchmarkKeysView> => ({
    keys: (await keys.list(id)).map(publicBenchmarkKey),
    enabled: id === benchmarkInstallationId,
    max: MAX_BENCHMARK_KEYS,
    scopes: BENCHMARK_SCOPES,
  });
  return {
    async list(caller: Caller, installationId: number) {
      await github.member(caller, installationId);
      return view(installationId);
    },
    async create(caller: Caller, installationId: number, raw: unknown): Promise<BenchmarkKeysView & { key: PublicBenchmarkKey; plaintext: string }> {
      const ctx = await github.member(caller, installationId);
      if (ctx.tenant.disabledReason === 'uninstalled') throw new FlowError('tenant_disabled', 409, 'The installation has been uninstalled');
      if (installationId !== benchmarkInstallationId) throw new FlowError('benchmark_unavailable', 409, 'Benchmarks are not enabled for this installation');
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (name.length < 1 || name.length > 64 || Array.from(name).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
        throw new FlowError('invalid_benchmark_key', 400, 'Name the key (1–64 characters)');
      const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes)] : [];
      if (scopes.length === 0 || !scopes.every((s) => (BENCHMARK_SCOPES as readonly unknown[]).includes(s)))
        throw new FlowError('invalid_benchmark_key', 400, `Choose one or more scopes: ${BENCHMARK_SCOPES.join(', ')}`);
      const full = () => new FlowError('invalid_benchmark_key', 400, `An installation can have at most ${MAX_BENCHMARK_KEYS} benchmark API keys; revoke one first`);
      if ((await keys.list(installationId)).length >= MAX_BENCHMARK_KEYS) throw full();
      const minted = mintBenchmarkKey(installationId);
      const row: BenchmarkKey = { keyId: minted.keyId, name, scopes: scopes as BenchmarkScope[], prefix: minted.prefix, hash: minted.hash,
        createdAt: new Date(now()).toISOString(), createdBy: ctx.githubLogin ?? caller.email ?? caller.sub };
      // The cap is enforced again in the write itself (a counter in the same transaction), so two
      // creates racing at MAX - 1 cannot both get in.
      const stored = await keys.put(installationId, row, MAX_BENCHMARK_KEYS);
      if (stored === 'full') throw full();
      if (stored === 'uninstalled') throw new FlowError('tenant_disabled', 409, 'The installation has been uninstalled');
      // A 64-bit id taken already: nothing was written, and the member can simply try again.
      if (stored === 'conflict') throw new FlowError('key_changed', 409, 'The key could not be created; try again');
      return { ...(await view(installationId)), key: publicBenchmarkKey(row), plaintext: minted.plaintext };
    },
    async revoke(caller: Caller, installationId: number, keyId: string) {
      await github.member(caller, installationId);
      if (!/^[0-9a-f]{16}$/.test(keyId) || !(await keys.remove(installationId, keyId))) throw new FlowError('not_found', 404, 'No such benchmark API key');
      return view(installationId);
    },
  };
}
export type BenchmarkKeyService = ReturnType<typeof createBenchmarkKeyService>;
