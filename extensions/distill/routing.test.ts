import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  cleanupDistillWorktrees,
  makeFakeUI,
  makeMockExtensionAPI,
  makeUICtx,
  retryRmSync,
  withNapkinOnPath,
} from "./_test-helpers";
import { resolveCacheRoot, resolveDistillErrorDir } from "./distill-workspace";
import distillExtension from "./index";

/**
 * Tests that verify Item 7 routing:
 *   - the interval timer set up by `session_start` calls `runAutoDistill`,
 *     which creates a git worktree under `$XDG_CACHE_HOME/napkin-distill/<hash>/`
 *   - the `/distill` command handler calls `runDistill`, which creates a
 *     worktree for git + enabled vaults or a tmp dir under `os.tmpdir()`
 *     otherwise
 *
 * We don't mock the `spawn` function itself \u2014 the wrapper scripts are
 * detached and clean up after themselves when pi isn't in PATH. Since
 * #173 the spawn is non-blocking: the test synchronously observes the
 * queued run-state request (the only artifact pi writes before spawn
 * returns), then waits for the detached run's outcome sidecar instead of
 * racing the transient mid-run worktree.
 *
 * `setInterval` is stubbed so we can capture the interval callback set up
 * by `session_start` and invoke it deterministically instead of waiting.
 */

/** Git vault fixture with distill.enabled=true. */
function createEnabledGitVault(intervalMinutes: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-vault-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "t@e",
  };
  const git = (args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf-8" });
  git(["init", "-q", "-b", "main"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@e"]);
  fs.writeFileSync(
    path.join(dir, "seed.md"),
    "---\ntitle: seed\n---\n# seed\n",
  );
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({
      // Sibling-layout declaration so napkin resolves contentPath=<dir>
      // (where `.git` and notes live). Without it, napkin >= 0.14 refuses
      // the vault (no `vault.root`).
      vault: { root: ".." },
      distill: { enabled: true, intervalMinutes, onShutdown: true },
    }),
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "seed"]);
  return dir;
}

/**
 * Non-git vault fixture with distill.enabled=true. Used to verify that
 * `/distill` falls back to the tmpdir path when the vault has no
 * `.git/`. Auto-distill's preflight short-circuits this case so it's
 * only exercised by manual `/distill`.
 */
function createEnabledNonGitVault(intervalMinutes: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-nongit-vault-"));
  fs.writeFileSync(
    path.join(dir, "seed.md"),
    "---\ntitle: seed\n---\n# seed\n",
  );
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({
      // Sibling-layout declaration so napkin resolves contentPath=<dir>.
      vault: { root: ".." },
      distill: { enabled: true, intervalMinutes, onShutdown: true },
    }),
  );
  // NOTE: no `git init` -- this is the git-less fallback case.
  return dir;
}

/**
 * Git vault fixture with distill.enabled=FALSE. Used to verify that
 * manual `/distill` refuses to use the worktree path (and its scaffolding
 * side effects) when the user has explicitly opted out of auto-distill.
 */
function createDisabledGitVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-disabled-vault-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "t@e",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "t@e",
  };
  const git = (args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf-8" });
  git(["init", "-q", "-b", "main"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "user.name", "t"]);
  git(["config", "user.email", "t@e"]);
  fs.writeFileSync(
    path.join(dir, "seed.md"),
    "---\ntitle: seed\n---\n# seed\n",
  );
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({
      vault: { root: ".." },
      // ENABLED=FALSE — user has explicitly opted out of auto-distill.
      distill: { enabled: false, intervalMinutes: 60, onShutdown: true },
    }),
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "seed"]);
  return dir;
}

/** Seed a real SessionManager at `dir` (needed because runAutoDistill forks it). */
function createSeededSession(dir: string): SessionManager {
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: "hello" });
  sm.appendMessage({ role: "assistant", content: "hi" });
  return sm;
}

