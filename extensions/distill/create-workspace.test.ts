/**
 * Tests for the detached workspace-build helper (`create-workspace.ts`,
 * issue #173 / decision D1).
 *
 * The helper runs OUTSIDE pi in production (the wrapper invokes the
 * bundled `create-workspace.mjs` as its first `--request`-mode stage), so
 * these tests drive it the same way — as a child process. In-process
 * invocation is impossible even for the success cases: `failBuild` ends
 * in `process.exit(1)`, and a successful build's process itself is the
 * artifact under test. We deliberately run the TypeScript source through
 * `tsx` rather than the bundled `.mjs` so the tests always exercise the
 * current source, not a potentially stale bundle:
 *
 *   node_modules/.bin/tsx extensions/distill/create-workspace.ts <stateFile>
 *
 * The run-state request each build consumes is produced by the real
 * `spawnDistillInWorktree` with a mocked `spawn` — the same pattern as
 * spawn-distill-in-worktree.test.ts — so the request schema is never
 * hand-duplicated here (the schema owner writes it).
 */

import type { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { withNapkinOnPath } from "./_test-helpers";
import {
  createDistillWorkspace,
  readDistillMeta,
  readRunState,
  resolveCacheRoot,
  runStatePath,
  spawnDistillInWorktree,
} from "./distill-workspace";

const TSX_BIN = path.resolve(
  __dirname,
  "..",
  "..",
  "node_modules",
  ".bin",
  "tsx",
);
const HELPER_TS = path.resolve(__dirname, "create-workspace.ts");

/** Minimal real session file, same fixture shape as the other distill suites. */
function createSeededSessionFile(dir: string, cwd: string): string {
  const sm = SessionManager.create(cwd, dir);
  sm.appendMessage({ role: "user", content: "hello" });
  sm.appendMessage({ role: "assistant", content: "hi" });
  const file = sm.getSessionFile();
  if (!file || !fs.existsSync(file)) {
    throw new Error("failed to create test session on disk");
  }
  return file;
}

/**
 * Initialize a throwaway git vault with one commit, a `.napkin/config.json`
 * declaring the sibling layout, and distill enabled. `.gitignore` is left
 * absent on purpose: the build's full health check auto-installs the
 * managed block (an auto-recovered finding, not an error), which is part
 * of the healthy-build flow these tests exercise.
 */
function createVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-vault-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const run = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: dir, env, encoding: "utf-8" });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    }
  };
  run(["init", "-q", "-b", "main"]);
  run(["config", "commit.gpgsign", "false"]);
  run(["config", "user.name", "test"]);
  run(["config", "user.email", "test@example.com"]);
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
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "seed"]);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (rc ${r.status}): ${r.stderr || r.stdout}`,
    );
  }
  return r.stdout.trim();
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
 * with the spawn mocked out. Returns the deterministic paths the detached
 * build will materialise.
 */
function queueDistillRequest(
  vault: string,
  sessionFile: string,
  parentCwd: string,
  pipeline: "ops" | "worktree" = "worktree",
  extra: { parentSessionName?: string } = {},
): {
  stateFile: string;
  branchName: string;
  worktreePath: string;
  sessionForkPath: string;
} {
  const result = spawnDistillInWorktree({
    vault,
    sessionFile,
    parentCwd,
    maxDurationSecs: 600,
    spawnFn: makeNoopSpawnFn(),
    pipeline,
    // The parent's leaf: an ops run without one is refused (adversarial F5).
    throughEntryId: lastEntryIdOf(sessionFile),
    ...extra,
  });
  return {
    stateFile: runStatePath(
      resolveCacheRoot(vault),
      result.workspace.branchName,
    ),
    branchName: result.workspace.branchName,
    worktreePath: result.workspace.worktreePath,
    sessionForkPath: result.workspace.sessionForkPath,
  };
}

/**
 * Run the build helper as a child process against the given run-state
 * file, exactly like the wrapper does in `--request` mode (modulo the
 * bundled-.mjs runtime — see the file header). `NAPKIN_DISTILL_WRAPPER_PID`
 * is set explicitly so meta.json's liveness token is under the test's
 * control.
 */
function runBuildHelper(
  stateFile: string,
  opts: { wrapperPid?: number; extraEnv?: Record<string, string> } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(TSX_BIN, [HELPER_TS, stateFile], {
    encoding: "utf-8",
    timeout: 120_000,
    env: {
      ...process.env,
      NAPKIN_DISTILL_WRAPPER_PID: String(opts.wrapperPid ?? 424_242),
      ...(opts.extraEnv ?? {}),
    },
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

/** Append a full-shape assistant message carrying one write-class tool call. */
function appendWriteToolCallMessage(
  sessionFile: string,
  absPath: string,
): void {
  const sm = SessionManager.open(sessionFile);
  sm.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "tc-write-1",
        name: "write",
        arguments: { path: absPath, content: "# written\n" },
      },
    ],
    api: "faux",
    provider: "faux",
    model: "faux",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    // biome-ignore lint/suspicious/noExplicitAny: pi-coding-agent message types are wider than the fixture needs
  } as any);
}

function findDeadPid(): number {
  for (let pid = 999_999; pid > 1000; pid -= 1) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
  throw new Error("could not locate a dead pid in test range");
}

describe("create-workspace build helper (#173)", () => {
  let vault: string;
  let sessionDir: string;
  let sessionFile: string;
  let xdgCacheDir: string;
  let _savedXdgCache: string | undefined;
  let _napkinPath: { restore: () => void } | null = null;

  beforeEach(() => {
    _savedXdgCache = process.env.XDG_CACHE_HOME;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    // The build's full health check hard-fails when the `napkin` CLI is
    // not runnable (napkin-cli-available invariant). CI runners don't
    // have a global install — augment PATH with the repo-local bin so
    // the probe passes, same as the other wrapper-driving suites.
    _napkinPath = withNapkinOnPath();
    vault = createVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-src-"));
    sessionFile = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    _napkinPath?.restore();
    _napkinPath = null;
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
    if (xdgCacheDir) fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (_savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = _savedXdgCache;
  });

  test("healthy vault: build completes — state running, populated worktree, wrapper pid in meta", () => {
    const req = queueDistillRequest(vault, sessionFile, sessionDir);
    const wrapperPid = 424_242;

    const r = runBuildHelper(req.stateFile, { wrapperPid });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);

    // Run-state transitioned queued → running, with the completion-time
    // fields the wrapper and the poller consume.
    const state = readRunState(req.stateFile);
    if (!state) throw new Error("run-state unreadable after build");
    expect(state.state).toBe("running");
    expect(state.defaultBranch).toBe("main");
    expect(typeof state.runningAt).toBe("string");
    expect(state.buildPid).not.toBe(process.pid);
    expect(state.wrapperPid).toBe(wrapperPid);

    // The workspace exists with the full layout the wrapper expects.
    expect(fs.existsSync(req.worktreePath)).toBe(true);
    const distillDir = path.join(req.worktreePath, NAPKIN_MARKER, "distill");
    expect(fs.existsSync(path.join(distillDir, "session.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(distillDir, "meta.json"))).toBe(true);
    const prompt = fs.readFileSync(
      path.join(distillDir, "prompt.txt"),
      "utf-8",
    );
    expect(prompt.length).toBeGreaterThan(0);

    // meta.json's liveness token is the wrapper pid handed to the helper —
    // never a parent-pi placeholder (the pre-#173 rewrite window is gone).
    const meta = readDistillMeta(req.worktreePath);
    if (!meta) throw new Error("meta.json unreadable after build");
    expect(meta.pid).toBe(wrapperPid);
    expect(meta.branch).toBe(req.branchName);
    expect(meta.vault).toBe(vault);

    // startSha is the vault HEAD at worktree-creation time, recorded in
    // the run-state file for the completion path's overlap diff.
    const head = git(vault, ["rev-parse", "HEAD"]);
    expect(state.startSha).toBe(head);

    // The session fork carries the pre-snapshot messages.
    const fork = fs.readFileSync(
      path.join(distillDir, "session.jsonl"),
      "utf-8",
    );
    expect(fork).toContain("hello");

    // Manual teardown — no wrapper trap runs in these tests.
    spawnSync(
      "git",
      ["-C", vault, "worktree", "remove", "--force", req.worktreePath],
      { encoding: "utf-8" },
    );
    spawnSync("git", ["-C", vault, "branch", "-D", req.branchName], {
      encoding: "utf-8",
    });
  }, 60_000); // tsx child startup + full health check + worktree add — generous ceiling for loaded CI

  test("the fork captures exactly the snapshot prefix — post-snapshot entries are excluded", () => {
    const req = queueDistillRequest(vault, sessionFile, sessionDir);

    // Append entries to the parent session AFTER the run-state request
    // snapshotted the byte length. The helper forks exactly the prefix pi
    // decided on — these entries must not ride the distill.
    const sm = SessionManager.open(sessionFile);
    sm.appendMessage({ role: "user", content: "post-snapshot-unique-marker" });
    expect(fs.statSync(sessionFile).size).toBeGreaterThan(
      readRunState(req.stateFile)?.snapshotBytes ?? 0,
    );

    const r = runBuildHelper(req.stateFile);
    expect(r.status).toBe(0);

    const fork = fs.readFileSync(
      path.join(req.worktreePath, NAPKIN_MARKER, "distill", "session.jsonl"),
      "utf-8",
    );
    expect(fork).toContain("hello");
    expect(fork).not.toContain("post-snapshot-unique-marker");

    spawnSync(
      "git",
      ["-C", vault, "worktree", "remove", "--force", req.worktreePath],
      { encoding: "utf-8" },
    );
    spawnSync("git", ["-C", vault, "branch", "-D", req.branchName], {
      encoding: "utf-8",
    });
  }, 60_000);

  test("session writes are copied into the worktree and autocommitted", () => {
    // The parent session wrote a vault file directly (write tool). The
    // helper extracts the touched path from the snapshotted session
    // prefix and copies the file into the worktree with the session-
    // writes autocommit (commit (a) of the two-commit contract).
    const directFile = path.join(vault, "direct-write.md");
    fs.writeFileSync(directFile, "# direct\n");
    appendWriteToolCallMessage(sessionFile, directFile);

    const req = queueDistillRequest(vault, sessionFile, sessionDir);
    const r = runBuildHelper(req.stateFile);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);

    // The copy lands at the same vault-relative path inside the worktree.
    expect(
      fs.readFileSync(path.join(req.worktreePath, "direct-write.md"), "utf-8"),
    ).toBe("# direct\n");

    // ...and is committed under the session-writes autocommit, which is
    // the worktree HEAD right after the build.
    expect(git(req.worktreePath, ["log", "-1", "--format=%s"])).toContain(
      "autocommit:",
    );
    expect(
      git(req.worktreePath, ["show", "--name-only", "--format=", "HEAD"]),
    ).toContain("direct-write.md");

    spawnSync(
      "git",
      ["-C", vault, "worktree", "remove", "--force", req.worktreePath],
      { encoding: "utf-8" },
    );
    spawnSync("git", ["-C", vault, "branch", "-D", req.branchName], {
      encoding: "utf-8",
    });
  }, 60_000);

  test("builds on a nested Obsidian-layout vault (.obsidian/.napkin)", () => {
    // Round-3 functional finding: validateRunState must not assume the
    // flat <vault>/.napkin layout — napkin resolves the nested Obsidian
    // layout too, and production passes findVault(vault).configPath. A
    // hardcoded comparison disabled distillation permanently on those
    // vaults, which no existing test covered.
    const nested = fs.mkdtempSync(path.join(os.tmpdir(), "cw-nested-"));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@e",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@e",
    };
    const run = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: nested, env, encoding: "utf-8" });
      if (r.status !== 0) {
        throw new Error(
          `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`,
        );
      }
    };
    run(["init", "-q", "-b", "main"]);
    run(["config", "commit.gpgsign", "false"]);
    run(["config", "user.name", "t"]);
    run(["config", "user.email", "t@e"]);
    fs.writeFileSync(path.join(nested, "seed.md"), "# seed\n");
    fs.mkdirSync(path.join(nested, ".obsidian", NAPKIN_MARKER), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(nested, ".obsidian", NAPKIN_MARKER, "config.json"),
      JSON.stringify({
        vault: { root: ".." },
        distill: { enabled: true, intervalMinutes: 60, onShutdown: true },
      }),
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "seed"]);

    try {
      const req = queueDistillRequest(nested, sessionFile, sessionDir);
      // The request must be built, not rejected by validation.
      expect(req.stateFile).toContain("napkin-distill");
      const r = runBuildHelper(req.stateFile);
      expect(r.status).toBe(0);
      const state = readRunState(req.stateFile);
      expect(state?.state).toBe("running");
      expect(fs.existsSync(req.worktreePath)).toBe(true);
    } finally {
      fs.rmSync(nested, { recursive: true, force: true });
    }
  });

  test("the build sweeps a finished merged stale worktree before building", () => {
    // Pre-create the stale shape the sweep exists for: a finished
    // (dead-pid, finishedAt) worktree whose branch is an ancestor of the
    // default branch and whose checkout is clean. The pre-#173 spawn ran
    // this sweep in-process; since #173 it is the helper's first step.
    const stale = createDistillWorkspace(vault, sessionFile, sessionDir);
    const staleMeta = readDistillMeta(stale.worktreePath);
    if (!staleMeta) throw new Error("stale meta expected");
    staleMeta.pid = findDeadPid();
    staleMeta.finishedAt = new Date().toISOString();
    fs.writeFileSync(stale.metaPath, `${JSON.stringify(staleMeta, null, 2)}\n`);
    expect(fs.existsSync(stale.worktreePath)).toBe(true);

    const req = queueDistillRequest(vault, sessionFile, sessionDir);
    const r = runBuildHelper(req.stateFile);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);

    // The stale worktree is gone — reaped by the helper's pre-build sweep —
    // while the fresh build's own workspace exists.
    expect(fs.existsSync(stale.worktreePath)).toBe(false);
    expect(fs.existsSync(req.worktreePath)).toBe(true);

    spawnSync(
      "git",
      ["-C", vault, "worktree", "remove", "--force", req.worktreePath],
      { encoding: "utf-8" },
    );
    spawnSync("git", ["-C", vault, "branch", "-D", req.branchName], {
      encoding: "utf-8",
    });
  }, 60_000);

  test("refuses to build a request that is no longer queued (NOT_OWNER exit, no forensics)", () => {
    const req = queueDistillRequest(vault, sessionFile, sessionDir);
    // Simulate a terminal record — the helper must refuse rather than
    // rebuild a workspace whose run already finished.
    const state = readRunState(req.stateFile);
    if (!state) throw new Error("run-state unreadable");
    fs.writeFileSync(
      req.stateFile,
      `${JSON.stringify({ ...state, state: "finished" }, null, 2)}\n`,
    );

    const r = runBuildHelper(req.stateFile);
    // 75 = NOT_OWNER_EXIT: the request belongs to another run, so this
    // process must neither build nor report (no outcome, no ledger line).
    expect(r.status).toBe(75);
    expect(r.stderr).toContain("refusing to build");
    expect(fs.existsSync(req.worktreePath)).toBe(false);
  }, 60_000);
});

/** The last entry id of a session file (the parent's boundary). */
function lastEntryIdOf(sessionFile: string): string {
  const ids = sessionEntryIds(sessionFile);
  return ids[ids.length - 1];
}

/** Ids of every entry in a session file, in file order (header excluded). */
function sessionEntryIds(sessionFile: string): string[] {
  return fs
    .readFileSync(sessionFile, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type?: string; id?: string })
    .filter((entry) => entry.type !== "session" && typeof entry.id === "string")
    .map((entry) => entry.id as string);
}

describe("create-workspace build helper, ops pipeline (#176)", () => {
  let vault: string;
  let sessionDir: string;
  let sessionFile: string;
  let xdgCacheDir: string;
  let savedXdgCache: string | undefined;
  let _napkinPath: { restore: () => void } | undefined;

  beforeEach(() => {
    savedXdgCache = process.env.XDG_CACHE_HOME;
    xdgCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-ops-xdg-"));
    process.env.XDG_CACHE_HOME = xdgCacheDir;
    _napkinPath = withNapkinOnPath();
    vault = createVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cw-ops-session-"));
    sessionFile = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    _napkinPath?.restore();
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(xdgCacheDir, { recursive: true, force: true });
    if (savedXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdgCache;
  });

  test("builds a scratch directory, not a worktree, and pins the boundary", () => {
    // A direct vault write the session made: an ops run never copies it,
    // because napkin land's commit (a) carries the main checkout itself.
    const directFile = path.join(vault, "direct-write.md");
    fs.writeFileSync(directFile, "# direct\n");
    appendWriteToolCallMessage(sessionFile, directFile);

    const req = queueDistillRequest(vault, sessionFile, sessionDir, "ops");
    const r = runBuildHelper(req.stateFile);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);

    // A plain directory: no .git entry, no registration, no branch.
    expect(fs.statSync(req.worktreePath).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(req.worktreePath, ".git"))).toBe(false);
    expect(git(vault, ["worktree", "list", "--porcelain"])).not.toContain(
      req.worktreePath,
    );
    expect(git(vault, ["branch", "--list", "distill/*"])).toBe("");
    expect(fs.statSync(req.worktreePath).mode & 0o777).toBe(0o700);
    // Nothing of the vault is copied in.
    expect(fs.existsSync(path.join(req.worktreePath, "direct-write.md"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(req.worktreePath, "seed.md"))).toBe(false);
    expect(fs.existsSync(req.sessionForkPath)).toBe(true);

    // The boundary is the prefix's last entry.
    const state = readRunState(req.stateFile);
    const ids = sessionEntryIds(sessionFile);
    expect(state?.state).toBe("running");
    expect(state?.pipeline).toBe("ops");
    expect(state?.throughEntryId).toBe(ids[ids.length - 1]);
    expect(state?.previousDistill).toBeUndefined();

    // The prompt is the ops prompt: scratch, run id, napkin land, no git.
    const prompt = fs.readFileSync(
      path.join(req.worktreePath, NAPKIN_MARKER, "distill", "prompt.txt"),
      "utf-8",
    );
    const runId = req.branchName.slice("distill/".length);
    expect(prompt).toContain(`${req.worktreePath}/ops.json`);
    expect(prompt).toContain(`--run ${runId}`);
    expect(prompt).toContain(`entry \`${ids[ids.length - 1]}\``);
    expect(prompt).toContain("No earlier distill of this session");
    expect(prompt).not.toContain("git -C");
    expect(prompt).not.toContain("{{");
  }, 60_000);

  test("an ops record without the parent's boundary is refused, not guessed (adversarial F5)", () => {
    const req = queueDistillRequest(vault, sessionFile, sessionDir, "ops");
    const state = readRunState(req.stateFile);
    if (!state) throw new Error("run-state unreadable");
    const { throughEntryId: _dropped, ...withoutBoundary } = state;
    fs.writeFileSync(req.stateFile, JSON.stringify(withoutBoundary));

    const r = runBuildHelper(req.stateFile);
    expect(r.status).toBe(1);
    // No scratch is built and the failure names the missing boundary.
    expect(fs.existsSync(req.worktreePath)).toBe(false);
    const after = readRunState(req.stateFile);
    expect(after?.state).toBe("failed");
    // The PARENT-side refusal, named exactly: the later "the session prefix
    // holds no entry" throw also says "no boundary", so a bare "no boundary"
    // passed with this guard disabled (review round 2, R2-F4).
    expect(after?.failureReason ?? "").toContain("carries no throughEntryId");
  }, 60_000);

  test("names the previous landed distill of this session's branch", () => {
    const ids = sessionEntryIds(sessionFile);
    const earlier = ids[0];
    git(vault, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "distill: earlier",
      "-m",
      `Distill-Run: abc123-1700000000\nDistill-Through: ${earlier}`,
    ]);
    // A newer distill of ANOTHER session: its boundary is not on this
    // session's branch, so it must not be taken for this one's.
    git(vault, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "distill: other session",
      "-m",
      "Distill-Run: def456-1700000001\nDistill-Through: ffffffff",
    ]);
    const earlierSha = git(vault, ["rev-parse", "HEAD~1"]);

    const req = queueDistillRequest(vault, sessionFile, sessionDir, "ops");
    const r = runBuildHelper(req.stateFile);
    expect(r.status).toBe(0);

    const state = readRunState(req.stateFile);
    expect(state?.previousDistill).toEqual({
      commit: earlierSha,
      through: earlier,
    });
    const prompt = fs.readFileSync(
      path.join(req.worktreePath, NAPKIN_MARKER, "distill", "prompt.txt"),
      "utf-8",
    );
    expect(prompt).toContain(earlierSha.slice(0, 12));
    expect(prompt).toContain(`through entry \`${earlier}\``);
  }, 60_000);

  test("emit-env names the pipeline, the pins and a napkin CLI that has land", () => {
    const req = queueDistillRequest(vault, sessionFile, sessionDir, "ops");
    expect(runBuildHelper(req.stateFile).status).toBe(0);
    const env = spawnSync(TSX_BIN, [HELPER_TS, "--emit-env", req.stateFile], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(env.status).toBe(0);
    const pairs = new Map<string, string>();
    for (const line of env.stdout.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) {
        // shq single-quotes every value; strip one level for the check.
        pairs.set(line.slice(0, at), line.slice(at + 1).replace(/^'|'$/g, ""));
      }
    }
    const ids = sessionEntryIds(sessionFile);
    // #223: an unnamed parent emits an empty name, so the wrapper's
    // `set -u` read stays defined and no --name is built.
    expect(pairs.get("DISTILL_SESSION_NAME")).toBe("");
    expect(pairs.get("PIPELINE")).toBe("ops");
    expect(pairs.get("RUN_ID")).toBe(req.branchName.slice("distill/".length));
    expect(pairs.get("THROUGH_ENTRY_ID")).toBe(ids[ids.length - 1]);
    const cli = pairs.get("NAPKIN_CLI") ?? "";
    expect(path.isAbsolute(cli)).toBe(true);
    const help = spawnSync(process.execPath, [cli, "land", "--help"], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--ops");
  }, 60_000);

  test("emit-env carries the child's own session name for a named parent (#223)", () => {
    // The name is decided by the parent (distillSessionName) and travels in
    // the record, so the helper never re-derives it from a session file the
    // child could have rewritten.
    const req = queueDistillRequest(vault, sessionFile, sessionDir, "ops", {
      parentSessionName: "tenant-day-mode",
    });
    expect(runBuildHelper(req.stateFile).status).toBe(0);
    const env = spawnSync(TSX_BIN, [HELPER_TS, "--emit-env", req.stateFile], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(env.status).toBe(0);
    expect(env.stdout).toContain(
      "DISTILL_SESSION_NAME='tenant-day-mode-distill'",
    );
    // The commit says which chat it was: the parent's name, not the child's.
    expect(env.stdout).toContain("RUN_CHAT='tenant-day-mode'\n");
    expect(env.stdout).toMatch(/^RUN_CHAT_ID='.+'$/m);
  }, 60_000);
});
