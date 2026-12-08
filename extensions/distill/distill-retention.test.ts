/**
 * Retention janitor for the distill state that used to grow without bound
 * (issue #196): error-dir sidecars, the child-refusal ledger, and empty
 * per-vault cache dirs.
 *
 * Every test builds its own temp vault/cache parent, and XDG_CACHE_HOME is
 * pinned per test so a bug here can never touch the developer's real
 * `~/.cache/napkin-distill` (see scripts/test-setup/isolated-cache-root.ts).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { DISTILL_CHILD_REFUSALS_FILE } from "./child-guard";
import {
  CHILD_REFUSALS_LOG_FILE,
  CHILD_REFUSALS_ROTATE_BYTES,
  DISTILL_ERROR_SIDECAR_NAME,
  DISTILL_ERROR_SIDECAR_RETENTION_MS,
  pruneDistillErrorSidecars,
  pruneEmptyVaultCacheDirs,
  resolveCacheRoot,
  rotateChildRefusalsLog,
  sweepDistillRetention,
  sweepStaleWorktrees,
} from "./distill-workspace";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A wrapper-named sidecar: `<ISO>-<pid>-<nonce>-<epoch>.<ext>`, with the
 * wrapper's second-precision stamp (`date -u +%Y-%m-%dT%H:%M:%SZ`).
 */
function wrapperSidecar(
  iso = "2026-01-02T03:04:05Z",
  ext = "outcome",
  nonce = "abcdef",
  epoch = "1700000000",
): string {
  return `${iso}-4242-${nonce}-${epoch}.${ext}`;
}

/** Backdate a path's mtime by `ageMs`. */
function age(filePath: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, t, t);
}

function writeFile(filePath: string, body = "x\n"): string {
  fs.writeFileSync(filePath, body);
  return filePath;
}

function readdir(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

describe("DISTILL_ERROR_SIDECAR_NAME", () => {
  test("matches the wrapper's own sidecar names (second and millisecond stamps)", () => {
    expect(DISTILL_ERROR_SIDECAR_NAME.test(wrapperSidecar())).toBe(true);
    expect(
      DISTILL_ERROR_SIDECAR_NAME.test(wrapperSidecar(undefined, "log")),
    ).toBe(true);
    expect(
      DISTILL_ERROR_SIDECAR_NAME.test(wrapperSidecar(undefined, "warning.log")),
    ).toBe(true);
    // create-workspace.ts stamps pre-helper failures with toISOString().
    expect(
      DISTILL_ERROR_SIDECAR_NAME.test(
        wrapperSidecar("2026-12-05T03:29:22.529Z"),
      ),
    ).toBe(true);
    // The wrapper derives the suffix from `distill/<nonce>-<epoch>`, so both
    // the 6-hex nonce and wider nonces are wrapper-produced.
    expect(
      DISTILL_ERROR_SIDECAR_NAME.test(
        wrapperSidecar(undefined, "outcome", "0123456789abcdef", "1796441352"),
      ),
    ).toBe(true);
  });

  test("never matches the three ledgers or look-alike names", () => {
    for (const name of [
      "failures.log",
      "failures.log.seen",
      "child-refusals.log",
      "child-refusals.log.1",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000.outcome.tmp",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000.ops.json",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000.txt",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000",
      "notes.outcome",
      "2026-01-02T03:04:05Z-4242-ABCDEF-1700000000.outcome",
    ]) {
      expect(DISTILL_ERROR_SIDECAR_NAME.test(name)).toBe(false);
    }
  });

  test("mirrors the child guard's ledger name", () => {
    expect(CHILD_REFUSALS_LOG_FILE).toBe(DISTILL_CHILD_REFUSALS_FILE);
  });
});

describe("pruneDistillErrorSidecars", () => {
  let errorDir: string;

  beforeEach(() => {
    errorDir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-errors-"));
  });

  afterEach(() => {
    fs.rmSync(errorDir, { recursive: true, force: true });
  });

  test("prunes only wrapper-named sidecars older than the window", () => {
    const old = (DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS) / 1;
    const oldOutcome = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "outcome")),
    );
    const oldLog = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "log")),
    );
    const oldWarning = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "warning.log")),
    );
    const freshOutcome = writeFile(
      path.join(errorDir, wrapperSidecar("2026-06-01T00:00:00Z", "outcome")),
    );
    const boundary = writeFile(
      path.join(errorDir, wrapperSidecar("2026-06-02T00:00:00Z", "log")),
    );
    for (const p of [oldOutcome, oldLog, oldWarning, boundary]) age(p, old);
    // Fresh by mtime (~now) — kept regardless of the stamp in its name.
    const now = Date.now();
    expect(
      pruneDistillErrorSidecars(errorDir, { now, retentionMs: DAY_MS }),
    ).toEqual(
      expect.arrayContaining([oldOutcome, oldLog, oldWarning, boundary]),
    );
    expect(fs.existsSync(oldOutcome)).toBe(false);
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.existsSync(oldWarning)).toBe(false);
    expect(fs.existsSync(boundary)).toBe(false);
    expect(fs.existsSync(freshOutcome)).toBe(true);
  });

  test("keeps a sidecar younger than the window", () => {
    const fresh = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "outcome")),
    );
    age(fresh, DAY_MS);
    expect(
      pruneDistillErrorSidecars(errorDir, { retentionMs: 14 * DAY_MS }),
    ).toEqual([]);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  test("never touches the ledgers, rotated archives or look-alike names", () => {
    const keep = [
      "failures.log",
      "failures.log.seen",
      "child-refusals.log",
      "child-refusals.log.1",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000.outcome.tmp",
      "2026-01-02T03:04:05Z-4242-abcdef-1700000000.ops.json",
      "notes.outcome",
    ].map((name) => writeFile(path.join(errorDir, name)));
    const old = (DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS) / 1;
    for (const p of keep) age(p, old);

    expect(pruneDistillErrorSidecars(errorDir, { now: Date.now() })).toEqual(
      [],
    );
    for (const p of keep) expect(fs.existsSync(p)).toBe(true);
  });

  test("removes regular files only — a symlink named like a sidecar survives", () => {
    const victim = writeFile(path.join(errorDir, "victim.txt"), "keep me\n");
    const linkPath = path.join(errorDir, wrapperSidecar(undefined, "outcome"));
    fs.symlinkSync(victim, linkPath);
    age(victim, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);

    expect(pruneDistillErrorSidecars(errorDir, { now: Date.now() })).toEqual(
      [],
    );
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, "utf-8")).toBe("keep me\n");
  });

  test("a dry run reports every candidate and deletes nothing", () => {
    const old = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "outcome")),
    );
    const oldLog = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "log")),
    );
    age(old, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);
    age(oldLog, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);

    const reported = pruneDistillErrorSidecars(errorDir, {
      dryRun: true,
      now: Date.now(),
    });
    expect(reported.sort()).toEqual([old, oldLog].sort());
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(oldLog)).toBe(true);
  });

  test("a missing errors dir is a no-op", () => {
    expect(
      pruneDistillErrorSidecars(path.join(errorDir, "absent"), {
        now: Date.now(),
      }),
    ).toEqual([]);
  });
});

