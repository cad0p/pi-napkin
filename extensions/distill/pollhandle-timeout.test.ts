/**
 * G8 — exercise the pollHandle timeout branch in `runDistillWith`.
 *
 * Background. When auto-distill spawns a worktree, we start a 2-second
 * poll loop (`pollHandle = setInterval(...)`) that watches for the
 * detached wrapper to clean up its worktree. If the run takes longer than
 * `getMaxDistillDurationMs()` (10 minutes in prod), we stop watching:
 * clear the timer, reset `isRunning`, and paint a "timed out" status.
 * Since #173 the poller deliberately does NOT delete the worktree — the
 * run is detached and may still be alive, and its workspace is the only
 * copy of its output; the wrapper's own timeout(1) ends the agent and the
 * sweep reclaims what is left. Before this test, that branch was
 * unreached by the suite — a production regression would go unseen until
 * a real 10-minute hang, which is exactly the kind of tail event we care
 * about.
 *
 * Approach. We wire `distill.maxDurationMinutes` in the vault's
 * `.napkin/config.json` (production reads this via
 * `getMaxDistillDurationMs(config)`) to shrink the timeout to a few
 * milliseconds, capture the pollHandle callback via a `setInterval`
 * stub, then fire it twice: once to observe a still-in-flight state,
 * then once past the shrunk timeout boundary to trip the timeout
 * branch.
 *
 * Because the detached wrapper is real, the worktree directory exists
 * on disk between spawn and wrapper-cleanup. We bypass that by letting
 * the strategy's cleanup function remove the target synchronously so
 * `fs.existsSync(target)` returns false on the timeout poll tick — the
 * actual production path also calls cleanup on timeout, so the timing
 * is representative.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  cleanupDistillWorktrees,
  makeFakeUI,
  makeUICtx,
  withNapkinOnPath,
} from "./_test-helpers";
import { resolveCacheRoot } from "./distill-workspace";
import distillExtension, { AUTO_DISTILL_TICK_MS } from "./index";

interface CapturedAPI {
  // biome-ignore lint/suspicious/noExplicitAny: opaque handlers
  handlers: Record<string, (event: any, ctx: any) => Promise<void> | void>;
  commands: Record<
    string,
    // biome-ignore lint/suspicious/noExplicitAny: opaque handlers
    { handler: (args: string, ctx: any) => Promise<void> | void }
  >;
}

function makeMockAPI(): { api: unknown; captured: CapturedAPI } {
  const captured: CapturedAPI = { handlers: {}, commands: {} };
  const api = {
    // biome-ignore lint/suspicious/noExplicitAny: loose pi shape
    on(event: string, handler: any) {
      captured.handlers[event] = handler;
    },
    // biome-ignore lint/suspicious/noExplicitAny: loose pi shape
    registerCommand(name: string, opts: any) {
      captured.commands[name] = opts;
    },
    registerTool() {},
    registerShortcut() {},
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    registerMessageRenderer() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    setSessionName() {},
    getSessionName() {
      return undefined;
    },
    setLabel() {},
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    getActiveTools() {
      return [];
    },
    getAllTools() {
      return [];
    },
    setActiveTools() {},
  };
  return { api, captured };
}

/** Mirror `createVault` from shutdown-handler.test.ts (distill config, git). */
function createVault(
  intervalMinutes: number,
  maxDurationMinutes?: number,
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g8-vault-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@e",
  };
  const git = (args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf-8" });
  git(["init", "-q", "-b", "main"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@e"]);
  fs.writeFileSync(path.join(dir, "seed.md"), "# seed\n");
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  // biome-ignore lint/suspicious/noExplicitAny: dynamic config
  const distill: Record<string, any> = {
    enabled: true,
    onShutdown: true,
    intervalMinutes,
  };
  if (maxDurationMinutes !== undefined) {
    distill.maxDurationMinutes = maxDurationMinutes;
  }
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({
      // Sibling-layout declaration so napkin resolves contentPath=<dir>
      // (where `.git` and notes live).
      vault: { root: ".." },
      distill,
    }),
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "seed"]);
  return dir;
}