// #173: the detached run is observable only through its filesystem
// signals, and the worktree exists only transiently mid-run (the helper
// builds it inside the wrapper's process, the trap removes it before
// exit) — so completion can no longer be pinned to the worktree path the
// way `waitForWrapperDone` did. The outcome sidecar is the run-finished
// signal: the wrapper writes one on every exit path (success-class
// `merged-content` / `merged-local` / `no-content` as well as
// `failed:*`), and the build helper writes `failed:workspace-build` when
// the workspace never materialises. Note "no-content" is a SUCCESS-class
// outcome here — the pi stub (`/usr/bin/true`) writes nothing, and an
// honest "nothing to distill" run is not a failure. Failures surface as
// `*.log` files, which `assertNoWrapperFailures` checks.
//
// After the outcome appears the wrapper is inside its EXIT trap tearing
// the worktree down (a few git invocations, hundreds of ms). For
// teardown safety (Flake A, issue #49 — afterEach's rmSync must not race
// a live wrapper holding the vault as cwd) the helper then waits for the
// wrapper pid recorded in the run-state file to actually exit, best-
// effort: the state file is the only place the pid survives worktree
// removal.
async function waitForOutcomeFile(
  vault: string,
  timeoutMs = 15_000,
): Promise<string[]> {
  const errorDir = resolveDistillErrorDir(vault);
  const start = Date.now();
  let outcomes: string[] = [];
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(errorDir)) {
      outcomes = fs.readdirSync(errorDir).filter((f) => f.endsWith(".outcome"));
      if (outcomes.length > 0) break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (outcomes.length === 0) {
    throw new Error(
      `No outcome sidecar appeared in ${errorDir} within ${timeoutMs}ms`,
    );
  }

  // Best-effort wrapper-exit wait: read the wrapper pid from any
  // run-state file in the cache root and wait for it to die so teardown
  // doesn't race the trap's final git operations. Skipped silently when
  // the state file or the pid is unreadable — afterEach's retryRmSync is
  // the backstop.
  const cacheRoot = resolveCacheRoot(vault);
  let wrapperPid: number | null = null;
  try {
    for (const name of fs.readdirSync(cacheRoot)) {
      if (!name.endsWith(".request.json")) continue;
      const raw = fs.readFileSync(path.join(cacheRoot, name), "utf-8");
      const pid = (JSON.parse(raw) as { wrapperPid?: unknown }).wrapperPid;
      if (typeof pid === "number" && pid > 0 && pid !== process.pid) {
        wrapperPid = pid;
        break;
      }
    }
  } catch {
    // no readable state file — skip the pid wait
  }
  if (wrapperPid !== null) {
    while (Date.now() - start < timeoutMs) {
      try {
        process.kill(wrapperPid, 0);
      } catch {
        break; // ESRCH — the wrapper has exited.
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return outcomes;
}

function assertNoWrapperFailures(vault: string): void {
  const errorDir = resolveDistillErrorDir(vault);
  if (!fs.existsSync(errorDir)) return;
  // Only `.log` files indicate fatal failures.
  // `findDistillErrorLogForBranch` matches the suffix
  // `-<branchShort>.log`, so sibling forensic logs with longer
  // suffixes (e.g. `.warning.log`) are naturally excluded.
  const entries = fs
    .readdirSync(errorDir)
    .filter((f) => f.endsWith(".log") && !f.endsWith(".warning.log"));
  if (entries.length === 0) return;
  // Failed: surface the log content for diagnosis.
  const samples = entries
    .slice(0, 3)
    .map((f) => {
      const full = path.join(errorDir, f);
      try {
        return `${f}:\n${fs.readFileSync(full, "utf-8")}`;
      } catch {
        return f;
      }
    })
    .join("\n---\n");
  throw new Error(
    `Wrapper produced ${entries.length} error log(s):\n${samples}`,
  );
}

describe("runAutoDistill vs runDistill routing (Item 7)", () => {
  let vault: string;
  let sm: SessionManager;
  let capturedInterval: (() => void) | null = null;
  let originalSetInterval: typeof setInterval;
  let xdgCacheDir: string;
  const _savedRecurse = process.env.NAPKIN_DISTILL_NO_RECURSE;
  const _savedXdgCache = process.env.XDG_CACHE_HOME;
  // Per-test TMPDIR redirect: `os.tmpdir()` is read live from $TMPDIR,
  // so redirecting it here isolates both the tests' `readdirSync(os.tmpdir())`
  // scans AND `spawnDistill`'s `mkdtempSync(os.tmpdir(), "napkin-distill-")`
  // (the tmpdir spawn path in index.ts) from sibling test files
  // running in parallel forks. Without this, parallel execution lets other
  // files' `napkin-distill-*` entries pollute these scans (false positives).
  const _savedTmpdir = process.env.TMPDIR;
  let tmpdirScratch: string;
  // POST-R6-CACHE: shim install requires napkin on PATH; CI runners don't
  // have a global install. Augment via the shared helper. (R7-CI-2.)
  let _napkinPath: { restore: () => void } | null = null;

  beforeEach(() => {
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    tmpdirScratch = fs.mkdtempSync(path.join(os.tmpdir(), "routing-tmpdir-"));
    process.env.TMPDIR = tmpdirScratch;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    _napkinPath = withNapkinOnPath();
    // R7-CI-2: stub pi with /usr/bin/true so the wrapper completes
    // quickly during routing tests. Without the stub the wrapper would
    // either spawn the real pi (slow, may hit auth/model errors and
    // write a forensic log) or fail on missing pi (also writes a log).
    // Routing tests assert on routing decisions, not pi behaviour.
    process.env.NAPKIN_DISTILL_PI_BIN = "true";
    vault = createEnabledGitVault(60);
    sm = createSeededSession(vault);

    // Stub `setInterval` to capture the interval callback set by
    // session_start. We route the countdown tick (1s) straight through so
    // it doesn't clutter the capture \u2014 only grab the first interval (which
    // is the distill timer at intervalMinutes*60000 ms). Restore in afterEach.
    originalSetInterval = globalThis.setInterval;
    capturedInterval = null;
    globalThis.setInterval = ((
      cb: () => void,
      ms: number,
      ...rest: unknown[]
    ) => {
      // Distill interval is intervalMinutes * 60_000 = 3,600,000 at minutes=60.
      // Countdown is 1000. Poll is 2000. Capture the first handle > 60_000
      // so we don't catch the status-bar ticker.
      if (ms > 10_000 && capturedInterval === null) {
        capturedInterval = cb;
        // Return a fake handle that clearInterval(null) won't choke on.
        return { unref: () => {}, ref: () => {} } as unknown as NodeJS.Timeout;
      }
      return originalSetInterval(cb, ms, ...rest);
    }) as typeof setInterval;
  });

  afterEach(() => {
    if (_savedRecurse !== undefined)
      process.env.NAPKIN_DISTILL_NO_RECURSE = _savedRecurse;
    else delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    delete process.env.NAPKIN_DISTILL_PI_BIN;
    globalThis.setInterval = originalSetInterval;
    _napkinPath?.restore();
    _napkinPath = null;
    // Best-effort cleanup of any dangling worktrees + branches the detached
    // wrapper may have left during the test window. Worktrees live under
    // the per-test XDG cache dir set in beforeEach. Kill the wrapper pid
    // first so its file handles release before the vault rmSync (see
    // cleanupDistillWorktrees in _test-helpers.ts).
    //
    // Flake A (issue #49): `cleanupDistillWorktrees` can only kill
    // wrappers whose worktree (and meta.json) still exists. When the test
    // already waited for the worktree to disappear, the wrapper is mid-
    // EXIT-trap: it has removed the worktree but still holds the vault as
    // cwd (`cd "$VAULT"` + `git -C <vault> prune` + `branch -D`) until it
    // exits. A bare `fs.rmSync` then races that window and fails with
    // ENOTEMPTY on macOS. `retryRmSync` covers it with a bounded retry.
    cleanupDistillWorktrees(vault);
    retryRmSync(vault);
    if (xdgCacheDir) retryRmSync(xdgCacheDir);
    if (_savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = _savedXdgCache;
    if (tmpdirScratch)
      fs.rmSync(tmpdirScratch, { recursive: true, force: true });
    if (_savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = _savedTmpdir;
  });

  /**
   * Build a minimal ExtensionContext-shaped object. session_start reads
   * sessionManager.getBranch + getSessionFile; interval callback uses
   * sessionManager.getSessionFile + cwd + ui.
   */
  // biome-ignore lint/suspicious/noExplicitAny: partial ExtensionContext
  function makeCtx(): any {
    return {
      cwd: vault,
      sessionManager: sm,
      hasUI: false,
      ui: null,
    };
  }

  test("interval callback creates a worktree (runAutoDistill path)", async () => {
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    expect(captured.handlers.session_start).toBeDefined();

    // Issue #100 arm gate: firing the captured auto interval requires an
    // interactive, persisted session — a hasUI=false ctx arms nothing now.
    const ctx = makeUICtx(sm, vault, makeFakeUI().ui);
    await captured.handlers.session_start({ reason: "new" }, ctx);
    expect(capturedInterval).not.toBeNull();

    const worktreesDir = resolveCacheRoot(vault);
    expect(
      fs.existsSync(worktreesDir) ? fs.readdirSync(worktreesDir).length : 0,
    ).toBe(0);

    // Invoke the interval callback \u2014 this is what the real setInterval would
    // call on tick. If wiring is correct, it routes to runAutoDistill.
    capturedInterval?.();

    // #173: the spawn no longer builds anything synchronously — the parent
    // only writes the run-state request (`<branch-suffix>.request.json`,
    // state "queued") under $XDG_CACHE_HOME/napkin-distill/<hash>/ and
    // spawns the detached wrapper; the worktree itself appears only
    // transiently mid-run inside the wrapper's build helper.
    expect(fs.existsSync(worktreesDir)).toBe(true);
    const entries = fs.readdirSync(worktreesDir);
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatch(/^[0-9a-f]{6}-\d+\.request\.json$/);

    // R7-CI-2: wait for the detached wrapper to finish and assert it
    // didn't write a forensic error log. With NAPKIN_DISTILL_NO_RECURSE
    // set on the spawned wrapper, pi inside the wrapper exits early
    // (no actual distillation), the wrapper proceeds through
    // git add/commit/merge with nothing to commit, and exits 0 — the
    // happy path the cleanup trap removes the worktree on. A wrapper-
    // side failure (missing napkin, broken shebang) lands an error log.
    // Completion is observed through the outcome sidecar (#173) — the pi
    // stub writes nothing, so the expected class is the success-class
    // "no-content", and the worktree exists only transiently mid-run.
    await waitForOutcomeFile(vault);
    assertNoWrapperFailures(vault);
  }, 20_000); // per-test timeout: waitForOutcomeFile waits for the outcome sidecar + wrapper pid exit (the Flake A phase-2 equivalent) — the default 5s budget is too tight under CI/loaded-runner conditions; 20s matches the R8-SC-7 / POST-CONV-5 precedent

  test("/distill on a git-backed vault creates a worktree (matches auto-distill)", async () => {
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    expect(captured.commands.distill).toBeDefined();

    const tmpBefore = new Set(
      fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("napkin-distill-")),
    );

    const ctx = makeCtx();
    await captured.commands.distill.handler("", ctx);

    // #173: same queued-request contract as the interval path — exactly
    // one `<branch-suffix>.request.json` in the cache root, no worktree.
    const worktreesDir = resolveCacheRoot(vault);
    expect(fs.existsSync(worktreesDir)).toBe(true);
    const entries = fs.readdirSync(worktreesDir);
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatch(/^[0-9a-f]{6}-\d+\.request\.json$/);

    // No tmp dir was created -- git available routes to worktree.
    const tmpAfter = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith("napkin-distill-"));
    const newTmpDirs = tmpAfter.filter((n) => !tmpBefore.has(n));
    expect(newTmpDirs.length).toBe(0);

    // R7-CI-2: same wrapper-outcome assertion as the auto-distill test.
    await waitForOutcomeFile(vault);
    assertNoWrapperFailures(vault);
  }, 20_000); // per-test timeout: see the interval-callback test above (outcome + wrapper-exit wait)

  test("/distill on a non-git vault falls back to tmp dir (tmpdir path)", async () => {
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    expect(captured.commands.distill).toBeDefined();

    const nonGitVault = createEnabledNonGitVault(60);
    const nonGitSm = createSeededSession(nonGitVault);
    const nonGitCtx = {
      cwd: nonGitVault,
      sessionManager: nonGitSm,
      hasUI: false,
      ui: null,
    };

    const tmpBefore = new Set(
      fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("napkin-distill-")),
    );

    // biome-ignore lint/suspicious/noExplicitAny: mock ctx
    await captured.commands.distill.handler("", nonGitCtx as any);

    // Tmpdir path: new tmp dir appeared.
    const tmpAfter = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith("napkin-distill-"));
    const newTmpDirs = tmpAfter.filter((n) => !tmpBefore.has(n));
    expect(newTmpDirs.length).toBe(1);

    // No worktree under the non-git vault.
    const worktreesDir = resolveCacheRoot(nonGitVault);
    expect(fs.existsSync(worktreesDir)).toBe(false);

    // Cleanup — the detached tmpdir child holds the vault as cwd until it
    // exits; bounded retry covers the ENOTEMPTY race (Flake A, #49).
    for (const d of newTmpDirs) {
      retryRmSync(path.join(os.tmpdir(), d));
    }
    retryRmSync(nonGitVault);
  });

  test("/distill on a git vault with distill.enabled=false falls back to tmp dir (no git side effects)", async () => {
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    expect(captured.commands.distill).toBeDefined();

    const disabledVault = createDisabledGitVault();
    const disabledSm = createSeededSession(disabledVault);
    const disabledCtx = {
      cwd: disabledVault,
      sessionManager: disabledSm,
      hasUI: false,
      ui: null,
    };

    // Snapshot .gitattributes BEFORE the call — the gate should prevent
    // the worktree path from writing the merge-driver rule to it.
    const gaBefore = fs.existsSync(path.join(disabledVault, ".gitattributes"))
      ? fs.readFileSync(path.join(disabledVault, ".gitattributes"), "utf-8")
      : null;

    const tmpBefore = new Set(
      fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith("napkin-distill-")),
    );

    // The detached tmpdir child removes its dir as soon as pi exits; with
    // the suite's `true` stub that raced this test's readdir and lost on a
    // busy runner. A stub that lingers keeps the dir for the assertion.
    const lingering = path.join(tmpdirScratch, "pi-lingers.sh");
    fs.writeFileSync(lingering, "#!/usr/bin/env bash\nsleep 5\n", {
      mode: 0o755,
    });
    process.env.NAPKIN_DISTILL_PI_BIN = lingering;

    // biome-ignore lint/suspicious/noExplicitAny: mock ctx
    await captured.commands.distill.handler("", disabledCtx as any);

    // Tmpdir path: new tmp dir appeared.
    const tmpAfter = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith("napkin-distill-"));
    const newTmpDirs = tmpAfter.filter((n) => !tmpBefore.has(n));
    expect(newTmpDirs.length).toBe(1);

    // No worktree under the disabled-auto-distill vault.
    const worktreesDir = resolveCacheRoot(disabledVault);
    expect(fs.existsSync(worktreesDir)).toBe(false);

    // No git side effects: .gitattributes unchanged (still null — the
    // worktree path would have written our merge-driver rule here).
    const gaAfter = fs.existsSync(path.join(disabledVault, ".gitattributes"))
      ? fs.readFileSync(path.join(disabledVault, ".gitattributes"), "utf-8")
      : null;
    expect(gaAfter).toBe(gaBefore);

    // Cleanup — detached tmpdir child may still hold the vault as cwd
    // (Flake A, #49): bounded retry instead of a bare rmSync.
    for (const d of newTmpDirs) {
      retryRmSync(path.join(os.tmpdir(), d));
    }
    retryRmSync(disabledVault);
  });
});