describe("rotateChildRefusalsLog", () => {
  let errorDir: string;

  beforeEach(() => {
    errorDir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-refusals-"));
  });

  afterEach(() => {
    fs.rmSync(errorDir, { recursive: true, force: true });
  });

  test("leaves a ledger under the threshold alone", () => {
    const log = writeFile(
      path.join(errorDir, CHILD_REFUSALS_LOG_FILE),
      "line\n".repeat(100),
    );
    expect(rotateChildRefusalsLog(errorDir)).toBe(false);
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(`${log}.1`)).toBe(false);
  });

  test("rotates past one MiB, keeping exactly one archive", () => {
    const log = path.join(errorDir, CHILD_REFUSALS_LOG_FILE);
    writeFile(log, "x".repeat(CHILD_REFUSALS_ROTATE_BYTES + 1));
    writeFile(`${log}.1`, "previous archive\n");

    expect(rotateChildRefusalsLog(errorDir)).toBe(true);
    expect(fs.existsSync(log)).toBe(false);
    expect(fs.readFileSync(`${log}.1`, "utf-8")).toHaveLength(
      CHILD_REFUSALS_ROTATE_BYTES + 1,
    );
    expect(readdir(errorDir)).toEqual([`${CHILD_REFUSALS_LOG_FILE}.1`]);
  });

  test("a dry run reports a rotation without moving the file", () => {
    const log = writeFile(
      path.join(errorDir, CHILD_REFUSALS_LOG_FILE),
      "x".repeat(CHILD_REFUSALS_ROTATE_BYTES + 1),
    );
    expect(rotateChildRefusalsLog(errorDir, { dryRun: true })).toBe(true);
    expect(fs.existsSync(log)).toBe(true);
    expect(fs.existsSync(`${log}.1`)).toBe(false);
  });

  test("no ledger means nothing to rotate", () => {
    expect(rotateChildRefusalsLog(errorDir)).toBe(false);
  });
});

