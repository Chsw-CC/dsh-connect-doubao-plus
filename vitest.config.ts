import { defineConfig } from 'vitest/config'

// Scope the suite to this plugin's own tests. Without an explicit include,
// vitest walks the whole tree and picks up the locally cloned marketplace
// repo (awesome-dsh-plugin/, gitignored) whose node:test scripts and missing
// js-yaml dependency are not ours to run — they failed the release gate.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // These tests exercise real DPAPI/AES round-trips and local HTTP sockets;
    // they routinely take over five seconds each when files run concurrently
    // on a busy Windows host. Keep a bounded timeout without reporting a slow
    // machine as a broken plugin.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Isolate the persisted risk-control circuit and throttle from the real
    // account; see tests/setup-env.ts for why.
    setupFiles: ['tests/setup-env.ts'],
    exclude: ['**/node_modules/**', '**/lib/**', 'awesome-dsh-plugin/**', '.pr/**'],
  },
})
