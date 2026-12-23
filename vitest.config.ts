import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts', 'deploy/**/test/**/*.test.mjs'],
    environment: 'node',
    // CI's Windows runners open state databases and start processes several times slower, so tests that
    // take a second elsewhere pass vitest's 5 s default there. A test's own timeout still wins.
    testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
    setupFiles: ['test/setup-env.ts'],
    // node:sqlite is a builtin; keep vitest from trying to bundle it.
    server: { deps: { external: [/^node:/] } },
  },
});