describe("pruneEmptyVaultCacheDirs", () => {
  let cacheHome: string;
  let cacheRoot: string;

  beforeEach(() => {
    cacheHome = fs.mkdtempSync(path.join(os.tmpdir(), "distill-cache-home-"));
    cacheRoot = path.join(cacheHome, "napkin-distill", "00112233aabbccdd");
    fs.mkdirSync(cacheRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(cacheHome, { recursive: true, force: true });
  });

  test("removes empty sibling vault dirs, never the current vault's", () => {
    const parent = path.dirname(cacheRoot);
    const emptySibling = path.join(parent, "ffeeddccbbaa0099");
    fs.mkdirSync(emptySibling);

    expect(pruneEmptyVaultCacheDirs(cacheRoot)).toEqual([emptySibling]);
    expect(fs.existsSync(emptySibling)).toBe(false);
    expect(fs.existsSync(cacheRoot)).toBe(true);
  });

  test("keeps non-empty siblings, foreign names and symlinks", () => {
    const parent = path.dirname(cacheRoot);
    const used = path.join(parent, "ffeeddccbbaa0099");
    fs.mkdirSync(used);
    writeFile(path.join(used, "abcdef-1700000000.request.json"), "{}");
    const foreign = path.join(parent, "not-a-vault-hash");
    fs.mkdirSync(foreign);
    const linkSource = path.join(cacheHome, "elsewhere");
    fs.mkdirSync(linkSource);
    const linkName = path.join(parent, "11223344aabbccdd");
    fs.symlinkSync(linkSource, linkName);

    expect(pruneEmptyVaultCacheDirs(cacheRoot)).toEqual([]);
    expect(fs.existsSync(used)).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.lstatSync(linkName).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(linkSource)).toBe(true);
  });

  test("a dry run reports the candidates and deletes nothing", () => {
    const parent = path.dirname(cacheRoot);
    const emptySibling = path.join(parent, "ffeeddccbbaa0099");
    fs.mkdirSync(emptySibling);

    expect(pruneEmptyVaultCacheDirs(cacheRoot, { dryRun: true })).toEqual([
      emptySibling,
    ]);
    expect(fs.existsSync(emptySibling)).toBe(true);
  });
});

