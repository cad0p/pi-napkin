import type { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  readRunState,
  resolveCacheRoot,
  runStatePath,
  SESSION_HEADER_SCAN_BYTES,
  spawnDistillInWorktree,
} from "./distill-workspace";

/**
 * #173: spawning a distill must be a main-thread no-op — no git, and no
 * parse of the parent session file.
 *
 * The git half is structural: a fake `git` first on PATH touches a marker,
 * and the test asserts the marker never appears.
 *
 * The session half used to be a wall-clock bound (`elapsed < 250 ms`) and
 * that was both flaky and weak: on a stalled CI runner the same code
 * measured 268 ms (PR #201, run 48059390323), while a full parse of the
 * small test fixture would have fit comfortably under 250 ms. Byte counting
 * replaces it. `spawnDistillInWorktree` touches the session file only
 * through `fs.statSync` and `readSessionId` (open + up to
 * `SESSION_HEADER_SCAN_BYTES` of `readSync` until the first newline), so
 * this file mocks `node:fs`, tracks the fds opened on the session path,
 * and asserts the spawn path reads no more than the header cap of a fixture
 * that is several MB long. Any whole-file read — `readFileSync`,
 * `readFile`, `createReadStream`, or a readline interface over such a
 * stream — is recorded and fails the test.
 *
 * This lives in its own file on purpose: a module mock must not leak into
 * `spawn-distill-in-worktree.test.ts` (1,300 lines of real-fs tests).
 */

const SESSION_ID = "01JSPAWNMAINTHREAD0000000";

const probe = vi.hoisted(() => {
  const state = {
    /** Absolute path of the fixture session file, set per test. */
    sessionFile: "",
    /** fds the code under test opened on that path. */
    sessionFds: new Set<number>(),
    /** Streams handed out for that path (so readline consumers are caught). */
    sessionStreams: new WeakSet<object>(),
    /** Bytes returned by `readSync` on those fds. */
    bytesRead: 0,
    /** How many times the path was opened. */
    openCount: 0,
    /** Whole-file read attempts on the path, by API name. */
    fullReads: [] as string[],
  };
  const isSession = (target: unknown): boolean =>
    typeof target === "string" &&
    state.sessionFile !== "" &&
    target === state.sessionFile;
  return { state, isSession };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();

  const openSync = (...args: Parameters<typeof actual.openSync>): number => {
    const fd = actual.openSync(...args);
    if (probe.isSession(args[0])) {
      probe.state.sessionFds.add(fd);
      probe.state.openCount += 1;
    }
    return fd;
  };

  const closeSync = (...args: Parameters<typeof actual.closeSync>): void => {
    probe.state.sessionFds.delete(args[0]);
    actual.closeSync(...args);
  };

  const readSync = (...args: Parameters<typeof actual.readSync>): number => {
    const bytesRead = actual.readSync(...args);
    if (probe.state.sessionFds.has(args[0])) {
      probe.state.bytesRead += bytesRead;
    }
    return bytesRead;
  };

  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) => {
    if (probe.isSession(args[0])) probe.state.fullReads.push("readFileSync");
    return actual.readFileSync(...args);
  };

  const readFile = (...args: Parameters<typeof actual.readFile>) => {
    if (probe.isSession(args[0])) probe.state.fullReads.push("readFile");
    return actual.readFile(...args);
  };

  const createReadStream = (
    ...args: Parameters<typeof actual.createReadStream>
  ) => {
    const stream = actual.createReadStream(...args);
    if (probe.isSession(args[0])) {
      probe.state.fullReads.push("createReadStream");
      probe.state.sessionStreams.add(stream);
    }
    return stream;
  };

  return {
    ...actual,
    openSync,
    closeSync,
    readSync,
    readFileSync,
    readFile,
    createReadStream,
  };
});

vi.mock("node:readline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:readline")>();
  const createInterface = ((options: { input?: unknown }) => {
    if (
      options?.input &&
      typeof options.input === "object" &&
      probe.state.sessionStreams.has(options.input)
    ) {
      probe.state.fullReads.push("readline");
    }
    return (actual.createInterface as (o: { input?: unknown }) => unknown)(
      options,
    );
  }) as unknown as typeof actual.createInterface;
  return { ...actual, createInterface };
});

/** Initialize a throwaway git vault with one commit + `.napkin/` scaffold. */
function createGitVault(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-cost-vault-"));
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
  fs.writeFileSync(path.join(dir, ".gitignore"), ".napkin/distill/\n");
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(path.join(dir, NAPKIN_MARKER, "config.json"), "{}");
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "seed"]);
  return dir;
}

