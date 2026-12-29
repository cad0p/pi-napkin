/**
 * Guard tests for the detached workspace-build helper (issue #173, review
 * round 1).
 *
 * The run-state file lives in a writable cache directory and drives git
 * operations plus recursive deletion, so the helper treats it as untrusted
 * input. These tests are the executable form of that claim:
 *
 *   - a crafted record cannot steer a delete outside the cache root
 *     (adversarial review PoC 2),
 *   - a crafted record cannot steer forensics outside the vault's own
 *     error dir,
 *   - two builders cannot build the same request concurrently,
 *   - emit-env refuses an invalid record and survives paths with spaces
 *     and quotes,
 *   - the shipped bundle loads in a tree that has no @earendil-works peer
 *     (functional review blocking finding 1).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  DISTILL_SUBDIR,
  type DistillRunState,
  resolveCacheRoot,
} from "./distill-workspace";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HELPER_TS = path.join(HERE, "create-workspace.ts");
const HELPER_BUNDLE = path.join(HERE, "create-workspace.mjs");
const TSX_BIN = path.join(HERE, "..", "..", "node_modules", ".bin", "tsx");

function makeValidState(vault: string): DistillRunState {
  const cacheRoot = resolveCacheRoot(vault);
  const branchName = "distill/abc123-1796341778";
  const worktreePath = path.join(cacheRoot, "abc123-1796341778");
  const state: DistillRunState = {
    version: 1,
    state: "queued",
    vault,
    configPath: path.join(vault, ".napkin"),
    errorDir: path.join(vault, ".napkin", "distill", "errors"),
    branchName,
    worktreePath,
    sessionForkPath: path.join(worktreePath, DISTILL_SUBDIR, "session.jsonl"),
    sessionFile: path.join(vault, "session.jsonl"),
    snapshotBytes: 10,
    parentCwd: vault,
    maxDurationSecs: 600,
    cacheRoot,
    queuedAt: new Date().toISOString(),
    spawnedByPid: process.pid,
  };
  return state;
}

function writeState(file: string, state: DistillRunState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

function runHelper(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(TSX_BIN, [HELPER_TS, ...args], {
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("create-workspace guards (#173 review round 1)", () => {
  let root: string;
  let vault: string;
  let victim: string;
  let savedXdg: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cwg-"));
    vault = path.join(root, "vault");
    victim = path.join(root, "victim");
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, "precious.md"), "do not delete\n");
    fs.mkdirSync(path.join(vault, ".napkin"), { recursive: true });
    // A real vault has a napkin config; validateRunState now asks napkin to
    // resolve configPath from the vault (nested-layout aware), so a bare
    // directory is not enough.
    fs.writeFileSync(
      path.join(vault, ".napkin", "config.json"),
      JSON.stringify({ vault: { root: ".." }, distill: { enabled: true } }),
    );
    savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(root, "cache");
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a crafted worktreePath outside the cache root is refused and deletes nothing", () => {
    // PoC 2 from the adversarial review: point worktreePath at a victim
    // directory. validateRunState recomputes the path from vault+branch
    // and the containment guard re-checks before any delete.
    const state = makeValidState(vault);
    state.worktreePath = victim;
    state.sessionForkPath = path.join(victim, "session.jsonl");
    const stateFile = path.join(root, "crafted.request.json");
    writeState(stateFile, state);

    const r = runHelper([stateFile]);
    expect(r.status).not.toBe(0);
    // The victim directory and its content survive untouched.
    expect(fs.existsSync(path.join(victim, "precious.md"))).toBe(true);
    expect(fs.readFileSync(path.join(victim, "precious.md"), "utf-8")).toBe(
      "do not delete\n",
    );
    // Forensics land in the vault's own error dir (or nowhere), never next
    // to the victim.
    expect(fs.existsSync(path.join(victim, "failures.log"))).toBe(false);
  });

  test("a crafted record naming ANOTHER run's worktree cannot delete it (N1)", () => {
    // Review round-2 PoC C: containment inside the cache root is not
    // ownership. Build a real "other run" (branch + worktree directory with
    // work in it), then hand the helper a record naming that branch with a
    // field that fails validation. The other run must survive untouched.
    const otherBranch = "distill/abcdef-1700000099";
    const otherWorktree = path.join(
      resolveCacheRoot(vault),
      "abcdef-1700000099",
    );
    fs.mkdirSync(path.join(otherWorktree, DISTILL_SUBDIR), { recursive: true });
    fs.writeFileSync(path.join(otherWorktree, "PRECIOUS.md"), "live work\n");
    const runGit = (args: string[]) =>
      spawnSync("git", ["-C", vault, ...args], { encoding: "utf-8" });
    spawnSync("git", ["-C", vault, "init", "-q", "-b", "main"], {
      encoding: "utf-8",
    });
    fs.writeFileSync(path.join(vault, "seed.md"), "# seed\n");
    spawnSync("git", ["-C", vault, "add", "-A"], { encoding: "utf-8" });
    spawnSync(
      "git",
      [
        "-C",
        vault,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e",
        "commit",
        "-q",
        "-m",
        "seed",
      ],
      { encoding: "utf-8" },
    );
    runGit(["branch", otherBranch]);

    const state = makeValidState(vault);
    state.branchName = otherBranch;
    state.worktreePath = otherWorktree;
    state.sessionForkPath = path.join(
      otherWorktree,
      DISTILL_SUBDIR,
      "session.jsonl",
    );
    state.snapshotBytes = -1; // force validateRunState to fail
    const stateFile = path.join(root, "sibling.request.json");
    writeState(stateFile, state);

    const r = runHelper([stateFile]);
    expect(r.status).not.toBe(0);
    // The other run's worktree and branch are intact.
    expect(
      fs.readFileSync(path.join(otherWorktree, "PRECIOUS.md"), "utf-8"),
    ).toBe("live work\n");
    const branches = spawnSync(
      "git",
      ["-C", vault, "branch", "--list", otherBranch],
      {
        encoding: "utf-8",
      },
    ).stdout;
    expect(branches).toContain(otherBranch);
  });

  test("a crafted errorDir outside the config path is refused and writes nothing there", () => {
    const state = makeValidState(vault);
    state.errorDir = victim;
    const stateFile = path.join(root, "crafted2.request.json");
    writeState(stateFile, state);

    const r = runHelper([stateFile]);
    expect(r.status).not.toBe(0);
    expect(fs.readdirSync(victim)).toEqual(["precious.md"]);
  });

  test("a second builder cannot build the same request while the lock is held", () => {
    const state = makeValidState(vault);
    const stateFile = path.join(root, "locked.request.json");
    writeState(stateFile, state);
    // A live pid (this process) inside a fresh lock dir = held lock.
    const lockDir = `${stateFile}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid));

    const r = runHelper([stateFile]);
    // NOT_OWNER_EXIT: the losing builder stays completely silent — no
    // outcome, no ledger line, no state transition — so it cannot poison
    // the owner's run (review round-2 adversarial N4).
    expect(r.status).toBe(75);
    expect(r.stderr).toContain("another builder holds the lock");
    // Nothing was built and the request is still queued for a later attempt.
    expect(fs.existsSync(state.worktreePath)).toBe(false);
    const after = JSON.parse(
      fs.readFileSync(stateFile, "utf-8"),
    ) as DistillRunState;
    expect(after.state).toBe("queued");
  });

  test("emit-env refuses an invalid record instead of handing paths to the wrapper", () => {
    const state = makeValidState(vault);
    state.cacheRoot = path.join(root, "elsewhere");
    const stateFile = path.join(root, "bad.request.json");
    writeState(stateFile, state);

    const r = runHelper(["--emit-env", stateFile]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("validation failed");
    expect(r.stdout).toBe("");
  });

  test("emit-env shell-quotes paths with spaces and single quotes", () => {
    // A vault path with a space and an apostrophe is legal on every POSIX
    // filesystem; the wrapper evals the emitted assignments, so quoting is
    // load-bearing (review round-1: a naive '...' would break the eval).
    const quotedVault = path.join(root, "vault with space's");
    fs.mkdirSync(path.join(quotedVault, ".napkin"), { recursive: true });
    fs.writeFileSync(
      path.join(quotedVault, ".napkin", "config.json"),
      JSON.stringify({ vault: { root: ".." }, distill: { enabled: true } }),
    );
    const state = makeValidState(quotedVault);
    state.state = "running";
    state.defaultBranch = "main";
    const stateFile = path.join(root, "quoted.request.json");
    writeState(stateFile, state);
    // emit-env reads the prompt the build wrote.
    fs.mkdirSync(path.join(state.worktreePath, DISTILL_SUBDIR), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(state.worktreePath, DISTILL_SUBDIR, "prompt.txt"),
      "prompt with 'quotes' and \"doubles\"\n",
    );

    const r = runHelper(["--emit-env", stateFile]);
    expect(r.status).toBe(0);
    // Round-trip through a real shell: source the assignments, print the
    // values back, and compare with what the state file holds.
    const printed = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\n${r.stdout}\nprintf '%s\\n' "$VAULT" "$WORKTREE" "$PROMPT"`,
      ],
      { encoding: "utf-8" },
    );
    expect(printed.status).toBe(0);
    const [v, w, p] = printed.stdout.split("\n");
    expect(v).toBe(quotedVault);
    expect(w).toBe(state.worktreePath);
    expect(p).toBe("prompt with 'quotes' and \"doubles\"");
  });

  test("the shipped bundle loads without the pi-coding-agent peer", () => {
    // Functional review blocking finding 1: pi installs extensions with
    // peer resolution disabled, so a static pi-coding-agent import killed
    // the helper at module load in production. CI asserts this on the
    // built bundle; the test does the same locally when a bundle exists.
    if (!fs.existsSync(HELPER_BUNDLE)) return; // pnpm build has not run
    const bundle = fs.readFileSync(HELPER_BUNDLE, "utf-8");
    expect(bundle).not.toContain("earendil-works");

    const smoke = path.join(root, "peerless");
    fs.mkdirSync(path.join(smoke, "node_modules", "@cad0p"), {
      recursive: true,
    });
    fs.symlinkSync(
      path.join(HERE, "..", "..", "node_modules", "@cad0p", "napkin"),
      path.join(smoke, "node_modules", "@cad0p", "napkin"),
    );
    fs.copyFileSync(HELPER_BUNDLE, path.join(smoke, "helper.mjs"));
    const r = spawnSync(process.execPath, ["helper.mjs"], {
      cwd: smoke,
      encoding: "utf-8",
      timeout: 60_000,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    expect(out).not.toContain("ERR_MODULE_NOT_FOUND");
    expect(out).not.toContain("Cannot find module");
    // No arguments → the usage exit, which proves the module graph loaded.
    expect(r.status).toBe(2);
    expect(out).toContain("usage: create-workspace.mjs");
  });
});
