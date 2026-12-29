/**
 * Detection helpers for the developer's REAL distill cache root
 * (`~/.cache/napkin-distill`), used by the suite-wide guard in
 * `isolated-cache-root.ts` (issue #196).
 *
 * The guard exists because some tests resolved the cache root against the
 * real `XDG_CACHE_HOME`/`~/.cache` instead of an isolated one: the trial
 * machine ended up with 208 per-vault directories, 205 of them empty, and
 * two holding leftover run dirs. A test that writes there is a bug even
 * when every assertion passes, so the suite fails instead.
 *
 * Kept dependency-free (node builtins only) so both the vitest setup file
 * and the guard test can import it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Absolute path of the parent directory every per-vault cache dir lives in:
 * `<cacheHome>/napkin-distill/`, resolved from the REAL home directory (not
 * from `XDG_CACHE_HOME`, which the suite overrides).
 */
export function realCacheRootParent(): string {
  return path.join(os.homedir(), ".cache", "napkin-distill");
}

/**
 * Snapshot of one cache-root parent: entry name -> sorted child names (for a
 * directory) or `"<file>"`. Children are part of the snapshot because a test
 * that leaks a run/worktree dir *inside* an already-known vault hash must be
 * caught just like a brand-new per-vault dir.
 */
export function snapshotCacheRootParent(parent: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return snapshot;
  }
  for (const name of names.sort()) {
    const entryPath = path.join(parent, name);
    try {
      const entry = fs.lstatSync(entryPath);
      if (!entry.isDirectory()) {
        snapshot.set(name, "<file>");
        continue;
      }
      snapshot.set(name, fs.readdirSync(entryPath).sort().join(","));
    } catch {
      snapshot.set(name, "<vanished>");
    }
  }
  return snapshot;
}

/**
 * The errors dir of the vault registered in the user's GLOBAL napkin config
 * (`$XDG_CONFIG_HOME/napkin/config.json`, default `~/.config`), or null when
 * no such vault is configured or its errors dir does not exist.
 *
 * This is the vault napkin's `findVault` falls back to for a path with no
 * vault anchor, which is exactly how a test run resolved (and pruned) the
 * developer's real errors dir while issue #196 was being implemented. The
 * guard snapshots it so the suite can never do that again.
 */
export function globalVaultErrorDir(): string | null {
  const configHome =
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const configPath = path.join(configHome, "napkin", "config.json");
  let configured: unknown;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8")) as {
      vault?: unknown;
    };
    configured = raw.vault;
  } catch {
    return null;
  }
  if (typeof configured !== "string" || configured.length === 0) return null;
  const vaultPath =
    configured === "~" || configured.startsWith("~/")
      ? path.join(os.homedir(), configured.slice(1))
      : path.resolve(path.dirname(configPath), configured);
  const errorDir = path.join(vaultPath, ".napkin", "distill", "errors");
  return fs.existsSync(errorDir) ? errorDir : null;
}

/** Sorted entry names of a directory (empty when it is missing). */
export function snapshotDirEntries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Entries added (`+name`) or removed (`-name`) between two listings. */
export function diffDirEntries(before: string[], after: string[]): string[] {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const changes: string[] = [];
  for (const name of after) {
    if (!beforeSet.has(name)) changes.push(`+${name}`);
  }
  for (const name of before) {
    if (!afterSet.has(name)) changes.push(`-${name}`);
  }
  return changes;
}

/**
 * Human-readable differences between two snapshots: `name (new)`,
 * `name (children: a, b)` for an entry whose contents changed.
 */
export function diffCacheRootParent(
  before: Map<string, string>,
  after: Map<string, string>,
): string[] {
  const changes: string[] = [];
  for (const [name, children] of after) {
    if (!before.has(name)) {
      changes.push(`${name} (new${children.length > 0 ? `: ${children}` : ""})`);
      continue;
    }
    if (before.get(name) !== children) {
      changes.push(`${name} (children: ${children})`);
    }
  }
  return changes;
}