/**
 * A valid session file that is much larger than the header scan cap: one
 * header line plus ~6 MB of entries. A full parse of this fixture is
 * unmistakable in bytes (and would also be the production regression:
 * real sessions reach this size in minutes).
 */
function createOversizedSessionFile(dir: string): {
  file: string;
  size: number;
} {
  const file = path.join(dir, "session.jsonl");
  const header = `${JSON.stringify({
    type: "session",
    id: SESSION_ID,
    cwd: dir,
    version: 3,
    timestamp: new Date(0).toISOString(),
  })}\n`;
  const entry = (i: number) =>
    `${JSON.stringify({
      type: "message",
      id: `entry-${i}`,
      parentId: i === 0 ? null : `entry-${i - 1}`,
      timestamp: new Date(i).toISOString(),
      message: { role: "user", content: "x".repeat(512 * 1024) },
    })}\n`;
  const parts = [header];
  for (let i = 0; i < 12; i += 1) parts.push(entry(i));
  const body = parts.join("");
  fs.writeFileSync(file, body);
  return { file, size: Buffer.byteLength(body) };
}

function makeMockSpawn(): typeof spawn {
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

describe("spawnDistillInWorktree main-thread cost (#173)", () => {
  let vault: string;
  let sessionDir: string;
  let sessionFile: string;
  let sessionSize: number;

  beforeEach(() => {
    vault = createGitVault();
    sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-cost-src-"));
    const created = createOversizedSessionFile(sessionDir);
    sessionFile = created.file;
    sessionSize = created.size;
    // The fixture must be big enough that "read the whole thing" cannot hide
    // under the header cap.
    expect(sessionSize).toBeGreaterThan(SESSION_HEADER_SCAN_BYTES * 2);
  });

  afterEach(() => {
    probe.state.sessionFile = "";
    probe.state.sessionFds.clear();
    probe.state.sessionStreams = new WeakSet<object>();
    probe.state.bytesRead = 0;
    probe.state.openCount = 0;
    probe.state.fullReads.length = 0;
    fs.rmSync(sessionDir, { recursive: true, force: true });
    // Remove the resolved cache root while the vault still exists: the
    // hash is computed from its realpath.
    fs.rmSync(resolveCacheRoot(vault), { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test("reads only the session header (bounded bytes) and runs no git", () => {
    // A git on PATH that records every invocation. The spawn path must not
    // reach it: the boundary comes from the in-memory leaf, the cap from
    // config, and everything git-shaped belongs to the detached helper.
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-git-shim-"));
    const marker = path.join(shimDir, "git-was-called");
    fs.writeFileSync(
      path.join(shimDir, "git"),
      `#!/usr/bin/env bash\ntouch '${marker}'\nexit 127\n`,
      { mode: 0o755 },
    );
    const savedPath = process.env.PATH;
    probe.state.sessionFile = sessionFile;
    try {
      // The shim goes after the header fixture is built: `createGitVault`
      // runs real git.
      process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
      const started = Date.now();
      const result = spawnDistillInWorktree({
        vault,
        sessionFile,
        parentCwd: sessionDir,
        maxDurationSecs: 600,
        throughEntryId: "leaf-entry-2",
        maxParallel: 4,
        spawnFn: makeMockSpawn(),
      });
      const elapsed = Date.now() - started;

      // Structural git assertion: any git child would have touched the
      // marker, whatever its exit code.
      expect(fs.existsSync(marker)).toBe(false);

      // Structural "no full session parse": no whole-file API touched the
      // session, it was opened exactly once, and only the bounded header
      // prefix was read.
      expect(probe.state.fullReads).toEqual([]);
      expect(probe.state.openCount).toBe(1);
      expect(probe.state.bytesRead).toBeGreaterThan(0);
      expect(probe.state.bytesRead).toBeLessThanOrEqual(
        SESSION_HEADER_SCAN_BYTES,
      );
      expect(probe.state.bytesRead).toBeLessThan(sessionSize);

      // ... and the bounded read still produced the header id, so this
      // cannot pass by skipping the session entirely.
      const state = readRunState(
        runStatePath(resolveCacheRoot(vault), result.workspace.branchName),
      );
      expect(state?.snapshotBytes).toBe(sessionSize);
      expect(state?.parentSessionId).toBe(SESSION_ID);

      // Generous backstop only. The structural assertions above are the
      // real check; this catches a wholesale re-introduction of the old
      // 3-5 s main-thread block without failing on a stalled runner.
      expect(elapsed).toBeLessThan(2000);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  });
});
