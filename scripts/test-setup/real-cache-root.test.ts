/**
 * The suite-wide guard itself (issue #196): it must actually detect writes
 * to the developer's real distill cache root, and the suite must run with an
 * `XDG_CACHE_HOME` that resolves outside it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { resolveCacheRoot } from "../../extensions/distill/distill-workspace";
import {
  diffCacheRootParent,
  diffDirEntries,
  globalVaultErrorDir,
  realCacheRootParent,
  snapshotCacheRootParent,
  snapshotDirEntries,
} from "./real-cache-root";

describe("real cache root guard", () => {
  let parent: string;

  beforeEach(() => {
    // Stand-in for ~/.cache/napkin-distill so the assertions never depend on
    // (or disturb) the developer's real one.
    parent = fs.mkdtempSync(path.join(os.tmpdir(), "fake-real-cache-"));
  });

  afterEach(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  test("detects a new per-vault dir and a new run dir inside a known one", () => {
    fs.mkdirSync(path.join(parent, "00112233aabbccdd"));
    const before = snapshotCacheRootParent(parent);

    fs.mkdirSync(path.join(parent, "ffeeddccbbaa0099"));
    fs.mkdirSync(path.join(parent, "00112233aabbccdd", "abcdef-1700000000"));

    const changes = diffCacheRootParent(
      before,
      snapshotCacheRootParent(parent),
    );
    expect(changes.sort()).toEqual([
      "00112233aabbccdd (children: abcdef-1700000000)",
      "ffeeddccbbaa0099 (new)",
    ]);
  });

  test("reports nothing when the parent is untouched", () => {
    fs.mkdirSync(path.join(parent, "00112233aabbccdd"));
    const before = snapshotCacheRootParent(parent);
    expect(diffCacheRootParent(before, snapshotCacheRootParent(parent))).toEqual(
      [],
    );
  });

  test("a missing parent snapshots as empty", () => {
    expect(
      snapshotCacheRootParent(path.join(parent, "absent")),
    ).toEqual(new Map());
  });

  test("lists a directory's entries sorted, and nothing for a missing dir", () => {
    fs.mkdirSync(path.join(parent, "b"));
    fs.mkdirSync(path.join(parent, "a"));
    expect(snapshotDirEntries(parent)).toEqual(["a", "b"]);
    expect(snapshotDirEntries(path.join(parent, "absent"))).toEqual([]);
  });

  test("diffs added and removed entries", () => {
    expect(diffDirEntries(["keep", "gone"], ["keep", "new"])).toEqual([
      "+new",
      "-gone",
    ]);
    expect(diffDirEntries(["same"], ["same"])).toEqual([]);
  });

  test("resolves the global vault's errors dir, ignoring a missing config or vault", () => {
    const savedConfigHome = process.env.XDG_CONFIG_HOME;
    try {
      const configHome = path.join(parent, "config");
      process.env.XDG_CONFIG_HOME = configHome;
      expect(globalVaultErrorDir()).toBeNull();

      fs.mkdirSync(path.join(configHome, "napkin"), { recursive: true });
      fs.writeFileSync(
        path.join(configHome, "napkin", "config.json"),
        JSON.stringify({ vault: "not-an-absolute-path" }),
      );
      expect(globalVaultErrorDir()).toBeNull();

      const vault = path.join(parent, "vault");
      const errorDir = path.join(vault, ".napkin", "distill", "errors");
      fs.mkdirSync(errorDir, { recursive: true });
      fs.writeFileSync(
        path.join(configHome, "napkin", "config.json"),
        JSON.stringify({ vault }),
      );
      expect(globalVaultErrorDir()).toBe(errorDir);
    } finally {
      if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedConfigHome;
    }
  });

  test("the real cache root is the one under the real home dir", () => {
    expect(realCacheRootParent()).toBe(
      path.join(os.homedir(), ".cache", "napkin-distill"),
    );
  });

  test("the suite resolves cache roots outside the developer's real one", () => {
    // The setup file owns XDG_CACHE_HOME for every test file; without it the
    // leaking tests issue #196 found would land in the real cache root again.
    expect(process.env.XDG_CACHE_HOME).toBeTruthy();
    const root = resolveCacheRoot(os.tmpdir());
    expect(root.startsWith(`${realCacheRootParent()}${path.sep}`)).toBe(false);
  });
});
