/**
 * Wrapper ownership tests (issue #173, review round 2: N2/N3/N4).
 *
 * The build lock makes duplicate builders safe inside the helper, but the
 * wrapper around it must also behave: a losing duplicate must neither
 * delete the owner's workspace nor flip the shared run-state into a
 * terminal state (the owner's next transition would then fail and its own
 * failBuild would tear down the workspace it just built). And a helper that
 * dies before writing anything must still leave the outcome the poller and
 * the next session's ledger look for.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  DISTILL_SUBDIR,
  type DistillRunState,
  readRunState,
  resolveCacheRoot,
  resolveDistillErrorDir,
  runStatePath,
} from "./distill-workspace";
import { withNapkinOnPath } from "./_test-helpers";
import { DISTILL_WRAPPER_SCRIPT } from "./scripts-paths";

function createVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wo-vault-"));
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
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." }, distill: { enabled: true } }),
  );
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "seed"]);
  return dir;
}

describe("distill-wrapper ownership and silent-death reporting (#173)", () => {
  let vault: string;
  let root: string;
  let savedXdg: string | undefined;
  let napkinPath: { restore: () => void } | null = null;

  beforeEach(() => {
    // The build's full health check requires a runnable napkin CLI.
    napkinPath = withNapkinOnPath();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wo-"));
    savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(root, "cache");
    vault = createVault();
  });

  afterEach(() => {
    napkinPath?.restore();
    napkinPath = null;
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeOwnedState(): { stateFile: string; state: DistillRunState } {
    const cacheRoot = resolveCacheRoot(vault);
    const branchName = "distill/abc123-1796341778";
    const worktreePath = path.join(cacheRoot, "abc123-1796341778");
    const state: DistillRunState = {
      version: 1,
      state: "running",
      vault,
      configPath: path.join(vault, NAPKIN_MARKER),
      errorDir: resolveDistillErrorDir(vault),
      branchName,
      worktreePath,
      sessionForkPath: path.join(worktreePath, DISTILL_SUBDIR, "session.jsonl"),
      sessionFile: path.join(vault, "s.jsonl"),
      snapshotBytes: 10,
      parentCwd: vault,
      maxDurationSecs: 600,
      cacheRoot,
      queuedAt: new Date().toISOString(),
      spawnedByPid: process.pid,
      // The OWNER is someone else (a live pid, this test process).
      wrapperPid: process.pid,
      buildPid: process.pid,
      runningAt: new Date().toISOString(),
    };
    const stateFile = runStatePath(cacheRoot, branchName);
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    fs.mkdirSync(path.join(worktreePath, DISTILL_SUBDIR), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "PRECIOUS.md"), "live work\n");
    return { stateFile, state };
  }

  function runWrapper(stateFile: string, errorDir: string, cacheRoot: string) {
    const r = spawnSync(
      "bash",
      [
        DISTILL_WRAPPER_SCRIPT,
        "--request",
        stateFile,
        errorDir,
        cacheRoot,
        vault,
      ],
      {
        encoding: "utf-8",
        timeout: 120_000,
        env: { ...process.env, NAPKIN_DISTILL_NODE: process.execPath },
      },
    );
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  test("a second wrapper neither poisons the owner's state nor deletes its workspace (N4)", () => {
    const { stateFile, state } = writeOwnedState();
    const r = runWrapper(stateFile, state.errorDir, state.cacheRoot);
    // NOT_OWNER_EXIT: stay silent and touch nothing.
    expect(r.status).toBe(75);
    const after = readRunState(stateFile);
    expect(after?.state).toBe("running");
    expect(after?.wrapperPid).toBe(process.pid);
    expect(after?.finishedAt).toBeUndefined();
    expect(
      fs.readFileSync(path.join(state.worktreePath, "PRECIOUS.md"), "utf-8"),
    ).toBe("live work\n");
    // No forensic artifacts: the owner is responsible for the run's record.
    const outcomes = fs.existsSync(state.errorDir)
      ? fs.readdirSync(state.errorDir).filter((f) => f.endsWith(".outcome"))
      : [];
    expect(outcomes).toEqual([]);
  });

  test("a failure AFTER the build still tears the built worktree down via the trap (N2)", () => {
    // The trap runs before emit-env can succeed here: a node shim that
    // delegates everything except `--emit-env` (which fails) reproduces
    // "build succeeded, wrapper died before running the agent" without
    // timing games. Before the fix, cleanup died at `cd "$VAULT"` under
    // `set -u` and the multi-hundred-MB checkout leaked forever.
    // The sentinel proves the build really happened: --emit-env is only
    // reached after a successful workspace build, so its absence is what
    // made an earlier revision of this test vacuous.
    const sentinel = path.join(root, "emit-env-reached");
    const shim = path.join(root, "node-shim.sh");
    fs.writeFileSync(
      shim,
      // $2, not $1: the wrapper invokes `node <helper> --emit-env <state>`.
      `#!/bin/sh\ncase "$2" in --emit-env) : > "${sentinel}"; exit 1 ;; esac\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    );
    // A REAL session file: the helper forks it, so without one the build
    // fails at `session-inode` long before emit-env and the teardown this
    // test is about never happens.
    const sessionFile = path.join(vault, "s.jsonl");
    const header = `${JSON.stringify({
      type: "session",
      version: 3,
      id: "01a23e50-46f0-7c4f-82af-47bcc578e2f5",
      timestamp: new Date().toISOString(),
      cwd: vault,
    })}\n`;
    fs.writeFileSync(sessionFile, header);

    const cacheRoot = resolveCacheRoot(vault);
    const branchName = "distill/def456-1796341899";
    const state: DistillRunState = {
      version: 1,
      state: "queued",
      vault,
      configPath: path.join(vault, NAPKIN_MARKER),
      errorDir: resolveDistillErrorDir(vault),
      branchName,
      worktreePath: path.join(cacheRoot, "def456-1796341899"),
      sessionForkPath: path.join(
        cacheRoot,
        "def456-1796341899",
        DISTILL_SUBDIR,
        "session.jsonl",
      ),
      sessionFile,
      snapshotBytes: fs.statSync(sessionFile).size,
      parentCwd: vault,
      maxDurationSecs: 600,
      cacheRoot,
      queuedAt: new Date().toISOString(),
      spawnedByPid: process.pid,
    };
    const stateFile = runStatePath(cacheRoot, branchName);
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);

    const r = spawnSync(
      "bash",
      [
        DISTILL_WRAPPER_SCRIPT,
        "--request",
        stateFile,
        state.errorDir,
        cacheRoot,
        vault,
      ],
      {
        encoding: "utf-8",
        timeout: 120_000,
        env: { ...process.env, NAPKIN_DISTILL_NODE: shim },
      },
    );
    // The contract this test pins is the ARTIFACTS, not the exit status:
    // emit-env failed after a successful build, so the trap must reclaim
    // both the directory and the git metadata. (The exit code depends on
    // which of several equivalent post-build failure paths ran first.)
    // The trap removed what the build created; nothing is left behind.
    // Pre-emit-env the wrapper has no VAULT from the record, so this only
    // holds because the vault arrives positionally (round-2 adversarial F2:
    // gating git cleanup on the emitted VAULT left the branch and a phantom
    // worktree registration behind, and made this test vacuous).
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    const registered = spawnSync("git", ["-C", vault, "worktree", "list"], {
      encoding: "utf-8",
    }).stdout;
    expect(registered).not.toContain(state.worktreePath);
    const branches = spawnSync(
      "git",
      ["-C", vault, "branch", "--list", branchName],
      { encoding: "utf-8" },
    ).stdout;
    expect(branches.trim()).toBe("");
    expect(r.stderr ?? "").not.toContain("unbound variable");
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  test("a helper that dies before writing forensics still leaves an outcome (N3)", () => {
    // An unreadable request makes the helper exit without writing anything;
    // the wrapper's fallback is the only remaining reporter.
    const errorDir = resolveDistillErrorDir(vault);
    const stateFile = path.join(root, "junk.request.json");
    fs.writeFileSync(stateFile, "{not json\n");
    const r = runWrapper(stateFile, errorDir, path.join(root, "cache"));
    expect(r.status).not.toBe(0);
    const outcomes = fs
      .readdirSync(errorDir)
      .filter((f) => f.endsWith(".outcome"));
    expect(outcomes).toHaveLength(1);
    const body = fs.readFileSync(path.join(errorDir, outcomes[0]), "utf-8");
    expect(body.split("\n")[0]).toBe("failed:workspace-build");
    const ledger = fs.readFileSync(
      path.join(errorDir, "failures.log"),
      "utf-8",
    );
    expect(ledger).toContain("failed:workspace-build");
  });
});
