import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  cleanupDistillWorkspace,
  cleanupStaleWorktrees,
  createDistillWorkspace,
  createDistillWorktree,
  DISTILL_SUBDIR,
  DistillError,
  type DistillMeta,
  gcRunStateFiles,
  generateDistillBranchName,
  getActiveDistills,
  getDistillState,
  getUnmergedDistillBranches,
  parseWorktreeList,
  RUN_STATE_RETENTION_MS,
  RUNSTATE_LIVE_PID_MAX_AGE_MS,
  readDistillMeta,
  readSessionId,
  removeDistillWorktree,
  resolveCacheRoot,
  runStateHasLivePid,
  runStatePath,
  STALE_META_AGE_MS,
  STALE_WORKTREE_MINUTES,
  sweepStaleWorktrees,
  validateRunState,
  writeRunStateAtomic,
} from "./distill-workspace";

/**
 * Minimal real session file to feed SessionManager.forkFrom. The fork API
 * rejects empty session files; SessionManager only flushes to disk once an
 * assistant message is present (see `_persist` in pi's session-manager.js).
 * We seed with a user/assistant round-trip so the file is on disk and valid.
 */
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
 * Initialize a throwaway git repo with one commit so HEAD resolves. Returns
 * the absolute vault path.
 */
function createGitVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-git-vault-"));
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
  fs.writeFileSync(path.join(dir, "seed.md"), "# seed\n");
  run(["add", "seed.md"]);
  run(["commit", "-q", "-m", "seed"]);
  return dir;
}

describe("generateDistillBranchName", () => {
  test("format: distill/<hex6>-<epoch>", () => {
    const name = generateDistillBranchName(new Date(1_000_000_000 * 1000));
    expect(name).toMatch(/^distill\/[0-9a-f]{6}-1000000000$/);
  });

  test("accepts explicit nonce for deterministic testing", () => {
    const name = generateDistillBranchName(
      new Date(1_700_000_000 * 1000),
      "deadbe",
    );
    expect(name).toBe("distill/deadbe-1700000000");
  });

  test("two calls in the same second differ (random nonce)", () => {
    const now = new Date();
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      seen.add(generateDistillBranchName(now));
    }
    // Collision with 24 bits of entropy in 50 draws is <1 in 700M \u2014 flake-proof.
    expect(seen.size).toBe(50);
  });
});