describe("sweepDistillRetention and the sweep integration", () => {
  let root: string;
  let vault: string;
  let savedXdg: string | undefined;

  function createVault(withGit: boolean): string {
    const dir = fs.mkdtempSync(path.join(root, "vault-"));
    const run = (args: string[]) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
      if (r.status !== 0) {
        throw new Error(
          `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`,
        );
      }
    };
    if (withGit) {
      run(["init", "-q", "-b", "main"]);
      run(["config", "commit.gpgsign", "false"]);
      run(["config", "user.name", "test"]);
      run(["config", "user.email", "test@example.com"]);
      writeFile(path.join(dir, "seed.md"), "# seed\n");
      run(["add", "seed.md"]);
      run(["commit", "-q", "-m", "seed"]);
    }
    return dir;
  }

  function errorDirFor(v: string): string {
    const dir = path.join(v, ".napkin", "distill", "errors");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "distill-retention-"));
    savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(root, "cache");
    vault = createVault(false);
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("prunes old sidecars, keeps the ledgers, rotates refusals, drops empty cache dirs", () => {
    const errorDir = errorDirFor(vault);
    const oldOutcome = writeFile(path.join(errorDir, wrapperSidecar()));
    age(oldOutcome, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);
    const freshOutcome = writeFile(
      path.join(errorDir, wrapperSidecar(undefined, "outcome", "aaaaaa")),
    );
    const ledger = writeFile(path.join(errorDir, "failures.log"), "old\n");
    age(ledger, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);
    const refusals = writeFile(
      path.join(errorDir, CHILD_REFUSALS_LOG_FILE),
      "x".repeat(CHILD_REFUSALS_ROTATE_BYTES + 1),
    );
    const emptySibling = path.join(
      path.dirname(resolveCacheRoot(vault)),
      "ffeeddccbbaa0099",
    );
    fs.mkdirSync(emptySibling, { recursive: true });

    const result = sweepDistillRetention({ contentPath: vault });

    expect(result.prunedErrorFiles).toEqual([oldOutcome]);
    expect(fs.existsSync(oldOutcome)).toBe(false);
    expect(fs.existsSync(freshOutcome)).toBe(true);
    expect(fs.readFileSync(ledger, "utf-8")).toBe("old\n");
    expect(result.childRefusalsRotated).toBe(true);
    expect(fs.existsSync(refusals)).toBe(false);
    expect(fs.existsSync(`${refusals}.1`)).toBe(true);
    expect(result.removedCacheDirs).toEqual([emptySibling]);
    expect(fs.existsSync(emptySibling)).toBe(false);
  });

  test("runs before the git gate so a vault without git still ages out sidecars", () => {
    const errorDir = errorDirFor(vault);
    const oldSidecar = writeFile(path.join(errorDir, wrapperSidecar()));
    age(oldSidecar, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);

    const result = sweepStaleWorktrees({ contentPath: vault });
    expect(result.removed).toBe(0);
    expect(result.prunedErrorFiles).toEqual([oldSidecar]);
    expect(fs.existsSync(oldSidecar)).toBe(false);
  });

  test("a dry run through the sweep reports everything and deletes nothing", () => {
    vault = createVault(true);
    const errorDir = errorDirFor(vault);
    const oldSidecar = writeFile(path.join(errorDir, wrapperSidecar()));
    age(oldSidecar, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);
    const refusals = writeFile(
      path.join(errorDir, CHILD_REFUSALS_LOG_FILE),
      "x".repeat(CHILD_REFUSALS_ROTATE_BYTES + 1),
    );
    const emptySibling = path.join(
      path.dirname(resolveCacheRoot(vault)),
      "ffeeddccbbaa0099",
    );
    fs.mkdirSync(emptySibling, { recursive: true });

    const result = sweepStaleWorktrees(
      { contentPath: vault },
      { dryRun: true },
    );

    expect(result.prunedErrorFiles).toEqual([oldSidecar]);
    expect(result.childRefusalsRotated).toBe(true);
    expect(result.removedCacheDirs).toEqual([emptySibling]);
    expect(fs.existsSync(oldSidecar)).toBe(true);
    expect(fs.existsSync(refusals)).toBe(true);
    expect(fs.existsSync(emptySibling)).toBe(true);
  });

  test("never follows the global vault fallback out of the swept vault", () => {
    // Regression guard: napkin's `findVault` falls back to the user's global
    // vault when the given path holds no vault anchor, so a sweep for a
    // throwaway vault must not resolve (and prune) the real vault's errors
    // dir. The sweep only deletes inside the contentPath it was handed.
    const savedConfigHome = process.env.XDG_CONFIG_HOME;
    try {
      const realVault = path.join(root, "real-vault");
      const realNapkin = path.join(realVault, ".napkin");
      fs.mkdirSync(path.join(realNapkin, "distill", "errors"), {
        recursive: true,
      });
      writeFile(
        path.join(realNapkin, "config.json"),
        JSON.stringify({ vault: { root: "." } }),
      );
      const realSidecar = writeFile(
        path.join(realNapkin, "distill", "errors", wrapperSidecar()),
      );
      age(realSidecar, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);

      const configHome = path.join(root, "xdg-config");
      fs.mkdirSync(path.join(configHome, "napkin"), { recursive: true });
      writeFile(
        path.join(configHome, "napkin", "config.json"),
        JSON.stringify({ vault: realVault }),
      );
      process.env.XDG_CONFIG_HOME = configHome;

      // An unrelated vault with no anchor of its own.
      const throwaway = fs.mkdtempSync(path.join(root, "throwaway-"));
      const result = sweepDistillRetention({ contentPath: throwaway });

      expect(result.prunedErrorFiles).toEqual([]);
      expect(fs.existsSync(realSidecar)).toBe(true);
    } finally {
      if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedConfigHome;
    }
  });

  test("still prunes the vault's own errors dir when it has an anchor", () => {
    const errorDir = errorDirFor(vault);
    writeFile(
      path.join(vault, ".napkin", "config.json"),
      JSON.stringify({ vault: { root: ".." } }),
    );
    const sidecar = writeFile(path.join(errorDir, wrapperSidecar()));
    age(sidecar, DISTILL_ERROR_SIDECAR_RETENTION_MS + DAY_MS);

    const result = sweepDistillRetention({ contentPath: vault });
    expect(result.prunedErrorFiles).toEqual([sidecar]);
    expect(fs.existsSync(sidecar)).toBe(false);
  });

  test("never claims the current vault's own cache dir", () => {
    const cacheRoot = resolveCacheRoot(vault);
    fs.mkdirSync(cacheRoot, { recursive: true });

    expect(
      sweepDistillRetention({ contentPath: vault }).removedCacheDirs,
    ).toEqual([]);
    expect(fs.existsSync(cacheRoot)).toBe(true);
  });
});
