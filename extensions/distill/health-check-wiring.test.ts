import type { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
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
  retryRmSync,
  withNapkinOnPath,
  withoutNapkinOnPath,
} from "./_test-helpers";
import {
  readRunState,
  resolveCacheRoot,
  resolveDistillErrorDir,
  runStatePath,
  spawnDistillInWorktree,
} from "./distill-workspace";
import distillExtension from "./index";

/**
 * Wiring tests for the distill vault health check (rewritten for #173).
 *
 * Pre-#173 the FULL health check ran synchronously in pi's process at
 * every spawn entry point (interval tick, manual `/distill`,
 * session_shutdown), painting error/info notifies and aborting the spawn
 * on error findings. Since #173 that work lives in the detached build
 * helper (`create-workspace.ts`, run by the wrapper in `--request` mode):
 * pi only writes the run-state request and spawns the wrapper, so a
 * broken vault no longer produces a synchronous notify at all — the
 * failure surfaces asynchronously through the forensic channels (outcome
 * sidecar + error log + failures.log ledger), exactly like a wrapper
 * failure.
 *
 * This file pins the contract at the level where it now lives:
 *
 *   1. build level — the helper is driven as a child process (tsx running
 *      the TypeScript source) against a real run-state request written by
 *      `spawnDistillInWorktree` with a mocked spawn. In-process driving
 *      is impossible: `failBuild` ends in `process.exit(1)`.
 *   2. parent level — one test that the extension tick on a broken vault
 *      neither aborts nor notifies, and that the failure then surfaces
 *      asynchronously through the outcome sidecar.
 *   3. session_start level — the FAST-level wiring (surfaceHealthFindings
 *      at session start, LLM-visible setup notice, suppression) is
 *      unchanged by #173; those tests are kept verbatim in spirit.
 */

const SUFFICIENTLY_LARGE_INTERVAL_MS = 10_000;

const TSX_BIN = path.resolve(
  __dirname,
  "..",
  "..",
  "node_modules",
  ".bin",
  "tsx",
);
const HELPER_TS = path.resolve(__dirname, "create-workspace.ts");

/**
 * Build a subdir-layout vault with `distill.enabled=true` and an initial
 * commit. The vault is a real git repo; the `.napkin/config.json` is
 * the napkin source-of-truth that `loadVaultConfig` reads, and the
 * health check on top of it enforces the layout + managed-block + git
 * invariants.
 */
function createSubdirVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "health-wiring-vault-"));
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
      distill: { enabled: true, intervalMinutes: 60, onShutdown: true },
    }),
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "seed"]);
  return dir;
}

/**
 * Build a subdir-layout vault with `distill.enabled=true` but with
 * `.napkin/config.json` deliberately untracked. Mirrors the Issue #14
 * scenario: the user has a git repo and ran `napkin init`, but never
 * `git add`-ed the config file.
 */
function createSubdirVaultWithUntrackedConfig(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "health-untracked-"));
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
  git(["add", "seed.md"]);
  git(["commit", "-q", "-m", "seed"]);
  // Write config AFTER the seed commit so it stays untracked.
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({
      vault: { root: ".." },
      distill: { enabled: true, intervalMinutes: 60, onShutdown: true },
    }),
  );
  return dir;
}

function createSession(dir: string): SessionManager {
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage({ role: "user", content: "hello" });
  sm.appendMessage({ role: "assistant", content: "hi" });
  return sm;
}

/** Spawn-shaped fake that never starts a process (spawn-capture seam). */
function makeNoopSpawnFn(): typeof spawn {
  return (() => {
    const emitter = new EventEmitter() as EventEmitter & {
      unref: () => void;
      pid: number;
    };
    emitter.unref = () => {};
    emitter.pid = 12345;
    setImmediate(() => emitter.emit("exit", 0, null));
    return emitter;
  }) as unknown as typeof spawn;
}

/**
 * Write a real run-state request for `vault` via `spawnDistillInWorktree`
 * with the spawn mocked out — the schema owner writes the record, so the
 * tests never hand-duplicate it. Returns the deterministic paths the
 * detached build will materialise.
 */
/** The last entry id of a session file (what the parent passes as the boundary). */
function lastSessionEntryId(sessionFile: string): string {
  const ids = fs
    .readFileSync(sessionFile, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type?: string; id?: string })
    .filter((entry) => entry.type !== "session" && typeof entry.id === "string")
    .map((entry) => entry.id as string);
  return ids[ids.length - 1];
}

