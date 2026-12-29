import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Mirror the old `bun test` discovery surface: every *.test.ts under
    // extensions/, scripts/, shared/ and durable/. tsx resolves extensionless
    // TS imports.
    include: [
      "extensions/**/*.test.ts",
      "scripts/**/*.test.ts",
      "shared/**/*.test.ts",
      "durable/**/*.test.ts",
      "roam/**/*.test.ts",
    ],
    // Default pool (forks) runs each test file in its own process in
    // parallel. Tests that scan `os.tmpdir()` for `napkin-distill-*`
    // entries (routing.test.ts, health-check-wiring.test.ts) redirect
    // `TMPDIR` per-test in beforeEach, isolating them from sibling files'
    // entries. Tests within a file still run sequentially by default.
    // Tests that need more (the polling / wrapper-invariant suites) pass
    // an explicit positional timeout to `test()`/`it()`, which vitest
    // honors identically.
    testTimeout: 5_000,
    // Issue #196: every test file runs with its own `XDG_CACHE_HOME` (a temp
    // dir) and fails if it writes to the developer's real
    // `~/.cache/napkin-distill`. Files that pin their own temp cache root
    // still win; this is the floor that keeps a forgotten one sandboxed.
    // An automatic distill is due at once instead of after the quiet time
    // (shared/distill/when.ts has its own tests for that).
    env: { NAPKIN_DISTILL_QUIET_MS: "0" },
    setupFiles: [
      "scripts/test-setup/isolated-cache-root.ts",
      "scripts/test-setup/trusted-temp.ts",
    ],
  },
});