function countWorktrees(vault: string): number {
  const d = resolveCacheRoot(vault);
  if (!fs.existsSync(d)) return 0;
  // #173: the cache root also holds `<suffix>.request.json` run-state
  // records alongside the worktree directories — count only the
  // worktree-shaped entries (the bare `<hex>-<epoch>` branch suffix).
  return fs.readdirSync(d).filter((n) => /^[0-9a-f]{6}-\d+$/.test(n)).length;
}

/** Count the queued/in-flight run-state request files in the cache root. */
function countRequestFiles(vault: string): number {
  const d = resolveCacheRoot(vault);
  if (!fs.existsSync(d)) return 0;
  return fs.readdirSync(d).filter((n) => n.endsWith(".request.json")).length;
}

/**
 * Wait for the detached build helper + wrapper (issue #173) to finish
 * building the workspace AND halt at the NAPKIN_DISTILL_HALT_AFTER_META
 * test hook. Deterministic signal: the worktree's meta.json exists and
 * the wrapper pid it records is dead — the helper writes meta.json with
 * the wrapper shell's pid while the wrapper is still alive, so a dead
 * pid means the wrapper exited (at the halt hook, which clears the EXIT
 * trap and leaves the worktree on disk for the test to observe).
 *
 * Throws after `timeoutMs` so a genuinely broken build surfaces as a
 * test failure instead of a silent hang.
 */
async function waitForHaltedBuild(
  vault: string,
  timeoutMs = 15_000,
): Promise<void> {
  const cacheRoot = resolveCacheRoot(vault);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(cacheRoot)) {
      for (const entry of fs.readdirSync(cacheRoot)) {
        if (!/^[0-9a-f]{6}-\d+$/.test(entry)) continue;
        const metaPath = path.join(
          cacheRoot,
          entry,
          NAPKIN_MARKER,
          "distill",
          "meta.json",
        );
        try {
          if (!fs.existsSync(metaPath)) continue;
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as {
            pid?: number;
          };
          if (typeof meta.pid !== "number" || meta.pid <= 0) continue;
          try {
            process.kill(meta.pid, 0);
            // Wrapper still alive — keep waiting.
          } catch {
            return; // ESRCH — wrapper exited at the halt hook.
          }
        } catch {
          // meta.json mid-write — retry next tick.
        }
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `build helper/wrapper did not reach the HALT_AFTER_META hook within ${timeoutMs}ms`,
  );
}