function queueDistillRequest(
  vault: string,
  sessionFile: string,
  parentCwd: string,
): {
  stateFile: string;
  branchName: string;
  worktreePath: string;
} {
  const result = spawnDistillInWorktree({
    vault,
    sessionFile,
    parentCwd,
    maxDurationSecs: 600,
    spawnFn: makeNoopSpawnFn(),
    // Production always names the boundary; an ops run without one is
    // refused (adversarial F5).
    throughEntryId: lastSessionEntryId(sessionFile),
  });
  return {
    stateFile: runStatePath(
      resolveCacheRoot(vault),
      result.workspace.branchName,
    ),
    branchName: result.workspace.branchName,
    worktreePath: result.workspace.worktreePath,
  };
}

/**
 * Run the build helper as a child process against the given run-state
 * file — exactly how the wrapper invokes it in `--request` mode, modulo
 * the runtime (the tests drive the TS source through tsx so they always
 * exercise current source, not a potentially stale bundle).
 * `NAPKIN_DISTILL_WRAPPER_PID` is set explicitly so meta.json's liveness
 * token is under the test's control.
 */
function runBuildHelper(
  stateFile: string,
  opts: { wrapperPid?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(TSX_BIN, [HELPER_TS, stateFile], {
    encoding: "utf-8",
    timeout: 120_000,
    env: {
      ...process.env,
      NAPKIN_DISTILL_WRAPPER_PID: String(opts.wrapperPid ?? 424_242),
    },
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

/**
 * Assertions shared by every build-failure case: the helper exits 1, the
 * run-state transitions to failed with the workspace-build terminal
 * class, the outcome sidecar + forensic log + failures.log ledger line
 * all land in the vault's error dir, and no worktree or branch survives
 * (the helper rolls the partial workspace back).
 */
function expectBuildFailure(
  r: { status: number | null },
  vault: string,
  req: { stateFile: string; branchName: string; worktreePath: string },
): void {
  expect(r.status).toBe(1);

  const state = readRunState(req.stateFile);
  if (!state) throw new Error("run-state unreadable after failed build");
  expect(state.state).toBe("failed");
  expect(state.terminalClass).toBe("failed:workspace-build");
  expect(typeof state.failureReason).toBe("string");

  const branchShort = req.branchName.replace(/^distill\//, "");
  const errorDir = resolveDistillErrorDir(vault);
  const entries = fs.existsSync(errorDir) ? fs.readdirSync(errorDir) : [];

  // Outcome sidecar: first line is the machine-readable class.
  const outcomes = entries.filter((f) => f.endsWith(`-${branchShort}.outcome`));
  expect(outcomes).toHaveLength(1);
  const outcomeRaw = fs.readFileSync(path.join(errorDir, outcomes[0]), "utf-8");
  expect((outcomeRaw.split("\n")[0] ?? "").trim()).toBe(
    "failed:workspace-build",
  );

  // Forensic error log: wrapper-format `.log` for the branch.
  const logs = entries.filter(
    (f) => f.endsWith(`-${branchShort}.log`) && !f.endsWith(".warning.log"),
  );
  expect(logs).toHaveLength(1);
  expect(fs.readFileSync(path.join(errorDir, logs[0]), "utf-8")).toContain(
    "workspace build failed",
  );

  // failures.log ledger line for the next session_start surfacing.
  const ledger = fs.readFileSync(path.join(errorDir, "failures.log"), "utf-8");
  expect(ledger).toContain("failed:workspace-build");
  expect(ledger).toContain(req.branchName);

  // Rollback: no worktree directory and no distill branch survive.
  expect(fs.existsSync(req.worktreePath)).toBe(false);
  const branches = spawnSync(
    "git",
    ["-C", vault, "branch", "--list", "distill/*"],
    { encoding: "utf-8" },
  ).stdout.trim();
  expect(branches).toBe("");
}

/**
 * Poll the vault's error dir for a `*.outcome` sidecar — the async
 * completion signal of a detached run (#173). Returns the outcome file
 * names; throws after `timeoutMs`.
 */
async function waitForOutcomeFile(
  vault: string,
  timeoutMs = 15_000,
): Promise<string[]> {
  const errorDir = resolveDistillErrorDir(vault);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(errorDir)) {
      const outcomes = fs
        .readdirSync(errorDir)
        .filter((f) => f.endsWith(".outcome"));
      if (outcomes.length > 0) return outcomes;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `No outcome sidecar appeared in ${resolveDistillErrorDir(vault)} within ${timeoutMs}ms`,
  );
}

describe("health-check wiring (#173)", () => {
  let xdgCacheDir: string;
  let pathRestore: { restore: () => void } | null = null;
  const _savedRecurse = process.env.NAPKIN_DISTILL_NO_RECURSE;
  const _savedXdgCache = process.env.XDG_CACHE_HOME;
  const _savedPiBin = process.env.NAPKIN_DISTILL_PI_BIN;
  // Per-test TMPDIR redirect: `os.tmpdir()` is read live from $TMPDIR, so
  // redirecting it here isolates both the tests' `readdirSync(os.tmpdir())`
  // scans AND `spawnDistill`'s `mkdtempSync(os.tmpdir(), "napkin-distill-")`
  // (the tmpdir spawn path in index.ts) from sibling test files
  // running in parallel forks. Without this, parallel execution lets other
  // files' `napkin-distill-*` entries pollute these scans (false positives).
  const _savedTmpdir = process.env.TMPDIR;
  let tmpdirScratch: string;
  let originalSetInterval: typeof setInterval;
  let capturedInterval: (() => void) | null = null;

  beforeEach(() => {
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    tmpdirScratch = fs.mkdtempSync(
      path.join(os.tmpdir(), "health-wiring-tmpdir-"),
    );
    process.env.TMPDIR = tmpdirScratch;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "health-wiring-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    // Stub pi with /usr/bin/true so any wrapper that does spawn exits
    // immediately. The tests assert on JS-side wiring (notify + presence
    // of a worktree dir) before the wrapper has a chance to do anything
    // meaningful.
    process.env.NAPKIN_DISTILL_PI_BIN = "true";
    // Put `napkin` on PATH so the detached build helper passes the
    // napkin-cli-available invariant of its full health check (CI runners
    // don't have a global install).
    pathRestore = withNapkinOnPath();

    // Capture the distill interval (the > 10s one) so the test can
    // invoke runAutoDistill deterministically.
    originalSetInterval = globalThis.setInterval;
    capturedInterval = null;
    globalThis.setInterval = ((
      cb: () => void,
      ms: number,
      ...rest: unknown[]
    ) => {
      if (ms > SUFFICIENTLY_LARGE_INTERVAL_MS && capturedInterval === null) {
        capturedInterval = cb;
        return { unref: () => {}, ref: () => {} } as unknown as NodeJS.Timeout;
      }
      return originalSetInterval(cb, ms, ...rest);
    }) as typeof setInterval;
  });

  afterEach(() => {
    if (pathRestore) {
      pathRestore.restore();
      pathRestore = null;
    }
    if (_savedRecurse !== undefined)
      process.env.NAPKIN_DISTILL_NO_RECURSE = _savedRecurse;
    else delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    if (_savedPiBin !== undefined)
      process.env.NAPKIN_DISTILL_PI_BIN = _savedPiBin;
    else delete process.env.NAPKIN_DISTILL_PI_BIN;
    if (_savedXdgCache !== undefined)
      process.env.XDG_CACHE_HOME = _savedXdgCache;
    else delete process.env.XDG_CACHE_HOME;
    globalThis.setInterval = originalSetInterval;
    if (xdgCacheDir) fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (tmpdirScratch)
      fs.rmSync(tmpdirScratch, { recursive: true, force: true });
    if (_savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = _savedTmpdir;
  });

  /** Count the queued/in-flight run-state request files in the cache root. */
  function countRequestFiles(vault: string): number {
    const dir = resolveCacheRoot(vault);
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter((n) => n.endsWith(".request.json"))
      .length;
  }

  // --- build-helper level (the post-#173 home of the full health check) --

  test("build on healthy vault: state running, worktree populated, meta.pid is the wrapper pid", () => {
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const sessionFile = sm.getSessionFile();
      if (!sessionFile) throw new Error("no session file");
      const req = queueDistillRequest(vault, sessionFile, vault);
      const wrapperPid = 424_242;

      const r = runBuildHelper(req.stateFile, { wrapperPid });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);

      const state = readRunState(req.stateFile);
      if (!state) throw new Error("run-state unreadable after build");
      expect(state.state).toBe("running");
      expect(state.defaultBranch).toBe("main");

      // The workspace the wrapper expects: session fork, meta, prompt.
      expect(fs.existsSync(req.worktreePath)).toBe(true);
      const distillDir = path.join(req.worktreePath, NAPKIN_MARKER, "distill");
      expect(fs.existsSync(path.join(distillDir, "session.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(distillDir, "meta.json"))).toBe(true);
      expect(fs.existsSync(path.join(distillDir, "prompt.txt"))).toBe(true);
      const meta = JSON.parse(
        fs.readFileSync(path.join(distillDir, "meta.json"), "utf-8"),
      ) as { pid?: number };
      expect(meta.pid).toBe(wrapperPid);
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  }, 60_000); // tsx child startup + full health check + worktree add — generous ceiling for loaded CI

  test("build on vault with malformed gitignore markers: failed state, forensic artifacts, no worktree", () => {
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const sessionFile = sm.getSessionFile();
      if (!sessionFile) throw new Error("no session file");

      // BEGIN without END: the full-level check's gitignore-block-correct
      // error finding, which pre-#173 aborted the spawn in pi's process.
      fs.writeFileSync(
        path.join(vault, ".gitignore"),
        "# BEGIN NAPKIN-DISTILL MANAGED\n.napkin/distill/\n# missing END marker\n",
      );

      const req = queueDistillRequest(vault, sessionFile, vault);
      const r = runBuildHelper(req.stateFile);
      expectBuildFailure(r, vault, req);

      // Pin the failure reason to the health check (not some incidental
      // later step) — the malformed-markers finding must be named.
      const state = readRunState(req.stateFile);
      expect(state?.failureReason).toContain("malformed");
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  }, 60_000);

  test("build on vault with untracked config.json: auto-recovered, state running, config tracked (Issue #14)", () => {
    // Issue #14: the worktree path requires config.json to be tracked so
    // `git worktree add HEAD` copies it into the worktree. The full-level
    // check inside the helper stages + commits the file before the
    // worktree is created — an auto-recovered finding, NOT an error, so
    // the build proceeds.
    const vault = createSubdirVaultWithUntrackedConfig();
    try {
      const sm = createSession(vault);
      const sessionFile = sm.getSessionFile();
      if (!sessionFile) throw new Error("no session file");

      // Pre-condition: config.json is NOT tracked.
      const lsBefore = spawnSync(
        "git",
        [
          "-C",
          vault,
          "ls-files",
          "--error-unmatch",
          path.join(NAPKIN_MARKER, "config.json"),
        ],
        { encoding: "utf-8" },
      );
      expect(lsBefore.status).not.toBe(0);

      const req = queueDistillRequest(vault, sessionFile, vault);
      const r = runBuildHelper(req.stateFile);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);

      const state = readRunState(req.stateFile);
      expect(state?.state).toBe("running");

      // Post-condition: config.json is now tracked.
      const lsAfter = spawnSync(
        "git",
        [
          "-C",
          vault,
          "ls-files",
          "--error-unmatch",
          path.join(NAPKIN_MARKER, "config.json"),
        ],
        { encoding: "utf-8" },
      );
      expect(lsAfter.status).toBe(0);
      expect(fs.existsSync(req.worktreePath)).toBe(true);
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  }, 60_000);

  test("build with setup.error (.gitignore is a directory): failed state, forensic artifacts, no worktree", () => {
    // The fixture trick from the pre-#173 tests: `.gitignore` as a
    // directory makes mergeManagedBlock throw EISDIR on read/write, which
    // auto-setup translates to `setup.error = "failed to write
    // scaffolding: ..."` with `findings = []` — the error channel that is
    // separate from the findings list.
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const sessionFile = sm.getSessionFile();
      if (!sessionFile) throw new Error("no session file");

      fs.mkdirSync(path.join(vault, ".gitignore"), { recursive: true });

      const req = queueDistillRequest(vault, sessionFile, vault);
      const r = runBuildHelper(req.stateFile);
      expectBuildFailure(r, vault, req);

      const state = readRunState(req.stateFile);
      expect(state?.failureReason).toContain("failed to write scaffolding");
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  }, 60_000);

  test("build without napkin on PATH: failed state via the napkin-cli-available invariant", () => {
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const sessionFile = sm.getSessionFile();
      if (!sessionFile) throw new Error("no session file");

      const req = queueDistillRequest(vault, sessionFile, vault);
      const restorePath = withoutNapkinOnPath();
      let r: { status: number | null };
      try {
        r = runBuildHelper(req.stateFile);
      } finally {
        restorePath.restore();
      }
      expectBuildFailure(r, vault, req);

      const state = readRunState(req.stateFile);
      expect(state?.failureReason).toContain("napkin");
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  }, 60_000);

  // --- parent level: the spawn itself is decoupled from the check (#173) --

  test("runAutoDistill on vault with malformed gitignore markers: no abort, no notify — failure surfaces async via the outcome channel", async () => {
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const { ui, notifyCalls } = makeFakeUI();
      const ctx = { cwd: vault, sessionManager: sm, hasUI: true, ui };

      const { api, captured } = makeMockExtensionAPI();
      distillExtension(api as never);
      // biome-ignore lint/suspicious/noExplicitAny: mock ctx
      await captured.handlers.session_start({ reason: "new" }, ctx as any);
      expect(capturedInterval).not.toBeNull();

      // Synthesise the malformed managed-block AFTER session_start: the
      // fast-level check at session_start ran on a healthy vault, so
      // nothing is suppressed — the tick proceeds to spawn.
      const giPath = path.join(vault, ".gitignore");
      const gi = fs.readFileSync(giPath, "utf-8");
      fs.writeFileSync(
        giPath,
        gi.replace("# END NAPKIN-DISTILL MANAGED\n", ""),
      );
      notifyCalls.length = 0;

      capturedInterval?.();

      // #173: the parent no longer runs the full health check at spawn
      // time — no error notify is painted, and the run-state request IS
      // written (the pre-#173 contract aborted the spawn here).
      expect(notifyCalls.filter((n) => n.severity === "error")).toEqual([]);
      expect(countRequestFiles(vault)).toBe(1);

      // The failure surfaces asynchronously: the detached helper's health
      // check fails the build and writes the `failed:workspace-build`
      // outcome into the vault's error dir — the same channel the poller
      // and the session_start ledger read.
      const outcomes = await waitForOutcomeFile(vault);
      const errorDir = resolveDistillErrorDir(vault);
      const firstLine = outcomes
        .map((f) =>
          (
            fs.readFileSync(path.join(errorDir, f), "utf-8").split("\n")[0] ??
            ""
          ).trim(),
        )
        .sort();
      expect(firstLine).toEqual(["failed:workspace-build"]);
    } finally {
      cleanupDistillWorktrees(vault);
      retryRmSync(vault);
    }
  }, 30_000); // the detached helper build takes seconds; 30s is comfortable CI headroom

  // --- session_start handler ---------------------------------------------
  //
  // Fast-level error invariants surface at session_start: the handler
  // calls `surfaceHealthFindings` so that malformed managed-block
  // markers and invalid `config.json` fire an error notify and disarm
  // auto-distill (`autoDistillSuppressed = true`) instead of waiting
  // ~`intervalMinutes` for the next tick to surface the same finding.
  // This wiring is unchanged by #173 — the fast check never moved.

  test("session_start on vault with malformed gitignore markers: error notify, autoDistillSuppressed", async () => {
    const vault = createSubdirVault();
    try {
      // Pre-corrupt `.gitignore` BEFORE session_start so the fast-level
      // check fires the error finding on the first call.
      const giPath = path.join(vault, ".gitignore");
      fs.writeFileSync(
        giPath,
        "# BEGIN NAPKIN-DISTILL MANAGED\n.napkin/distill/\n# missing END marker\n",
      );

      const sm = createSession(vault);
      const { ui, notifyCalls } = makeFakeUI();
      const ctx = { cwd: vault, sessionManager: sm, hasUI: true, ui };

      const { api, captured } = makeMockExtensionAPI();
      distillExtension(api as never);
      // biome-ignore lint/suspicious/noExplicitAny: mock ctx
      await captured.handlers.session_start({ reason: "new" }, ctx as any);

      const errors = notifyCalls.filter((n) => n.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0].msg.startsWith("Auto-distill cannot proceed: ")).toBe(
        true,
      );
      expect(errors[0].msg).toContain(giPath);
      expect(errors[0].msg).toContain("malformed");

      // setupFailed -> autoDistillSuppressed=true: a subsequent interval
      // tick MUST NOT spawn. To pin this assertion to the suppression
      // flag specifically (and not the recurrence of the same error
      // finding inside the tick), we repair the .gitignore between
      // session_start and the tick. With the file healthy at tick time,
      // the only mechanism keeping the request count at 0 is
      // `autoDistillSuppressed = true`; if the flag were broken, the
      // interval callback would proceed to spawn.
      fs.unlinkSync(giPath);
      notifyCalls.length = 0;

      capturedInterval?.();
      expect(countRequestFiles(vault)).toBe(0);
      // Defensive: no fresh notify on the tick — the callback short-
      // circuited on the suppression flag, so no spawn ran.
      expect(notifyCalls).toEqual([]);
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  });

  test("session_start on healthy subdir vault: no error notify, auto-distill armed", async () => {
    // Counterfactual to the malformed-markers test above: when the vault
    // is in a healthy state, session_start fires no error notify and the
    // next interval tick proceeds to spawn.
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const { ui, notifyCalls } = makeFakeUI();
      const ctx = { cwd: vault, sessionManager: sm, hasUI: true, ui };

      const { api, captured } = makeMockExtensionAPI();
      distillExtension(api as never);
      // biome-ignore lint/suspicious/noExplicitAny: mock ctx
      await captured.handlers.session_start({ reason: "new" }, ctx as any);

      // First-pass session_start installed the managed block, so it
      // emits the auto-recovered info notify. No error notify on a
      // healthy fresh vault.
      const errors = notifyCalls.filter((n) => n.severity === "error");
      expect(errors).toEqual([]);

      // Drain the install notify and confirm the next interval tick
      // proceeds to spawn: zero notifies, run-state request written
      // (#173 — the spawn's only synchronous artifact).
      notifyCalls.length = 0;
      capturedInterval?.();
      expect(notifyCalls.filter((n) => n.severity === "error")).toEqual([]);
      expect(notifyCalls.filter((n) => n.severity === "info")).toEqual([]);
      expect(countRequestFiles(vault)).toBe(1);

      // Teardown determinism: the tick spawned a real detached wrapper
      // whose healthy build succeeds end-to-end. Wait for the run to
      // finish (outcome sidecar — the pi stub writes nothing, so the
      // class is the success-class `no-content`) instead of racing the
      // helper's checkout with the vault removal.
      const outcomes = await waitForOutcomeFile(vault);
      const errorDir = resolveDistillErrorDir(vault);
      const classes = outcomes.map((f) =>
        (
          fs.readFileSync(path.join(errorDir, f), "utf-8").split("\n")[0] ?? ""
        ).trim(),
      );
      for (const cls of classes) {
        expect(cls.startsWith("failed:")).toBe(false);
      }
    } finally {
      cleanupDistillWorktrees(vault);
      retryRmSync(vault);
    }
  }, 30_000); // real end-to-end detached run — see the parent-decoupling test

  test("session_start without napkin on PATH: injects the LLM-visible setup notice", async () => {
    const vault = createSubdirVault();
    try {
      const sm = createSession(vault);
      const { ui } = makeFakeUI();
      const ctx = { cwd: vault, sessionManager: sm, hasUI: true, ui };

      const { api, captured } = makeMockExtensionAPI();
      distillExtension(api as never);

      const restorePath = withoutNapkinOnPath();
      try {
        // biome-ignore lint/suspicious/noExplicitAny: mock ctx
        await captured.handlers.session_start({ reason: "new" }, ctx as any);
      } finally {
        restorePath.restore();
      }

      const notices = captured.messages.filter(
        (m) => m.customType === "napkin-distill-setup",
      );
      expect(notices).toHaveLength(1);
      expect(String(notices[0].content)).toContain("not found on PATH");
      expect(String(notices[0].content)).toContain(
        "npm install -g @cad0p/napkin",
      );
    } finally {
      cleanupDistillWorktrees(vault);
      fs.rmSync(vault, { recursive: true, force: true });
    }
  });

  test("session_start on vault with valid config + enabled=false: no error notify, no spawn (regression check)", async () => {
    // A parseable config with `distill.enabled = false` is the explicit
    // opt-out case. The handler short-circuits with NO error notify (the
    // user knows distill is off) and NO auto-init either.
    const vault = createSubdirVault();
    try {
      const cfgPath = path.join(vault, NAPKIN_MARKER, "config.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          vault: { root: ".." },
          distill: { enabled: false },
        }),
      );

      const sm = createSession(vault);
      const { ui, notifyCalls } = makeFakeUI();
      const ctx = { cwd: vault, sessionManager: sm, hasUI: true, ui };

      const { api, captured } = makeMockExtensionAPI();
      distillExtension(api as never);
      // biome-ignore lint/suspicious/noExplicitAny: mock ctx
      await captured.handlers.session_start({ reason: "new" }, ctx as any);

      expect(notifyCalls.filter((n) => n.severity === "error")).toEqual([]);
      expect(notifyCalls.filter((n) => n.severity === "info")).toEqual([]);
      expect(countRequestFiles(vault)).toBe(0);
    } finally {
      fs.rmSync(vault, { recursive: true, force: true });
    }
  });
});