describe("resolveCacheRoot (XDG cache placement)", () => {
  // Guard the XDG_CACHE_HOME env var so tests don't leak mutations across
  // the suite (other tests rely on the host's default cache behaviour).
  let savedXdg: string | undefined;
  beforeEach(() => {
    savedXdg = process.env.XDG_CACHE_HOME;
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
  });

  test("respects $XDG_CACHE_HOME when set", () => {
    const fakeCache = fs.mkdtempSync(path.join(os.tmpdir(), "xdg-cache-"));
    try {
      process.env.XDG_CACHE_HOME = fakeCache;
      const root = resolveCacheRoot("/some/vault");
      expect(
        root.startsWith(`${fakeCache}${path.sep}napkin-distill${path.sep}`),
      ).toBe(true);
    } finally {
      fs.rmSync(fakeCache, { recursive: true, force: true });
    }
  });

  test("falls back to $HOME/.cache when XDG_CACHE_HOME is unset", () => {
    delete process.env.XDG_CACHE_HOME;
    const root = resolveCacheRoot("/some/vault");
    const expectedPrefix = path.join(os.homedir(), ".cache", "napkin-distill");
    expect(root.startsWith(`${expectedPrefix}${path.sep}`)).toBe(true);
  });

  test("empty XDG_CACHE_HOME is treated as unset (falsy) \u2014 falls back to ~/.cache", () => {
    // `process.env.XDG_CACHE_HOME || path.join(...)` treats `""` as falsy.
    // Pinned so a future refactor doesn't change the guard to `!==
    // undefined` and silently plant worktrees in the current directory.
    process.env.XDG_CACHE_HOME = "";
    const root = resolveCacheRoot("/some/vault");
    const expectedPrefix = path.join(os.homedir(), ".cache", "napkin-distill");
    expect(root.startsWith(`${expectedPrefix}${path.sep}`)).toBe(true);
  });

  test("vault-hash is stable per contentPath (same input \u2192 same hash)", () => {
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const a = resolveCacheRoot("/home/user/my-vault");
    const b = resolveCacheRoot("/home/user/my-vault");
    expect(a).toBe(b);
  });

  test("vault-hash differs across distinct contentPaths (collision-resistant)", () => {
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const a = resolveCacheRoot("/home/user/vault-a");
    const b = resolveCacheRoot("/home/user/vault-b");
    expect(a).not.toBe(b);
  });

  test("vault-hash is 16 hex chars", () => {
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const root = resolveCacheRoot("/home/user/my-vault");
    const hash = path.basename(root);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
  });

  test("layout is $cacheHome/napkin-distill/<hash>", () => {
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const root = resolveCacheRoot("/home/user/vault");
    expect(path.dirname(root)).toBe(path.join("/tmp/xdg", "napkin-distill"));
  });

  test("symlinked vault path hashes the same as its realpath (R4-L-1)", () => {
    // Symlinked content paths (e.g. `~/workplace` → `/workplace/pcad` on
    // Amazon cloud desktops) must resolve to the same cache dir as the
    // underlying realpath so a single vault doesn't end up with two
    // parallel worktree trees depending on which path the caller happened
    // to pass.
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "realpath-target-"));
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "realpath-link-"));
    try {
      const target = path.join(realDir, "vault");
      fs.mkdirSync(target);
      const symlink = path.join(linkDir, "vault-link");
      fs.symlinkSync(target, symlink);

      const viaReal = resolveCacheRoot(target);
      const viaLink = resolveCacheRoot(symlink);
      expect(viaLink).toBe(viaReal);
    } finally {
      fs.rmSync(realDir, { recursive: true, force: true });
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  });

  test("broken symlink falls back to the raw path (R4-L-1)", () => {
    // Readable guarantee: realpath failure must NOT throw out of
    // `resolveCacheRoot` — it's called from status / spawn paths that
    // have to stay reliable even on weird filesystems.
    process.env.XDG_CACHE_HOME = "/tmp/xdg";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broken-link-"));
    try {
      const symlink = path.join(dir, "dangling");
      fs.symlinkSync(path.join(dir, "does-not-exist"), symlink);

      // Should not throw; should produce the same hash as passing the raw
      // symlink path (fallback branch).
      const root = resolveCacheRoot(symlink);
      expect(root.startsWith(path.join("/tmp/xdg", "napkin-distill"))).toBe(
        true,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createDistillWorktree", () => {
  let vault: string;

  beforeEach(() => {
    vault = createGitVault();
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("creates a git worktree on a fresh branch rooted at HEAD", () => {
    const branch = generateDistillBranchName();
    const wt = path.join(vault, "test-worktrees", "wt1");
    createDistillWorktree(vault, branch, wt);

    // Seed file from parent commit is present in the worktree.
    expect(fs.existsSync(path.join(wt, "seed.md"))).toBe(true);
    // And git knows about the branch.
    const list = spawnSync(
      "git",
      ["-C", vault, "worktree", "list", "--porcelain"],
      { encoding: "utf-8" },
    ).stdout;
    expect(list).toContain(branch);

    removeDistillWorktree(vault, wt, branch);
  });

  test("throws DistillError if vault has no .git", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "no-git-"));
    try {
      expect(() =>
        createDistillWorktree(noGit, "distill/aa-1", path.join(noGit, "wt")),
      ).toThrow(DistillError);
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("FB-2: throws DistillError with helpful message if vault repo has no commits (HEAD unresolvable)", () => {
    // Pre-FB-2 `git worktree add ... HEAD` would bubble up the raw
    // 'fatal: invalid reference: HEAD' (exit 128) as a generic
    // DistillError message. Now we pre-validate and throw a targeted
    // message the shutdown handler / interval handler logs instead.
    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "empty-repo-"));
    try {
      // git init but NO commit — HEAD points at refs/heads/main but
      // refs/heads/main does not exist.
      spawnSync("git", ["-C", emptyRepo, "init", "-q", "-b", "main"], {
        encoding: "utf-8",
      });
      expect(() =>
        createDistillWorktree(
          emptyRepo,
          "distill/fb2-1",
          path.join(emptyRepo, "wt"),
        ),
      ).toThrow(DistillError);
      // Confirm the message is the FB-2 diagnostic, not the raw git exit.
      try {
        createDistillWorktree(
          emptyRepo,
          "distill/fb2-2",
          path.join(emptyRepo, "wt2"),
        );
        throw new Error("expected throw");
      } catch (err) {
        expect(err).toBeInstanceOf(DistillError);
        expect((err as Error).message).toMatch(/no commits yet/);
        expect((err as Error).message).toMatch(/HEAD unresolvable/);
      }
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  test("throws DistillError if branch name already taken", () => {
    const branch = generateDistillBranchName();
    const wt1 = path.join(vault, "test-worktrees", "wt1");
    createDistillWorktree(vault, branch, wt1);
    try {
      const wt2 = path.join(vault, "test-worktrees", "wt2");
      expect(() => createDistillWorktree(vault, branch, wt2)).toThrow(
        DistillError,
      );
    } finally {
      removeDistillWorktree(vault, wt1, branch);
    }
  });
});

describe("removeDistillWorktree", () => {
  let vault: string;

  beforeEach(() => {
    vault = createGitVault();
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("removes worktree + branch", () => {
    const branch = generateDistillBranchName();
    const wt = path.join(vault, "test-worktrees", "wt");
    createDistillWorktree(vault, branch, wt);
    expect(fs.existsSync(wt)).toBe(true);

    removeDistillWorktree(vault, wt, branch);

    expect(fs.existsSync(wt)).toBe(false);
    const branches = spawnSync("git", ["-C", vault, "branch"], {
      encoding: "utf-8",
    }).stdout;
    expect(branches).not.toContain(branch);
  });

  test("is idempotent on missing paths / branches", () => {
    expect(() =>
      removeDistillWorktree(vault, "/tmp/does-not-exist", "distill/zz-1"),
    ).not.toThrow();
  });

  test("no-ops cleanly if vault is gone", () => {
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), "gone-"));
    fs.rmSync(gone, { recursive: true, force: true });
    expect(() =>
      removeDistillWorktree(gone, "/tmp/wt", "distill/zz-1"),
    ).not.toThrow();
  });

  // POST-CONV-4: rmdir parent vault-hash dir after last leaf removed.
  test("keeps parent dir when other distills exist; rmdirs it on last leaf", () => {
    const parent = path.join(vault, "test-worktrees");
    const branch1 = generateDistillBranchName();
    const branch2 = generateDistillBranchName();
    // Branch names are time-seeded; ensure they differ.
    expect(branch1).not.toBe(branch2);
    const wt1 = path.join(parent, "wt-1");
    const wt2 = path.join(parent, "wt-2");
    createDistillWorktree(vault, branch1, wt1);
    createDistillWorktree(vault, branch2, wt2);
    expect(fs.existsSync(parent)).toBe(true);

    // Removing the first leaf must NOT rmdir the parent — wt2 still lives.
    removeDistillWorktree(vault, wt1, branch1);
    expect(fs.existsSync(wt1)).toBe(false);
    expect(fs.existsSync(parent)).toBe(true);

    // Removing the last leaf rmdirs the now-empty parent.
    removeDistillWorktree(vault, wt2, branch2);
    expect(fs.existsSync(wt2)).toBe(false);
    expect(fs.existsSync(parent)).toBe(false);
  });
});

describe("createDistillWorkspace", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;
  const workspaces: { worktreePath: string; branchName: string }[] = [];

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "distill-workspace-test-src-"),
    );
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    for (const w of workspaces) {
      cleanupDistillWorkspace(vault, w);
    }
    workspaces.length = 0;
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  function track<T extends { worktreePath: string; branchName: string }>(
    w: T,
  ): T {
    workspaces.push({ worktreePath: w.worktreePath, branchName: w.branchName });
    return w;
  }

  test("creates <wt>/.napkin/distill/ with session.jsonl and meta.json", () => {
    const w = track(createDistillWorkspace(vault, sourceSession, sessionDir));

    expect(fs.existsSync(w.worktreePath)).toBe(true);
    expect(fs.existsSync(w.sessionForkPath)).toBe(true);
    expect(fs.existsSync(w.metaPath)).toBe(true);

    // The distill subdir layout is stable.
    const distillDir = path.join(w.worktreePath, DISTILL_SUBDIR);
    expect(path.dirname(w.sessionForkPath)).toBe(distillDir);
    expect(path.dirname(w.metaPath)).toBe(distillDir);
    expect(path.basename(w.sessionForkPath)).toBe("session.jsonl");
    expect(path.basename(w.metaPath)).toBe("meta.json");
  });

  test("worktree lives under XDG cache / napkin-distill / vault-hash, not inside vault", () => {
    // Worktrees must be placed OUTSIDE the vault (see `resolveCacheRoot`
    // docstring) to avoid cloud-sync pollution, plugin re-indexing, and
    // autocommit-cron noise. We pin the expected layout here.
    const w = track(createDistillWorkspace(vault, sourceSession, sessionDir));
    const expectedPrefix = resolveCacheRoot(vault);
    expect(w.worktreePath.startsWith(expectedPrefix + path.sep)).toBe(true);
    // Belt-and-braces: confirm the worktree is NOT nested inside the vault.
    expect(w.worktreePath.startsWith(vault + path.sep)).toBe(false);
  });

  test("meta.json has all DistillMeta fields", () => {
    const w = track(createDistillWorkspace(vault, sourceSession, sessionDir));
    const meta = JSON.parse(
      fs.readFileSync(w.metaPath, "utf-8"),
    ) as DistillMeta;

    expect(meta.pid).toBe(process.pid);
    expect(meta.vault).toBe(vault);
    expect(meta.branch).toBe(w.branchName);
    expect(meta.parentSession).toBe(sourceSession);

    const parsed = new Date(meta.startedAt);
    expect(parsed.toISOString()).toBe(meta.startedAt);
    expect(Date.now() - parsed.getTime()).toBeLessThan(5000);
  });

  test("branch name matches distill/<hex>-<epoch> shape", () => {
    const w = track(createDistillWorkspace(vault, sourceSession, sessionDir));
    expect(w.branchName).toMatch(/^distill\/[0-9a-f]{6}-\d{10}$/);
  });

  test("POST-R6-CACHE: fork header cwd is parentCwd, not worktreePath", () => {
    // Cache parity: pi rebuilds the system prompt with `Current working
    // directory: <header.cwd>`. If the distill's fork header carries the
    // worktree path, the system prompt diverges from the parent's and
    // every conversation message gets re-encoded (cache miss for the
    // entire prefix). Forking with parentCwd keeps prefixes byte-identical
    // so Anthropic-style prompt caching hits across the parent→distill
    // boundary.
    const parentCwd = sessionDir;
    const w = track(createDistillWorkspace(vault, sourceSession, parentCwd));
    const firstLine = fs
      .readFileSync(w.sessionForkPath, "utf-8")
      .split("\n")[0];
    const header = JSON.parse(firstLine) as { cwd: string };
    expect(header.cwd).toBe(parentCwd);
    expect(header.cwd).not.toBe(w.worktreePath);
  });

  test("two workspaces from the same session are independent", () => {
    const a = track(createDistillWorkspace(vault, sourceSession, sessionDir));
    const b = track(createDistillWorkspace(vault, sourceSession, sessionDir));

    expect(a.worktreePath).not.toBe(b.worktreePath);
    expect(a.branchName).not.toBe(b.branchName);
    expect(a.sessionForkPath).not.toBe(b.sessionForkPath);

    // Both worktrees and branches present in git.
    const list = spawnSync(
      "git",
      ["-C", vault, "worktree", "list", "--porcelain"],
      { encoding: "utf-8" },
    ).stdout;
    expect(list).toContain(a.branchName);
    expect(list).toContain(b.branchName);
  });

  test("throws DistillError if vault is not a git repo", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "no-git-vault-"));
    try {
      expect(() =>
        createDistillWorkspace(noGit, sourceSession, sessionDir),
      ).toThrow(DistillError);
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("throws DistillError if parentCwd is relative (R7-SC-12)", () => {
    // POST-R6-CACHE: parentCwd is load-bearing for prompt-cache
    // parity. A relative path would silently fail at the wrapper's
    // `cd $PARENT_CWD || exit 1` step (UI-silent, error log only).
    // Validate up-front so the caller gets a clear DistillError.
    expect(() =>
      createDistillWorkspace(vault, sourceSession, "some/relative/path"),
    ).toThrow(DistillError);
    expect(() => createDistillWorkspace(vault, sourceSession, "")).toThrow(
      DistillError,
    );
  });

  test("throws DistillError if parentCwd does not exist (R7-SC-12)", () => {
    expect(() =>
      createDistillWorkspace(
        vault,
        sourceSession,
        "/tmp/does-not-exist-parent-cwd-test-12345",
      ),
    ).toThrow(DistillError);
  });

  test("throws if sourceSessionFile does not exist, cleaning up worktree", () => {
    const before = spawnSync("git", ["-C", vault, "branch"], {
      encoding: "utf-8",
    }).stdout;
    expect(() =>
      createDistillWorkspace(vault, "/tmp/does-not-exist.jsonl", sessionDir),
    ).toThrow();
    const after = spawnSync("git", ["-C", vault, "branch"], {
      encoding: "utf-8",
    }).stdout;
    // No distill branch left behind.
    expect(after.match(/distill\//g)).toBeNull();
    expect(before).toBe(after);
  });
});

describe("cleanupDistillWorkspace", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-ws-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("removes worktree tree and branch", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    expect(fs.existsSync(w.worktreePath)).toBe(true);

    cleanupDistillWorkspace(vault, w);

    expect(fs.existsSync(w.worktreePath)).toBe(false);
    const branches = spawnSync("git", ["-C", vault, "branch"], {
      encoding: "utf-8",
    }).stdout;
    expect(branches).not.toContain(w.branchName);
  });

  test("is idempotent (double-cleanup is safe)", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    cleanupDistillWorkspace(vault, w);
    expect(() => cleanupDistillWorkspace(vault, w)).not.toThrow();
  });
});

