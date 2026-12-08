/**
 * Suite-wide cache-root isolation and guard (issue #196).
 *
 * Two jobs, both per test FILE (vitest runs setup files once per file, so
 * each file gets its own `XDG_CACHE_HOME`):
 *
 *   1. ISOLATION. Point `XDG_CACHE_HOME` at a fresh temp dir for the file's
 *      whole lifetime, restoring the inherited value afterwards. Tests may
 *      still override it per test (several already do, pinning their own
 *      temp dir); this is the floor, so a test that forgets is still
 *      sandboxed instead of dropping per-vault dirs into the developer's
 *      real `~/.cache/napkin-distill`.
 *   2. GUARD. Fail the file if the developer's REAL
 *      `~/.cache/napkin-distill` changed while it ran — the invariant is
 *      "the suite creates nothing under the real cache root", and it has to
 *      hold for tests that spawn detached wrappers and helpers too.
 *
 * The guard tolerates a concurrent REAL distill only by reporting exactly
 * what changed; re-run the file to tell the two apart.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll } from "vitest";

import {
  diffCacheRootParent,
  diffDirEntries,
  globalVaultErrorDir,
  realCacheRootParent,
  snapshotCacheRootParent,
  snapshotDirEntries,
} from "./real-cache-root";

let savedXdgCacheHome: string | undefined;
let isolatedCacheHome: string | undefined;
let realCacheParentBefore: Map<string, string> = new Map();
let globalVaultErrorDirBefore: string[] | undefined;
let globalVaultErrorDirPath: string | null = null;

beforeAll(() => {
  realCacheParentBefore = snapshotCacheRootParent(realCacheRootParent());
  // Second half of the same invariant: the real vault's errors dir must not
  // change either. `findVault` falls back to the global vault for a path with
  // no anchor, so a test that resolves an error dir without containing it to
  // its own temp vault deletes the developer's forensics.
  globalVaultErrorDirPath = globalVaultErrorDir();
  if (globalVaultErrorDirPath !== null) {
    globalVaultErrorDirBefore = snapshotDirEntries(globalVaultErrorDirPath);
  }
  savedXdgCacheHome = process.env.XDG_CACHE_HOME;
  // realpath: on macOS `os.tmpdir()` is `/var/folders/…`, a symlink to
  // `/private/var/folders/…`. A cache root built from the unresolved spelling
  // disagrees with the paths `git worktree list` reports, which turns
  // every path comparison in the suite into a symlink mismatch.
  isolatedCacheHome = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "napkin-test-xdg-cache-")),
  );
  process.env.XDG_CACHE_HOME = isolatedCacheHome;
});

afterAll(() => {
  const parent = realCacheRootParent();
  const changes = diffCacheRootParent(
    realCacheParentBefore,
    snapshotCacheRootParent(parent),
  );
  if (savedXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedXdgCacheHome;
  if (isolatedCacheHome !== undefined) {
    fs.rmSync(isolatedCacheHome, { recursive: true, force: true });
  }
  const errorDirChanges =
    globalVaultErrorDirPath !== null && globalVaultErrorDirBefore !== undefined
      ? diffDirEntries(
          globalVaultErrorDirBefore,
          snapshotDirEntries(globalVaultErrorDirPath),
        )
      : [];
  const problems: string[] = [];
  if (changes.length > 0) {
    problems.push(
      [
        "issue #196 guard: this test file wrote to the developer's real distill cache root.",
        `  ${parent}`,
        `  changed: ${changes.join("; ")}`,
        "Pin XDG_CACHE_HOME to a directory under the test's own temp dir",
        "(or rely on scripts/test-setup/isolated-cache-root.ts) and re-run.",
        "If a real distill ran on this machine concurrently, re-run to confirm.",
      ].join("\n"),
    );
  }
  if (errorDirChanges.length > 0 && globalVaultErrorDirPath !== null) {
    problems.push(
      [
        "issue #196 guard: this test file changed the developer's real vault errors dir.",
        `  ${globalVaultErrorDirPath}`,
        `  changed: ${errorDirChanges.slice(0, 10).join("; ")}${errorDirChanges.length > 10 ? ` (+ ${errorDirChanges.length - 10} more)` : ""}`,
        "Napkin's findVault falls back to the global vault for a path with no",
        "anchor — contain any resolved error dir to the vault under test.",
        "If a real distill ran on this machine concurrently, re-run to confirm.",
      ].join("\n"),
    );
  }
  if (problems.length > 0) throw new Error(problems.join("\n\n"));
});