describe("runDistillWith pollHandle timeout (G8)", () => {
  let vault: string;
  let originalSetInterval: typeof setInterval;
  let xdgCacheDir: string;

  const _savedRecurse = process.env.NAPKIN_DISTILL_NO_RECURSE;
  const _savedXdgCache = process.env.XDG_CACHE_HOME;
  const _savedGitEnv = {
    authorName: process.env.GIT_AUTHOR_NAME,
    authorEmail: process.env.GIT_AUTHOR_EMAIL,
    committerName: process.env.GIT_COMMITTER_NAME,
    committerEmail: process.env.GIT_COMMITTER_EMAIL,
  };

  /**
   * PATH augmentation restoring `napkin` for the full-level health check.
   * CI runs `./node_modules/.bin/vitest` directly (no pnpm PATH
   * augmentation), so the suite must add node_modules/.bin itself.
   */
  let _napkinPath: { restore: () => void } | null = null;

  /**
   * Every `setInterval(cb, ms)` call made during extension registration +
   * session_start + runAutoDistill lands here. The auto-distill tick has
   * `ms === AUTO_DISTILL_TICK_MS`, the pollHandle has `ms === 2000`.
   */
  let capturedIntervals: Array<{ cb: () => void; ms: number }> = [];

  beforeEach(() => {
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "poll-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    process.env.GIT_AUTHOR_NAME = "Napkin CI";
    process.env.GIT_AUTHOR_EMAIL = "ci@napkin.test";
    process.env.GIT_COMMITTER_NAME = "Napkin CI";
    process.env.GIT_COMMITTER_EMAIL = "ci@napkin.test";
    // Make the spawned wrapper halt right after the meta.json pid
    // rewrite (clears the EXIT trap, exits 0). This keeps the worktree
    // directory on disk — exactly what the timeout branch needs to
    // exercise: the JS-side `pollInterval` sees `target` (the worktree)
    // still present until the timeout fires, then `spawnCleanup`
    // removes it. Without HALT_AFTER_META the real wrapper would race
    // with the test's clock (e.g. the POST-R6-CACHE `napkin --version`
    // smoke test alone is ~155ms vs the test's 100ms timeout window),
    // leading to a half-cleaned worktree the next auto-tick can't
    // overwrite cleanly. The full-level health check still probes
    // `napkin` BEFORE the spawn, so PATH must resolve it even with
    // HALT_AFTER_META set (CI runs vitest without pnpm's PATH
    // augmentation).
    process.env.NAPKIN_DISTILL_HALT_AFTER_META = "1";
    _napkinPath = withNapkinOnPath();

    capturedIntervals = [];
    originalSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((
      cb: () => void,
      ms: number,
      ..._rest: unknown[]
    ) => {
      capturedIntervals.push({ cb, ms });
      return {
        unref: () => {},
        ref: () => {},
      } as unknown as NodeJS.Timeout;
    }) as typeof setInterval;
  });

  afterEach(() => {
    if (_savedRecurse !== undefined)
      process.env.NAPKIN_DISTILL_NO_RECURSE = _savedRecurse;
    else delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    delete process.env.NAPKIN_DISTILL_HALT_AFTER_META;
    for (const [key, val] of [
      ["GIT_AUTHOR_NAME", _savedGitEnv.authorName],
      ["GIT_AUTHOR_EMAIL", _savedGitEnv.authorEmail],
      ["GIT_COMMITTER_NAME", _savedGitEnv.committerName],
      ["GIT_COMMITTER_EMAIL", _savedGitEnv.committerEmail],
    ] as const) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    globalThis.setInterval = originalSetInterval;
    _napkinPath?.restore();
    _napkinPath = null;
    if (vault) {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
    if (xdgCacheDir) fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (_savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = _savedXdgCache;
  });

  test("a session at work is saved after intervalMinutes, between two turns", async () => {
    vault = createVault(/* intervalMinutes */ 30);
    const sm = SessionManager.create(vault, vault);
    sm.appendMessage({ role: "user", content: "hello" });
    sm.appendMessage({ role: "assistant", content: "hi" });
    const { api, captured } = makeMockAPI();
    distillExtension(api as never);
    const ctx = {
      ...makeUICtx(sm, vault, makeFakeUI().ui),
      isIdle: () => false,
    };
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      await captured.handlers.session_start({ reason: "new" }, ctx);
      const tick = capturedIntervals.find((i) => i.ms === AUTO_DISTILL_TICK_MS);
      captured.handlers.turn_start({}, ctx);
      clock.mockReturnValue(start + 29 * 60_000);
      captured.handlers.turn_end({}, ctx);
      expect(countRequestFiles(vault)).toBe(0);
      captured.handlers.turn_start({}, ctx);
      // Due by now, but a tool call is running: the timer leaves it alone.
      clock.mockReturnValue(start + 31 * 60_000);
      tick?.cb();
      expect(countRequestFiles(vault)).toBe(0);
      captured.handlers.turn_end({}, ctx);
      expect(countRequestFiles(vault)).toBe(1);
    } finally {
      clock.mockRestore();
    }
    await waitForHaltedBuild(vault);
  });

  test("timeout branch: leaves the live worktree alone, resets isRunning, allows next distill", async () => {
    // Shrink the production 10-minute cap to ~100 ms (1/600 of a minute)
    // via the vault config so we can tick past it without real-time
    // delay. Production reads this via `getMaxDistillDurationMs(config)`.
    vault = createVault(
      /* intervalMinutes */ 1,
      /* maxDurationMinutes */ 100 / 60_000,
    );
    // No least time between two runs: this test spawns two.
    fs.mkdirSync(path.join(vault, ".pi"));
    fs.writeFileSync(
      path.join(vault, ".pi", "background-work.json"),
      '{"maxBackgroundWait":0.0001}',
    );
    // The parent's pre-agent watchdog is derived from the helper's own queue
    // bound plus the whole agent budget (PR #185 review, F4). Pin both to
    // zero here so the 100 ms budget below is what fires, not a real wait.
    process.env.NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS = "0";
    process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS = "0";
    const sm = SessionManager.create(vault, vault);
    sm.appendMessage({ role: "user", content: "hello" });
    sm.appendMessage({ role: "assistant", content: "hi" });

    const { api, captured } = makeMockAPI();
    distillExtension(api as never);
    // Issue #100 arm gate: interval-arming requires an interactive session
    // with a persisted session file, so fire the captured auto interval from
    // a UI ctx (a fake UI is enough).
    const ctx = makeUICtx(sm, vault, makeFakeUI().ui);
    await captured.handlers.session_start({ reason: "new" }, ctx);

    // Fire the auto-distill tick → writes the run-state request and
    // spawns the detached wrapper (which registers pollHandle).
    const autoInterval = capturedIntervals.find(
      (i) => i.ms === AUTO_DISTILL_TICK_MS,
    );
    expect(autoInterval).toBeDefined();
    // biome-ignore lint/style/noNonNullAssertion: verified above
    autoInterval!.cb();
    // #173: the spawn is non-blocking — the only synchronous artifact is
    // the queued run-state request file. The worktree is built later by
    // the detached helper inside the wrapper's process.
    expect(countRequestFiles(vault)).toBe(1);
    expect(countWorktrees(vault)).toBe(0);

    // The 2-second poll loop starts immediately after spawn. It's the
    // LAST captured interval with ms === 2000.
    const pollInterval = [...capturedIntervals]
      .reverse()
      .find((i) => i.ms === 2000);
    expect(pollInterval).toBeDefined();

    // Wait for the detached build to finish and the wrapper to halt at
    // the HALT_AFTER_META hook: the worktree then exists on disk and the
    // wrapper is no longer running — the deterministic mid-run state the
    // timeout branch needs (pre-#173 the worktree existed synchronously
    // at spawn time; the build now happens in the wrapper's own process).
    // Without this wait the poll ticks below race the helper's
    // `git worktree add`, and the timeout cleanup would race a
    // half-built checkout.
    await waitForHaltedBuild(vault);
    expect(countWorktrees(vault)).toBe(1);

    // Tick #1: target still exists, no timeout yet — poll callback paints
    // status and returns (observable via the elapsed-seconds math not
    // throwing).
    // biome-ignore lint/style/noNonNullAssertion: verified above
    pollInterval!.cb();

    // Wait out the 100 ms override so the next poll tick sees
    // Date.now() - startTime > getMaxDistillDurationMs().
    await new Promise((r) => setTimeout(r, 300));

    // Tick #2: timeout branch fires. isRunning flips back to false and the
    // status bar reports the timeout — but the worktree is NOT removed.
    // #173: the run is detached and may still be alive (a long agent task
    // is exactly what a short budget looks like), so destroying the
    // workspace here would delete the only copy of its output. The
    // wrapper's own timeout(1) ends the agent and the sweep reclaims the
    // finished worktree; pi never deletes a live run's workspace.
    // biome-ignore lint/style/noNonNullAssertion: verified above
    pollInterval!.cb();

    expect(countWorktrees(vault)).toBe(1);

    // After timeout, isRunning should be reset so a subsequent auto-tick
    // can spawn a fresh distill. Fire the auto-interval again and assert
    // a NEW run-state request appears (the spawn contract post-#173 —
    // the first request file is never removed by the timeout cleanup,
    // so two files means the second spawn went ahead).
    //
    // The session gets a new assistant message first: the claim skip
    // (r3 §9 Q6 (e)) deliberately suppresses a second run whose session has
    // no entry after the last claim, and this test is about isRunning, not
    // about the skip.
    sm.appendMessage({ role: "assistant", content: "after the timeout" });
    // biome-ignore lint/style/noNonNullAssertion: verified above
    autoInterval!.cb();
    expect(countRequestFiles(vault)).toBe(2);

    // Teardown determinism: the second distill's wrapper is mid-build
    // right now. Wait for it to reach the same halt hook so afterEach's
    // cleanupDistillWorktrees removes a fully-built worktree instead of
    // racing the helper's checkout (and so the helper never writes its
    // forensic artifacts into an already-deleted vault).
    await waitForHaltedBuild(vault);
    delete process.env.NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS;
    delete process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS;
  }, 30_000); // two sequential detached workspace builds (~2-4 s each) blow past the 5 s default; 30 s matches the routing-test precedent for wrapper-driving tests

  test("no config → production default is 10 minutes", async () => {
    // Sanity check: `config.maxDurationMinutes` is the only knob. With
    // it unset (or absent from DistillConfig), the function returns the
    // production value.
    const { getMaxDistillDurationMs, DEFAULT_DISTILL } = await import(
      "./index"
    );
    expect(getMaxDistillDurationMs()).toBe(10 * 60 * 1000);
    expect(getMaxDistillDurationMs(DEFAULT_DISTILL)).toBe(10 * 60 * 1000);
  });

  test("non-numeric / undefined maxDurationMinutes → falls back to default", async () => {
    const { getMaxDistillDurationMs, DEFAULT_DISTILL } = await import(
      "./index"
    );
    expect(
      getMaxDistillDurationMs({
        ...DEFAULT_DISTILL,
        maxDurationMinutes: Number.NaN,
      }),
    ).toBe(10 * 60 * 1000);
    expect(
      getMaxDistillDurationMs({
        ...DEFAULT_DISTILL,
        maxDurationMinutes: Number.POSITIVE_INFINITY,
      }),
    ).toBe(10 * 60 * 1000);
    expect(
      getMaxDistillDurationMs({
        ...DEFAULT_DISTILL,
        maxDurationMinutes: undefined,
      }),
    ).toBe(10 * 60 * 1000);
  });

  test("zero / negative maxDurationMinutes → falls back to default (prevents instant timeout)", async () => {
    const { getMaxDistillDurationMs, DEFAULT_DISTILL } = await import(
      "./index"
    );
    expect(
      getMaxDistillDurationMs({ ...DEFAULT_DISTILL, maxDurationMinutes: 0 }),
    ).toBe(10 * 60 * 1000);
    expect(
      getMaxDistillDurationMs({
        ...DEFAULT_DISTILL,
        maxDurationMinutes: -100,
      }),
    ).toBe(10 * 60 * 1000);
  });

  test("positive finite maxDurationMinutes → returns ms equivalent", async () => {
    const { getMaxDistillDurationMs, DEFAULT_DISTILL } = await import(
      "./index"
    );
    expect(
      getMaxDistillDurationMs({ ...DEFAULT_DISTILL, maxDurationMinutes: 5 }),
    ).toBe(5 * 60 * 1000);
    // Sub-minute value (tests use tiny fractions to exercise timeout).
    expect(
      getMaxDistillDurationMs({
        ...DEFAULT_DISTILL,
        maxDurationMinutes: 100 / 60_000,
      }),
    ).toBeCloseTo(100, 0);
  });
});

describe("the pre-agent watchdog covers the helper's legal window (round 2, R2-F2)", () => {
  test("the budget is at least the queue wait bound plus the agent budget", async () => {
    const {
      preRunBudgetMs,
      getMaxDistillDurationMs,
      getMaxDistillDurationSecs,
      DEFAULT_DISTILL,
    } = await import("./index");
    const { queueTimeoutFor } = await import("./distill-queue");
    // Both sides read the same env hooks, so a leaked override cancels out.
    for (const maxDurationMinutes of [10, 1, 0.5, 60]) {
      const config = { ...DEFAULT_DISTILL, maxDurationMinutes };
      const legalWindow =
        queueTimeoutFor(getMaxDistillDurationSecs(config)) +
        getMaxDistillDurationMs(config);
      expect(preRunBudgetMs(config)).toBeGreaterThanOrEqual(legalWindow);
      // ...and the slack is the named build/land grace, not a second
      // budget: the old "budget + 5 minutes" margin fails the bound above.
      expect(preRunBudgetMs(config) - legalWindow).toBeLessThanOrEqual(
        5 * 60 * 1000,
      );
    }
  });

  test("a grace of zero still leaves the whole legal window, never less", async () => {
    const { preRunBudgetMs, DEFAULT_DISTILL } = await import("./index");
    const { queueTimeoutFor } = await import("./distill-queue");
    const { getMaxDistillDurationMs, getMaxDistillDurationSecs } = await import(
      "./index"
    );
    const saved = process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS;
    process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS = "0";
    try {
      const config = { ...DEFAULT_DISTILL, maxDurationMinutes: 10 };
      expect(preRunBudgetMs(config)).toBe(
        queueTimeoutFor(getMaxDistillDurationSecs(config)) +
          getMaxDistillDurationMs(config),
      );
    } finally {
      if (saved === undefined) {
        delete process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS;
      } else {
        process.env.NAPKIN_DISTILL_PRE_RUN_GRACE_MS = saved;
      }
    }
  });
});