describe("readDistillMeta", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "read-meta-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("returns parsed meta for a real workspace", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    try {
      const meta = readDistillMeta(w.worktreePath);
      expect(meta).not.toBeNull();
      expect(meta?.branch).toBe(w.branchName);
      expect(meta?.vault).toBe(vault);
      expect(meta?.pid).toBe(process.pid);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("returns null for missing path", () => {
    expect(readDistillMeta(`/tmp/nope-${Date.now()}`)).toBeNull();
  });

  test("returns null for workspace without meta.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-meta-test-"));
    try {
      fs.mkdirSync(path.join(dir, DISTILL_SUBDIR), { recursive: true });
      expect(readDistillMeta(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns null for malformed meta.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bad-meta-test-"));
    try {
      fs.mkdirSync(path.join(dir, DISTILL_SUBDIR), { recursive: true });
      fs.writeFileSync(
        path.join(dir, DISTILL_SUBDIR, "meta.json"),
        "{ not valid json",
      );
      expect(readDistillMeta(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns null when required fields are missing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "partial-meta-test-"));
    try {
      fs.mkdirSync(path.join(dir, DISTILL_SUBDIR), { recursive: true });
      fs.writeFileSync(
        path.join(dir, DISTILL_SUBDIR, "meta.json"),
        JSON.stringify({ pid: 123 }),
      );
      expect(readDistillMeta(dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Pick a pid that is not currently alive. We scan downward from 999999 so
 * we don't flake on systems where pid_max is low. Signal 0 throws ESRCH
 * when the pid is dead.
 */
function findDeadPid(): number {
  for (let pid = 999_999; pid > 1000; pid -= 1) {
    try {
      process.kill(pid, 0);
      // alive — keep scanning
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ESRCH") return pid;
      // EPERM means it exists but we can't signal it — skip
    }
  }
  throw new Error("could not locate a dead pid in test range");
}

describe("parseWorktreeList", () => {
  test("parses main + branched worktree entries", () => {
    const input = [
      "worktree /tmp/vault",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /home/user/.cache/napkin-distill/abc1234567890def/aa-1",
      "HEAD def456",
      "branch refs/heads/distill/aa-1",
      "",
    ].join("\n");
    const parsed = parseWorktreeList(input);
    expect(parsed).toEqual([
      { path: "/tmp/vault", branch: "main" },
      {
        path: "/home/user/.cache/napkin-distill/abc1234567890def/aa-1",
        branch: "distill/aa-1",
      },
    ]);
  });

  test("skips detached-HEAD entries (no branch line)", () => {
    const input = [
      "worktree /tmp/detached",
      "HEAD abc123",
      "detached",
      "",
    ].join("\n");
    expect(parseWorktreeList(input)).toEqual([]);
  });

  test("handles trailing record without blank line", () => {
    const input = [
      "worktree /tmp/v",
      "HEAD a",
      "branch refs/heads/distill/x-1",
    ].join("\n");
    expect(parseWorktreeList(input)).toEqual([
      { path: "/tmp/v", branch: "distill/x-1" },
    ]);
  });
});

describe("readSessionId", () => {
  test("reads only the header line even when the session file exceeds the string limit", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-header-"));
    try {
      const file = path.join(dir, "session.jsonl");
      const header = JSON.stringify({
        type: "session",
        version: 3,
        id: "01JTESTSESSION",
        timestamp: new Date().toISOString(),
        cwd: dir,
      });
      fs.writeFileSync(file, `${header}\n`);
      // Sparse truncation makes the file larger than V8's maximum string
      // length without allocating half a gigabyte on disk. The pre-fix
      // implementation used readFileSync(..., "utf-8") and threw
      // ERR_STRING_TOO_LONG before the wrapper was ever spawned.
      fs.truncateSync(file, 540 * 1024 * 1024);
      expect(fs.statSync(file).size).toBeGreaterThan(536_870_888);
      expect(readSessionId(file)).toBe("01JTESTSESSION");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns undefined for a missing or malformed header", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-header-bad-"));
    try {
      const missing = path.join(dir, "missing.jsonl");
      expect(readSessionId(missing)).toBeUndefined();
      const malformed = path.join(dir, "malformed.jsonl");
      fs.writeFileSync(malformed, "not json\n");
      expect(readSessionId(malformed)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cleanupStaleWorktrees", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;
  // Issue #196: the sweep reclaims a worktree but not the per-vault cache dir
  // that held it, so these tests used to drop (empty) vault-hash dirs into the
  // developer's real `~/.cache/napkin-distill`. Each test now pins
  // `XDG_CACHE_HOME` inside its own temp dir; the value is restored in the
  // afterEach and the dir goes away with `sessionDir`.
  let savedXdgCacheHome: string | undefined;

  beforeEach(() => {
    savedXdgCacheHome = process.env.XDG_CACHE_HOME;
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "stale-wt-src-"));
    // realpath keeps the cache root on the same spelling `git worktree list`
    // reports: on macOS `os.tmpdir()` is the `/var` symlink, and a raw
    // `/var/…` cache root would disagree with git's `/private/var/…`.
    process.env.XDG_CACHE_HOME = path.join(
      fs.realpathSync(sessionDir),
      "cache",
    );
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  function runGitChecked(cwd: string, args: string[]): void {
    const r = spawnSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    }
  }

  function prepareSquashIntegratedWorkspace(): ReturnType<
    typeof createDistillWorkspace
  > {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.writeFileSync(path.join(w.worktreePath, "unique.md"), "unique\n");
    runGitChecked(w.worktreePath, ["add", "unique.md"]);
    runGitChecked(w.worktreePath, ["commit", "-q", "-m", "unique"]);

    // Landing through a squash commit copies the content to main without
    // making the distill branch tip an ancestor of main.
    fs.writeFileSync(path.join(vault, "unique.md"), "unique\n");
    runGitChecked(vault, ["add", "unique.md"]);
    runGitChecked(vault, ["commit", "-q", "-m", "squash unique"]);
    const ancestry = spawnSync(
      "git",
      ["-C", vault, "merge-base", "--is-ancestor", w.branchName, "main"],
      { encoding: "utf-8" },
    );
    expect(ancestry.status).not.toBe(0);

    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    meta.finishedAt = new Date().toISOString();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    return w;
  }

  afterEach(() => {
    if (savedXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdgCacheHome;
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("no-op when vault has no .git (returns 0)", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "no-git-vault-"));
    try {
      expect(cleanupStaleWorktrees({ contentPath: noGit })).toBe(0);
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("leaves a live worktree alone (pid = self)", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // createDistillWorkspace already sets meta.pid to process.pid.
    try {
      const removed = cleanupStaleWorktrees({ contentPath: vault });
      expect(removed).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("removes a worktree whose pid is dead", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // Overwrite meta.json with a dead pid.
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const removed = cleanupStaleWorktrees({ contentPath: vault });
    expect(removed).toBe(1);
    expect(fs.existsSync(w.worktreePath)).toBe(false);
    const branches = spawnSync("git", ["-C", vault, "branch"], {
      encoding: "utf-8",
    }).stdout;
    expect(branches).not.toContain(w.branchName);
  });

  test("keeps a fresh worktree whose meta.json is missing (create race), removes it when old", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.rmSync(w.metaPath);

    try {
      // A concurrent spawn-time sweep can observe the interval after
      // git worktree add but before createDistillWorkspace writes meta.json.
      // Freshness must protect that in-progress creation.
      expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);

      const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
      fs.utimesSync(w.worktreePath, old, old);
      expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(1);
      expect(fs.existsSync(w.worktreePath)).toBe(false);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  // #173: since the workspace build runs in the detached helper, a missing
  // meta.json is the NORMAL state of a build in progress — the sweep
  // consults the run-state file before the freshness fallback. A
  // non-terminal state naming a live pid is an owned build (never reaped);
  // the same state with every recorded pid dead is a crashed build the
  // sweep reclaims immediately, without waiting out the 60-minute fallback.

  function writeBuildInProgressState(
    w: ReturnType<typeof createDistillWorkspace>,
    pids: { wrapperPid: number; buildPid: number; spawnedByPid: number },
  ): string {
    const stateFile = runStatePath(resolveCacheRoot(vault), w.branchName);
    writeRunStateAtomic(stateFile, {
      version: 1,
      state: "building",
      vault,
      configPath: vault,
      errorDir: vault,
      branchName: w.branchName,
      worktreePath: w.worktreePath,
      sessionForkPath: w.sessionForkPath,
      sessionFile: sourceSession,
      snapshotBytes: 0,
      parentCwd: sessionDir,
      maxDurationSecs: 600,
      cacheRoot: resolveCacheRoot(vault),
      queuedAt: new Date().toISOString(),
      spawnedByPid: pids.spawnedByPid,
      buildPid: pids.buildPid,
      wrapperPid: pids.wrapperPid,
    });
    return stateFile;
  }

  test("missing-meta worktree with a crashed build (all state pids dead) is reaped even when fresh", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.rmSync(w.metaPath);
    const stateFile = writeBuildInProgressState(w, {
      wrapperPid: findDeadPid(),
      buildPid: findDeadPid(),
      spawnedByPid: findDeadPid(),
    });

    try {
      // No mtime backdating: the pre-#173 freshness rule would keep this
      // entry for an hour. The dead-pids run-state is the stale-lock
      // recovery path that reclaims it immediately.
      const result = sweepStaleWorktrees({ contentPath: vault });
      expect(result.removed).toBe(1);
      expect(fs.existsSync(w.worktreePath)).toBe(false);
    } finally {
      cleanupDistillWorkspace(vault, w);
      fs.rmSync(stateFile, { force: true });
    }
  });

  test("missing-meta worktree whose run-state names a live pid is kept as a build in progress", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.rmSync(w.metaPath);
    const stateFile = writeBuildInProgressState(w, {
      wrapperPid: process.pid, // the live test process stands in for the wrapper
      buildPid: findDeadPid(),
      spawnedByPid: findDeadPid(),
    });

    try {
      const result = sweepStaleWorktrees({ contentPath: vault });
      expect(result.removed).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      expect(result.kept).toEqual([
        {
          path: w.worktreePath,
          branch: w.branchName,
          reason: "workspace build in progress (state building)",
        },
      ]);
    } finally {
      cleanupDistillWorkspace(vault, w);
      fs.rmSync(stateFile, { force: true });
    }
  });

  test("removes a never-started worktree whose meta.json is beyond the wrapper-start grace", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // Backdate meta.json by ~2 hours. There is no wrapper-installed napkin
    // shim, which is the incident shape: meta + fork only, pid still parent.
    const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(w.metaPath, old, old);

    const removed = cleanupStaleWorktrees({ contentPath: vault });
    expect(removed).toBe(1);
    expect(fs.existsSync(w.worktreePath)).toBe(false);
  });

  test("keeps an old live-pid worktree once the wrapper shim exists", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // The wrapper installs this shim before invoking pi. Once present, age
    // alone must not clobber a slow-but-live distill whose configured duration
    // exceeds the legacy one-hour fallback.
    const shimDir = path.join(w.worktreePath, DISTILL_SUBDIR, "bin");
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(path.join(shimDir, "napkin"), "#!/bin/sh\n");
    const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(w.metaPath, old, old);

    try {
      const removed = cleanupStaleWorktrees({ contentPath: vault });
      expect(removed).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("removes a merged worktree when meta says finished, even if its recorded pid is alive", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    // Keep the pid live (this test process) to pin the requirement that a
    // still-live parent session must not protect a finished distill.
    meta.pid = process.pid;
    meta.finishedAt = new Date().toISOString();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const removed = cleanupStaleWorktrees({ contentPath: vault });
    expect(removed).toBe(1);
    expect(fs.existsSync(w.worktreePath)).toBe(false);
  });

  test("removes a merged worktree with only the race-proof finished marker", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    // Keep the pid live and omit meta.finishedAt: this is the lost-update
    // shape if the parent-side pid rewrite races the wrapper's meta write.
    meta.pid = process.pid;
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    fs.writeFileSync(`${w.metaPath}.finished`, `${new Date().toISOString()}\n`);

    expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(1);
    expect(fs.existsSync(w.worktreePath)).toBe(false);
  });

  test("never removes a worktree whose distill branch has unmerged commits", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // Put a unique commit on the distill branch. Squash-merging does not make
    // a branch an ancestor either, so the sweep's ancestry gate is
    // deliberately conservative: unique ref tips are never sacrificed.
    fs.writeFileSync(path.join(w.worktreePath, "unique.md"), "unique\n");
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    for (const args of [
      ["add", "unique.md"],
      ["commit", "-q", "-m", "unique"],
    ]) {
      const r = spawnSync("git", args, {
        cwd: w.worktreePath,
        env,
        encoding: "utf-8",
      });
      if (r.status !== 0) throw new Error(r.stderr);
    }
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    meta.finishedAt = new Date().toISOString();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    try {
      const removed = cleanupStaleWorktrees({ contentPath: vault });
      expect(removed).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      const branch = spawnSync(
        "git",
        [
          "-C",
          vault,
          "branch",
          "--list",
          w.branchName,
          "--format=%(refname:short)",
        ],
        { encoding: "utf-8" },
      ).stdout.trim();
      expect(branch).toBe(w.branchName);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("never removes a finished ancestral worktree with untracked distill output", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.writeFileSync(
      path.join(w.worktreePath, "uncommitted-note.md"),
      "only copy\n",
    );
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    meta.finishedAt = new Date().toISOString();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    try {
      expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      expect(
        fs.existsSync(path.join(w.worktreePath, "uncommitted-note.md")),
      ).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("never removes a finished ancestral worktree with modified tracked output", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.appendFileSync(path.join(w.worktreePath, "seed.md"), "distill edit\n");
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    meta.finishedAt = new Date().toISOString();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    try {
      expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      expect(
        fs.readFileSync(path.join(w.worktreePath, "seed.md"), "utf-8"),
      ).toContain("distill edit");
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("keeps a finished, clean squash-integrated branch and reports it", () => {
    // The conservative removal proof is ancestry only. A squash-merged
    // branch tip is deliberately not an ancestor of main, so the sweep must
    // keep it (a follow-up issue tracks proving squash integration).
    const w = prepareSquashIntegratedWorkspace();

    try {
      const result = sweepStaleWorktrees({ contentPath: vault });
      expect(result.removed).toBe(0);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      expect(result.kept).toEqual([
        {
          path: w.worktreePath,
          branch: w.branchName,
          reason:
            "branch head is not an ancestor of the default branch (unmerged or squash-merged)",
        },
      ]);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("dry run reports what it would remove without deleting anything", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    try {
      const result = sweepStaleWorktrees(
        { contentPath: vault },
        { dryRun: true },
      );
      expect(result.removed).toBe(1);
      expect(result.removedPaths).toEqual([w.worktreePath]);
      expect(fs.existsSync(w.worktreePath)).toBe(true);
      const branch = spawnSync(
        "git",
        ["-C", vault, "branch", "--list", w.branchName],
        { encoding: "utf-8" },
      ).stdout;
      expect(branch).toContain(w.branchName);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("sweeps through a symlinked cache root (macOS /var → /private/var shape)", () => {
    // git records the physical path of a worktree, while the cache root is
    // built from the configured (possibly symlinked) $XDG_CACHE_HOME. macOS
    // tmpdirs are exactly this shape: /var/folders/… is recorded by git as
    // /private/var/folders/…, so a lexical containment check keeps every
    // entry. The sweep must canonicalise both sides before comparing.
    const realCache = fs.mkdtempSync(
      path.join(os.tmpdir(), "stale-wt-cache-real-"),
    );
    const linkCache = `${realCache}-link`;
    fs.symlinkSync(realCache, linkCache, "dir");
    const savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = linkCache;
    let w: ReturnType<typeof createDistillWorkspace> | undefined;
    try {
      w = createDistillWorkspace(vault, sourceSession, sessionDir);
      // The worktree was requested through the symlinked root; git reports
      // the physical one. The two spellings must still be recognised.
      expect(w.worktreePath.startsWith(linkCache)).toBe(true);
      const meta = readDistillMeta(w.worktreePath);
      if (!meta) throw new Error("meta expected");
      meta.pid = findDeadPid();
      fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

      expect(cleanupStaleWorktrees({ contentPath: vault })).toBe(1);
      expect(fs.existsSync(w.worktreePath)).toBe(false);
    } finally {
      // Assigning `undefined` to process.env stores the string "undefined",
      // which would poison every later test's cache root.
      if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = savedXdg;
      if (w && fs.existsSync(w.worktreePath)) cleanupDistillWorkspace(vault, w);
      fs.rmSync(linkCache, { force: true });
      fs.rmSync(realCache, { recursive: true, force: true });
    }
  });

  test("prunes a registration whose worktree directory is gone and deletes its branch", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // Out-of-band deletion (manual cache cleanup, earlier partial sweep).
    fs.rmSync(w.worktreePath, { recursive: true, force: true });

    const result = sweepStaleWorktrees({ contentPath: vault });
    expect(result.removed).toBe(1);
    expect(result.kept).toEqual([]);
    const list = spawnSync("git", ["-C", vault, "worktree", "list"], {
      encoding: "utf-8",
    }).stdout;
    expect(list).not.toContain(w.worktreePath);
    const branch = spawnSync(
      "git",
      ["-C", vault, "branch", "--list", w.branchName],
      { encoding: "utf-8" },
    ).stdout;
    expect(branch.trim()).toBe("");
  });

  test("ignores non-distill-branch worktrees", () => {
    // Create a sibling worktree on a branch NOT under `distill/`.
    const other = path.join(vault, "other-wt");
    const res = spawnSync(
      "git",
      ["-C", vault, "worktree", "add", "-b", "feature/xyz", other, "HEAD"],
      { encoding: "utf-8" },
    );
    if (res.status !== 0) {
      throw new Error(`worktree setup failed: ${res.stderr}`);
    }
    try {
      const removed = cleanupStaleWorktrees({ contentPath: vault });
      expect(removed).toBe(0);
      expect(fs.existsSync(other)).toBe(true);
    } finally {
      spawnSync("git", ["-C", vault, "worktree", "remove", "--force", other]);
      spawnSync("git", ["-C", vault, "branch", "-D", "feature/xyz"]);
    }
  });

  test("sweeps mixed state: live, dead-pid, missing-meta, feature-branch", () => {
    // live: untouched meta.pid (self)
    const live = createDistillWorkspace(vault, sourceSession, sessionDir);
    // dead-pid
    const deadPid = createDistillWorkspace(vault, sourceSession, sessionDir);
    const meta = readDistillMeta(deadPid.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    fs.writeFileSync(deadPid.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    // missing-meta, old enough not to be the concurrent-create race window
    const missing = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.rmSync(missing.metaPath);
    const old = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(missing.worktreePath, old, old);
    // feature-branch (not touched)
    const feat = path.join(vault, "feat-wt");
    const addRes = spawnSync(
      "git",
      ["-C", vault, "worktree", "add", "-b", "feature/unrelated", feat, "HEAD"],
      { encoding: "utf-8" },
    );
    if (addRes.status !== 0) {
      throw new Error(`worktree setup failed: ${addRes.stderr}`);
    }

    try {
      const removed = cleanupStaleWorktrees({ contentPath: vault });
      expect(removed).toBe(2);
      expect(fs.existsSync(live.worktreePath)).toBe(true);
      expect(fs.existsSync(deadPid.worktreePath)).toBe(false);
      expect(fs.existsSync(missing.worktreePath)).toBe(false);
      expect(fs.existsSync(feat)).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, live);
      spawnSync("git", ["-C", vault, "worktree", "remove", "--force", feat]);
      spawnSync("git", ["-C", vault, "branch", "-D", "feature/unrelated"]);
    }
  });
});

describe("STALE_WORKTREE_MINUTES constant", () => {
  test("STALE_META_AGE_MS equals minutes * 60 * 1000", () => {
    expect(STALE_META_AGE_MS).toBe(STALE_WORKTREE_MINUTES * 60 * 1000);
  });

  test("threshold is 60 minutes (documented default)", () => {
    expect(STALE_WORKTREE_MINUTES).toBe(60);
  });
});

describe("createDistillWorkspace records startSha", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "startsha-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("meta.json.startSha matches vault HEAD at create-time", () => {
    const headRes = spawnSync("git", ["-C", vault, "rev-parse", "HEAD"], {
      encoding: "utf-8",
    });
    const expectedSha = headRes.stdout.trim();

    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    try {
      const meta = readDistillMeta(w.worktreePath);
      expect(meta).not.toBeNull();
      expect(meta?.startSha).toBe(expectedSha);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });
});

describe("getActiveDistills", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;
  const toCleanup: { worktreePath: string; branchName: string }[] = [];

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "active-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    for (const w of toCleanup) {
      try {
        cleanupDistillWorkspace(vault, w);
      } catch {
        // ignore — test teardown only
      }
    }
    toCleanup.length = 0;
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("returns [] when vault has no .git", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "no-git-active-"));
    try {
      expect(getActiveDistills({ contentPath: noGit })).toEqual([]);
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("returns [] when there are no distill worktrees", () => {
    expect(getActiveDistills({ contentPath: vault })).toEqual([]);
  });

  test("returns one entry per distill worktree with live pid (self)", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    toCleanup.push(w);

    const active = getActiveDistills({ contentPath: vault });
    expect(active.length).toBe(1);
    const [a] = active;
    expect(a.branch).toBe(w.branchName);
    expect(a.worktreePath).toBe(w.worktreePath);
    expect(a.pid).toBe(process.pid);
    expect(a.alive).toBe(true);
    expect(a.sessionPath).toBe(sourceSession);
    expect(a.startedAt).not.toBeNull();
    expect(a.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(a.startSha).toMatch(/^[0-9a-f]{7,64}$/);
  });

  test("reports alive=false for worktrees whose pid is dead", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    toCleanup.push(w);

    // Overwrite meta.pid with a dead pid. Reuse test helper.
    const meta = readDistillMeta(w.worktreePath);
    if (!meta) throw new Error("meta expected");
    meta.pid = findDeadPid();
    fs.writeFileSync(w.metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const active = getActiveDistills({ contentPath: vault });
    expect(active.length).toBe(1);
    expect(active[0].alive).toBe(false);
  });

  test("ignores non-distill worktrees", () => {
    const other = path.join(vault, "feat-wt");
    const addRes = spawnSync(
      "git",
      ["-C", vault, "worktree", "add", "-b", "feature/zzz", other, "HEAD"],
      { encoding: "utf-8" },
    );
    if (addRes.status !== 0) throw new Error(addRes.stderr);
    try {
      expect(getActiveDistills({ contentPath: vault })).toEqual([]);
    } finally {
      spawnSync("git", ["-C", vault, "worktree", "remove", "--force", other]);
      spawnSync("git", ["-C", vault, "branch", "-D", "feature/zzz"]);
    }
  });

  test("mixed state: two distills + one feature branch", () => {
    const a = createDistillWorkspace(vault, sourceSession, sessionDir);
    toCleanup.push(a);
    const b = createDistillWorkspace(vault, sourceSession, sessionDir);
    toCleanup.push(b);
    const feat = path.join(vault, "feat-wt-2");
    spawnSync(
      "git",
      ["-C", vault, "worktree", "add", "-b", "feature/other", feat, "HEAD"],
      { encoding: "utf-8" },
    );

    try {
      const active = getActiveDistills({ contentPath: vault });
      const branches = active.map((e) => e.branch).sort();
      expect(branches).toEqual([a.branchName, b.branchName].sort());
    } finally {
      spawnSync("git", ["-C", vault, "worktree", "remove", "--force", feat]);
      spawnSync("git", ["-C", vault, "branch", "-D", "feature/other"]);
    }
  });

  test("tolerates missing meta.json (reports alive=false, pid=-1)", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    toCleanup.push(w);
    fs.rmSync(w.metaPath);

    const active = getActiveDistills({ contentPath: vault });
    expect(active.length).toBe(1);
    expect(active[0].pid).toBe(-1);
    expect(active[0].alive).toBe(false);
    expect(active[0].startedAt).toBeNull();
    expect(active[0].sessionPath).toBeNull();
  });
});

describe("getUnmergedDistillBranches", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "unmerged-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("returns [] when no distill branches exist", () => {
    expect(getUnmergedDistillBranches({ contentPath: vault })).toEqual([]);
  });

  test("returns [] when vault has no .git", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "unmerged-no-git-"));
    try {
      expect(getUnmergedDistillBranches({ contentPath: noGit })).toEqual([]);
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("skips branches that are checked out in a worktree", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    try {
      // w.branchName is live (in a worktree) → NOT unmerged.
      expect(getUnmergedDistillBranches({ contentPath: vault })).toEqual([]);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("reports distill branches with no worktree", () => {
    // Create a distill branch WITHOUT a worktree — simulates a crashed distill
    // whose worktree was removed but whose branch ref lingers.
    const branch = "distill/orphan-1700000000";
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const res = spawnSync("git", ["-C", vault, "branch", branch], {
      encoding: "utf-8",
      env,
    });
    if (res.status !== 0) throw new Error(res.stderr);

    try {
      expect(getUnmergedDistillBranches({ contentPath: vault })).toEqual([
        branch,
      ]);
    } finally {
      spawnSync("git", ["-C", vault, "branch", "-D", branch]);
    }
  });

  test("mixed: one live worktree + one orphan branch → returns only orphan", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const orphan = "distill/zz-1700000001";
    spawnSync("git", ["-C", vault, "branch", orphan]);

    try {
      expect(getUnmergedDistillBranches({ contentPath: vault })).toEqual([
        orphan,
      ]);
    } finally {
      spawnSync("git", ["-C", vault, "branch", "-D", orphan]);
      cleanupDistillWorkspace(vault, w);
    }
  });
});

describe("getDistillState (consolidated enumeration, CLN-3)", () => {
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);
  });

  afterEach(() => {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("no .git → both halves empty", () => {
    const noGit = fs.mkdtempSync(path.join(os.tmpdir(), "state-no-git-"));
    try {
      expect(getDistillState({ contentPath: noGit })).toEqual({
        active: [],
        unmerged: [],
      });
    } finally {
      fs.rmSync(noGit, { recursive: true, force: true });
    }
  });

  test("fresh vault, no distills → both halves empty", () => {
    expect(getDistillState({ contentPath: vault })).toEqual({
      active: [],
      unmerged: [],
    });
  });

  test("mixed: one live worktree + one orphan branch → active=[live], unmerged=[orphan]", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const orphan = "distill/zz-1700000002";
    spawnSync("git", ["-C", vault, "branch", orphan]);

    try {
      const state = getDistillState({ contentPath: vault });
      // active: only the live worktree
      expect(state.active.length).toBe(1);
      expect(state.active[0].branch).toBe(w.branchName);
      // unmerged: only the orphan (live worktree's branch is excluded)
      expect(state.unmerged).toEqual([orphan]);
    } finally {
      spawnSync("git", ["-C", vault, "branch", "-D", orphan]);
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("agrees with getActiveDistills + getUnmergedDistillBranches on the same state", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    const orphan = "distill/zz-1700000003";
    spawnSync("git", ["-C", vault, "branch", orphan]);

    try {
      const combined = getDistillState({ contentPath: vault });
      const active = getActiveDistills({ contentPath: vault });
      const unmerged = getUnmergedDistillBranches({ contentPath: vault });
      // Both enumerations see the same worktree/branch set; the consolidated
      // call's output must match the sum of the thin wrappers.
      expect(combined.active.map((a) => a.branch)).toEqual(
        active.map((a) => a.branch),
      );
      expect(combined.unmerged).toEqual(unmerged);
    } finally {
      spawnSync("git", ["-C", vault, "branch", "-D", orphan]);
      cleanupDistillWorkspace(vault, w);
    }
  });
});

describe("R2-4: getActiveDistills skips branch listing", () => {
  // Proves the optimization: `getActiveDistills` must NOT invoke
  // `git branch --list` (it only needs worktrees + liveness). The
  // `getUnmergedDistillBranches` and `getDistillState` paths still do,
  // because a branch can exist without a worktree.
  //
  // Observation strategy: prepend a PATH shim that logs each `git <args>`
  // invocation to a file, then exec the real git. No in-process mocking.
  let vault: string;
  let sessionDir: string;
  let sourceSession: string;
  let shimDir: string;
  let gitLog: string;
  let realGit: string;
  let origPath: string | undefined;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "r24-src-"));
    sourceSession = createSeededSessionFile(sessionDir, sessionDir);

    // Resolve absolute path to the real git binary BEFORE the shim hides it.
    const which = spawnSync("which", ["git"], { encoding: "utf-8" });
    realGit = which.stdout.trim();
    if (!realGit) throw new Error("cannot locate real git");

    // Build shim.
    shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "r24-shim-"));
    gitLog = path.join(shimDir, "git.log");
    const gitShim = path.join(shimDir, "git");
    fs.writeFileSync(
      gitShim,
      `#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    );

    origPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${origPath ?? ""}`;
  });

  afterEach(() => {
    if (origPath === undefined) delete process.env.PATH;
    else process.env.PATH = origPath;
    fs.rmSync(shimDir, { recursive: true, force: true });
    fs.rmSync(sessionDir, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  const readLog = (): string[] =>
    fs.existsSync(gitLog)
      ? fs
          .readFileSync(gitLog, "utf-8")
          .split("\n")
          .filter((l) => l.length > 0)
      : [];

  test("getActiveDistills does NOT shell out for `git branch --list`", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    // Drain any setup-phase invocations: only count git calls from
    // getActiveDistills onward.
    fs.writeFileSync(gitLog, "");

    try {
      const active = getActiveDistills({ contentPath: vault });
      expect(active.length).toBe(1);

      const calls = readLog();
      // Sanity: worktree-list IS called.
      expect(calls.some((c) => c.includes("worktree list"))).toBe(true);
      // R2-4 invariant: branch-list is NOT called.
      expect(calls.some((c) => c.includes("branch --list"))).toBe(false);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("getUnmergedDistillBranches DOES shell out for `git branch --list`", () => {
    // Sanity/contrast: the unmerged path genuinely needs branch listing.
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.writeFileSync(gitLog, "");

    try {
      getUnmergedDistillBranches({ contentPath: vault });
      const calls = readLog();
      expect(calls.some((c) => c.includes("worktree list"))).toBe(true);
      expect(calls.some((c) => c.includes("branch --list"))).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });

  test("getDistillState DOES shell out for `git branch --list` (composed path)", () => {
    const w = createDistillWorkspace(vault, sourceSession, sessionDir);
    fs.writeFileSync(gitLog, "");

    try {
      getDistillState({ contentPath: vault });
      const calls = readLog();
      expect(calls.some((c) => c.includes("worktree list"))).toBe(true);
      expect(calls.some((c) => c.includes("branch --list"))).toBe(true);
    } finally {
      cleanupDistillWorkspace(vault, w);
    }
  });
});

/**
 * Liveness and validation contracts the detached helper and the parent
 * poller both depend on (issue #173 review round 1).
 */
describe("run-state liveness and validation (#173)", () => {
  function state(over: Record<string, unknown> = {}) {
    return {
      version: 1,
      state: "building",
      vault: "/v",
      configPath: "/v/.napkin",
      errorDir: "/v/.napkin/distill/errors",
      branchName: "distill/abc123-1796341778",
      worktreePath: "/c/abc123-1796341778",
      sessionForkPath: "/c/abc123-1796341778/.napkin/distill/session.jsonl",
      sessionFile: "/v/s.jsonl",
      snapshotBytes: 10,
      parentCwd: "/v",
      maxDurationSecs: 600,
      cacheRoot: "/c",
      queuedAt: "2026-12-03T00:00:00.000Z",
      spawnedByPid: process.pid,
      ...over,
    } as Parameters<typeof runStateHasLivePid>[0];
  }

  function deadPid(): number {
    for (let pid = 999_999; pid > 1000; pid -= 1) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return pid;
      }
    }
    throw new Error("no dead pid found");
  }

  test("a live wrapper or build pid keeps the run alive", () => {
    expect(runStateHasLivePid(state({ wrapperPid: process.pid }))).toBe(true);
    expect(runStateHasLivePid(state({ buildPid: process.pid }))).toBe(true);
  });

  test("the spawning pi pid is deliberately NOT a liveness token", () => {
    // Ownership passes to the detached wrapper at spawn time — that is the
    // shutdown-distill survival contract. Counting the parent's pid would
    // keep a crashed build "live" for the whole lifetime of a long-lived
    // orchestrator, so the sweep could never reclaim it.
    expect(
      runStateHasLivePid(
        state({ spawnedByPid: process.pid, buildPid: deadPid() }),
      ),
    ).toBe(false);
  });

  test("a dead owner and no pid at all both read as not-live", () => {
    expect(runStateHasLivePid(state({ wrapperPid: deadPid() }))).toBe(false);
    expect(runStateHasLivePid(state())).toBe(false);
  });

  test("validation rejects a record whose paths disagree with the recomputed ones", () => {
    // The dead-code hole this test was written for: the validator used to
    // return early when branchName was not an absolute path (it never is),
    // skipping every recomputed-path check.
    const violations = validateRunState(state());
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.join(" | ")).toMatch(
      /cacheRoot mismatch|worktreePath mismatch/,
    );
  });

  test("validation rejects a non-generated branch name and an out-of-vault error dir", () => {
    // A REAL vault: validateRunState asks napkin to resolve configPath, and
    // napkin falls back to the user's global config when the directory has
    // none. Locally that fallback exists (so this test passed here); on a CI
    // runner with no global config it does not, and the record failed for a
    // different reason — the assertion below then tested the wrong thing.
    // Building the vault makes the case environment-independent.
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-validate-"));
    fs.mkdirSync(path.join(vaultDir, ".napkin"), { recursive: true });
    fs.writeFileSync(
      path.join(vaultDir, ".napkin", "config.json"),
      JSON.stringify({ vault: { root: ".." } }),
    );
    const realVault = () => {
      const base = state({});
      const cacheRoot = resolveCacheRoot(vaultDir);
      const suffix = base.branchName.slice("distill/".length);
      const worktreePath = path.join(cacheRoot, suffix);
      return state({
        vault: vaultDir,
        configPath: path.join(vaultDir, ".napkin"),
        cacheRoot,
        worktreePath,
        sessionForkPath: path.join(
          worktreePath,
          DISTILL_SUBDIR,
          "session.jsonl",
        ),
        sessionFile: path.join(vaultDir, "s.jsonl"),
        parentCwd: vaultDir,
      });
    };
    try {
      expect(
        validateRunState({ ...realVault(), branchName: "distill/zzz" }).join(
          " ",
        ),
      ).toMatch(/does not match the generated shape/);
      expect(
        validateRunState({ ...realVault(), errorDir: "/etc" }).join(" "),
      ).toMatch(/errorDir must live inside the vault's config dir/);
    } finally {
      fs.rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("validation refuses a child session name that cannot ride argv (#223)", () => {
    // The name reaches `pi --name` (argv) and emit-env (a shell variable),
    // so a record must not carry a blank or multi-line value: a NUL would
    // make the spawn throw, the rest is a display defect passed through.
    for (const bad of ["", "   ", "a\nb", "a\u0000b", "a\u009fb"]) {
      expect(
        validateRunState(state({ distillSessionName: bad })).join(" "),
      ).toMatch(/distillSessionName/);
    }
    // Absent and well-formed values are fine (the rest of this synthetic
    // record's violations are the path mismatches the tests above pin).
    for (const good of [undefined, "tenant-day-mode-distill"]) {
      expect(
        validateRunState(state({ distillSessionName: good })).join(" "),
      ).not.toMatch(/distillSessionName/);
    }
  });

  test("validation rejects a zero or absurd agent budget", () => {
    expect(validateRunState(state({ maxDurationSecs: 0 })).join(" ")).toMatch(
      /maxDurationSecs/,
    );
    expect(
      validateRunState(state({ maxDurationSecs: 48 * 3600 })).join(" "),
    ).toMatch(/maxDurationSecs/);
  });
});

describe("run-state GC (PR #185 review, F8)", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "distill-gc-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(
    name: string,
    record: Record<string, unknown>,
    ageMs: number,
  ): string {
    const file = path.join(root, `${name}.request.json`);
    fs.writeFileSync(file, JSON.stringify(record));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
    return file;
  }

  const base = () => ({
    version: 1,
    vault: "/vault",
    configPath: "/vault/.napkin",
    errorDir: "/vault/.napkin/distill/errors",
    branchName: "distill/abcdef-1700000000",
    worktreePath: path.join(root, "abcdef-1700000000"),
    sessionForkPath: path.join(root, "abcdef-1700000000", "session.jsonl"),
    sessionFile: "/sessions/s.jsonl",
    snapshotBytes: 1,
    parentCwd: "/work",
    maxDurationSecs: 600,
    cacheRoot: root,
    queuedAt: new Date().toISOString(),
    spawnedByPid: 1,
  });

  test("keeps fresh records and live owners, reclaims old dead and expired ones", () => {
    const fresh = write(
      "aaaaaa-1700000001",
      { ...base(), state: "running" },
      5_000,
    );
    const terminalFresh = write(
      "bbbbbb-1700000002",
      { ...base(), state: "finished", terminalClass: "no-content" },
      60 * 60 * 1000,
    );
    const terminalOld = write(
      "cccccc-1700000003",
      { ...base(), state: "finished" },
      RUN_STATE_RETENTION_MS + 60_000,
    );
    const deadOld = write(
      "dddddd-1700000004",
      { ...base(), state: "running", wrapperPid: 999_999_999 },
      RUNSTATE_LIVE_PID_MAX_AGE_MS + 60_000,
    );
    const liveOld = write(
      "eeeeee-1700000005",
      { ...base(), state: "running", wrapperPid: process.pid },
      RUNSTATE_LIVE_PID_MAX_AGE_MS + 60_000,
    );
    const removed = gcRunStateFiles(root);
    expect(removed).toBe(2);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(terminalFresh)).toBe(true);
    expect(fs.existsSync(liveOld)).toBe(true);
    expect(fs.existsSync(terminalOld)).toBe(false);
    expect(fs.existsSync(deadOld)).toBe(false);
  });
});