// ---------------------------------------------------------------------------
// R8-SC-7: failure-surfacing integration test for runDistillWith.
//
// Pins the wiring between the wrapper-side error log and the JS-side UI
// notify: when the wrapper writes a fatal-error log and exits, the
// poller's `checkFailure` probe finds it, the runner paints a failure
// status, calls `ui.notify("Distillation failed: see <path>", "error")`,
// and short-circuits BEFORE `onComplete` (so the per-completion overlap
// notice doesn't fire on a failed run).
//
// Trigger the wrapper failure with the NAPKIN_DISTILL_FORCE_CLEANUP hook
// (exit 1 from the documented post-shim-install point, writing a fatal
// error log and no outcome sidecar). The earlier revision relied on the
// wrapper's missing-napkin guard firing; the napkin-cli-available
// preflight now aborts the spawn before the wrapper starts, so a
// stripped PATH can no longer exercise this JS-side surfacing path.
// ---------------------------------------------------------------------------

describe("runDistillWith failure surfacing (R8-SC-7)", () => {
  let vault: string;
  let sm: SessionManager;
  let capturedInterval: (() => void) | null = null;
  let originalSetInterval: typeof setInterval;
  let xdgCacheDir: string;
  let savedRecurse: string | undefined;
  let savedXdgCache: string | undefined;
  let savedPath: string | undefined;
  let savedForceCleanup: string | undefined;

  beforeEach(() => {
    savedRecurse = process.env.NAPKIN_DISTILL_NO_RECURSE;
    savedXdgCache = process.env.XDG_CACHE_HOME;
    savedPath = process.env.PATH;
    savedForceCleanup = process.env.NAPKIN_DISTILL_FORCE_CLEANUP;
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "failsurface-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    // Ensure `napkin` resolves so the full-level health check passes and
    // the wrapper actually runs (node must resolve too — the CLI smoke
    // test shells out to it). The wrapper failure is injected below via
    // NAPKIN_DISTILL_FORCE_CLEANUP; `savedPath` restoration in afterEach
    // undoes the prepend.
    withNapkinOnPath();
    process.env.NAPKIN_DISTILL_FORCE_CLEANUP = "1";
    vault = createEnabledGitVault(60);
    sm = createSeededSession(vault);

    originalSetInterval = globalThis.setInterval;
    capturedInterval = null;
    globalThis.setInterval = ((
      cb: () => void,
      ms: number,
      ...rest: unknown[]
    ) => {
      if (ms > 10_000 && capturedInterval === null) {
        capturedInterval = cb;
        return { unref: () => {}, ref: () => {} } as unknown as NodeJS.Timeout;
      }
      return originalSetInterval(cb, ms, ...rest);
    }) as typeof setInterval;
  });

  afterEach(() => {
    if (savedRecurse !== undefined)
      process.env.NAPKIN_DISTILL_NO_RECURSE = savedRecurse;
    else delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedForceCleanup === undefined)
      delete process.env.NAPKIN_DISTILL_FORCE_CLEANUP;
    else process.env.NAPKIN_DISTILL_FORCE_CLEANUP = savedForceCleanup;
    globalThis.setInterval = originalSetInterval;
    const worktreesDir = resolveCacheRoot(vault);
    if (fs.existsSync(worktreesDir)) {
      for (const entry of fs.readdirSync(worktreesDir)) {
        spawnSync(
          "git",
          [
            "-C",
            vault,
            "worktree",
            "remove",
            "--force",
            path.join(worktreesDir, entry),
          ],
          { encoding: "utf-8" },
        );
      }
    }
    spawnSync("git", ["-C", vault, "worktree", "prune"], { encoding: "utf-8" });
    fs.rmSync(vault, { recursive: true, force: true });
    if (xdgCacheDir) fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdgCache;
  });

  test("wrapper writes error log → ui.notify('Distillation failed: see <path>', 'error') fires; onComplete does NOT", async () => {
    // Mock UI that captures notify calls. The shared helper preserves the
    // `{ msg, severity }` shape this suite asserts against.
    const { ui, notifyCalls, setStatusCalls } = makeFakeUI();

    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    expect(captured.handlers.session_start).toBeDefined();

    // biome-ignore lint/suspicious/noExplicitAny: partial ExtensionContext
    const ctx: any = {
      cwd: vault,
      sessionManager: sm,
      hasUI: true,
      ui,
    };
    await captured.handlers.session_start({ reason: "new" }, ctx);
    expect(capturedInterval).not.toBeNull();

    // Fire interval → spawn detached wrapper. The FORCE_CLEANUP hook set
    // in beforeEach makes the wrapper write its fatal-error log and exit
    // 1 without an outcome sidecar; the cleanup trap removes the worktree.
    capturedInterval?.();

    // Wait for the worktree directory to disappear AND for the JS-side
    // poller to have run at least once (poll interval is 2000ms in
    // production; in this test we'd have to advance fake timers, but
    // here we let real time elapse since the wrapper completes
    // quickly after the FORCE_CLEANUP hook fires).
    const worktreesDir = resolveCacheRoot(vault);
    const start = Date.now();
    // Cap the polling loop just under the vitest per-test deadline
    // (set on the test below). Anything longer is dead code — vitest would
    // kill the test before this loop noticed.
    const timeoutMs = 18_000;
    while (Date.now() - start < timeoutMs) {
      if (
        notifyCalls.some((c) => c.msg.startsWith("Distillation failed: see"))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    // The failure notify should have fired with the log path.
    const failureNotifies = notifyCalls.filter((c) =>
      c.msg.startsWith("Distillation failed: see"),
    );
    expect(failureNotifies.length).toBe(1);
    expect(failureNotifies[0].severity).toBe("error");
    expect(failureNotifies[0].msg).toMatch(/\.log$/);

    // No success notify ('Distillation complete') should have fired.
    const successNotifies = notifyCalls.filter((c) =>
      c.msg.startsWith("Distillation complete"),
    );
    expect(successNotifies.length).toBe(0);

    // Failure status painted.
    const failureStatuses = setStatusCalls.filter((c) =>
      c.content.includes("distill: failed"),
    );
    expect(failureStatuses.length).toBe(1);

    // Worktree directory cleaned up by the wrapper's trap. #173: the
    // cache root also holds the `<suffix>.request.json` run-state record
    // (terminal now — it outlives the worktree until the sweep's
    // terminal-record GC), so emptiness is pinned on the worktree-shaped
    // entries only.
    const leftoverWorktrees = fs.existsSync(worktreesDir)
      ? fs.readdirSync(worktreesDir).filter((n) => /^[0-9a-f]{6}-\d+$/.test(n))
      : [];
    expect(leftoverWorktrees).toEqual([]);
  }, 20_000); // vitest per-test timeout (default 5000ms is too tight given the 2s poll interval; 20s is comfortable headroom for slow CI runners under load)
});

// ---------------------------------------------------------------------------
// POST-CONV-5: outcome sidecar dispatch wiring.
//
// Pins the four-class warning UI dispatch: when the wrapper writes a
// `*.outcome` sidecar, runDistillWith reads its class and routes the
// notification to the correct severity per the locked notification
// severity contract:
//
//   merged-content   → info
//   merged-local     → warning  (local-only success)
//   no-content       → warning
//   failed:<reason>  → error
//   no sidecar       → warning  ("abnormal termination")
//
// Drives the wrapper through the worktree path with `pi` stubbed out via
// NAPKIN_DISTILL_PI_BIN=true (no actual pi spawn) and verifies the JS-
// side notify call. Test runs the integration end-to-end — unit-testing
// runDistillWith would require carving out new injection seams; the
// wrapper-stub approach is cleaner.
// ---------------------------------------------------------------------------

describe("runDistillWith outcome dispatch (POST-CONV-5)", () => {
  let vault: string;
  let sm: SessionManager;
  let capturedInterval: (() => void) | null = null;
  let originalSetInterval: typeof setInterval;
  let xdgCacheDir: string;
  let savedRecurse: string | undefined;
  let savedXdgCache: string | undefined;
  let _napkinPath: { restore: () => void } | null = null;

  beforeEach(() => {
    savedRecurse = process.env.NAPKIN_DISTILL_NO_RECURSE;
    savedXdgCache = process.env.XDG_CACHE_HOME;
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "outcome-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    _napkinPath = withNapkinOnPath();
    // pi stub: /usr/bin/true completes instantly with exit 0 + zero
    // output, so the wrapper's diff-since-startSha check will report
    // no-content unless the test pre-stages files into the worktree.
    process.env.NAPKIN_DISTILL_PI_BIN = "true";
    vault = createEnabledGitVault(60);
    sm = createSeededSession(vault);

    originalSetInterval = globalThis.setInterval;
    capturedInterval = null;
    globalThis.setInterval = ((
      cb: () => void,
      ms: number,
      ...rest: unknown[]
    ) => {
      if (ms > 10_000 && capturedInterval === null) {
        capturedInterval = cb;
        return { unref: () => {}, ref: () => {} } as unknown as NodeJS.Timeout;
      }
      return originalSetInterval(cb, ms, ...rest);
    }) as typeof setInterval;
  });

  afterEach(() => {
    if (savedRecurse !== undefined)
      process.env.NAPKIN_DISTILL_NO_RECURSE = savedRecurse;
    else delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    delete process.env.NAPKIN_DISTILL_PI_BIN;
    globalThis.setInterval = originalSetInterval;
    _napkinPath?.restore();
    _napkinPath = null;
    const worktreesDir = resolveCacheRoot(vault);
    if (fs.existsSync(worktreesDir)) {
      for (const entry of fs.readdirSync(worktreesDir)) {
        spawnSync(
          "git",
          [
            "-C",
            vault,
            "worktree",
            "remove",
            "--force",
            path.join(worktreesDir, entry),
          ],
          { encoding: "utf-8" },
        );
      }
    }
    spawnSync("git", ["-C", vault, "worktree", "prune"], { encoding: "utf-8" });
    fs.rmSync(vault, { recursive: true, force: true });
    if (xdgCacheDir) fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdgCache;
  });

  /**
   * Runs the interval callback (which spawns the detached wrapper) and
   * waits up to `timeoutMs` for `notifyCalls` to receive any entry whose
   * `msg` matches `predicate`. Returns once matched or rejects on
   * timeout. Mirrors the polling pattern from the R8-SC-7 test.
   */
  async function waitForNotify(
    notifyCalls: { msg: string; severity: string }[],
    predicate: (msg: string) => boolean,
    timeoutMs = 18_000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (notifyCalls.some((c) => predicate(c.msg))) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  test("no-content outcome → warning notify", async () => {
    // pi stub is /usr/bin/true — no content produced. Wrapper writes
    // outcome=no-content; JS poller surfaces as warn.
    const { ui, notifyCalls, setStatusCalls } = makeFakeUI();
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);

    // biome-ignore lint/suspicious/noExplicitAny: partial ExtensionContext
    const ctx: any = { cwd: vault, sessionManager: sm, hasUI: true, ui };
    await captured.handlers.session_start({ reason: "new" }, ctx);
    expect(capturedInterval).not.toBeNull();

    capturedInterval?.();
    await waitForNotify(notifyCalls, (m) =>
      m.startsWith("Distillation ran but saved no content"),
    );

    const warnNotifies = notifyCalls.filter((c) =>
      c.msg.startsWith("Distillation ran but saved no content"),
    );
    expect(warnNotifies).toHaveLength(1);
    expect(warnNotifies[0].severity).toBe("warning");

    // Status reflects the no-content state (not 'completed').
    const noContentStatuses = setStatusCalls.filter((c) =>
      c.content.includes("no content"),
    );
    expect(noContentStatuses.length).toBeGreaterThan(0);

    // Outcome sidecar exists with class=no-content.
    const errorDir = resolveDistillErrorDir(vault);
    const outcomes = fs.existsSync(errorDir)
      ? fs.readdirSync(errorDir).filter((f) => f.endsWith(".outcome"))
      : [];
    expect(outcomes).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(errorDir, outcomes[0]), "utf-8").trim(),
    ).toBe("no-content");
  }, 20_000);
});
