/**
 * The ops pipeline's helper-side pieces (issue #176, r3 §9 Q1 a', Q6 e,
 * Q7 c). The detached build helper calls these instead of building a
 * worktree: the run gets a plain scratch directory, the boundary entry it
 * distills through, the previous distill of the same session, and the
 * napkin CLI that carries `land`.
 *
 * Kept apart from distill-workspace.ts so the helper bundle stays
 * dependency-free (no pi peer import) and each piece is testable on its
 * own.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { forEachSessionLine } from "./session-fork";

/** Which integration a run uses. `ops` is the default since #176. */
export type DistillPipeline = "ops" | "worktree";

/** The pipeline a config value names; anything but "worktree" is ops. */
export function resolveDistillPipeline(value: unknown): DistillPipeline {
  return value === "worktree" ? "worktree" : "ops";
}

/** An entry id as pi writes it, and as napkin land accepts it as a trailer. */
const ENTRY_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** What the session prefix says about the run's boundary. */
export interface SessionBoundary {
  /** The last entry in the prefix: the run distills up to and including it. */
  throughEntryId?: string;
  /** Ids on the branch from that entry back to the root (the current branch). */
  branchIds: ReadonlySet<string>;
  /** The session header's timestamp, when readable. */
  sessionStartedAt?: string;
}

/**
 * Read the boundary from the snapshotted prefix. The current branch is the
 * chain of `parentId` links from the last entry, so an entry on a branch
 * the session rewound away from is not on it (r3 §2, the marker can sit on
 * an abandoned branch).
 */
export function readSessionBoundary(prefixFile: string): SessionBoundary {
  const parents = new Map<string, string | null>();
  let last: string | undefined;
  let sessionStartedAt: string | undefined;
  forEachSessionLine(prefixFile, (line) => {
    if (!line.trim()) return;
    let entry: {
      type?: unknown;
      id?: unknown;
      parentId?: unknown;
      timestamp?: unknown;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry.type === "session") {
      if (typeof entry.timestamp === "string")
        sessionStartedAt = entry.timestamp;
      return;
    }
    if (typeof entry.id !== "string" || !ENTRY_ID_SHAPE.test(entry.id)) return;
    parents.set(
      entry.id,
      typeof entry.parentId === "string" ? entry.parentId : null,
    );
    last = entry.id;
  });
  const branchIds = new Set<string>();
  let cursor: string | null | undefined = last;
  while (typeof cursor === "string" && !branchIds.has(cursor)) {
    branchIds.add(cursor);
    cursor = parents.get(cursor);
  }
  return { throughEntryId: last, branchIds, sessionStartedAt };
}

/** The newest landed distill of this session's current branch. */
export interface PreviousDistill {
  commit: string;
  through: string;
}

/** Commits scanned for a previous boundary; a session lands far fewer. */
export const PREVIOUS_DISTILL_SCAN_LIMIT = 2000;

/**
 * Find the newest commit on the default branch whose `Distill-Through`
 * trailer names an entry on this session's current branch (Q6 (e), read
 * from the vault until the session claim lands). Reads origin's tracking
 * ref when there is one, else the local branch; never fetches.
 */
export function findPreviousDistill(args: {
  vault: string;
  defaultBranch: string;
  branchIds: ReadonlySet<string>;
  since?: string;
}): PreviousDistill | undefined {
  if (args.branchIds.size === 0) return undefined;
  const refs = [
    `refs/remotes/origin/${args.defaultBranch}`,
    `refs/heads/${args.defaultBranch}`,
  ];
  const ref = refs.find(
    (candidate) =>
      spawnSync(
        "git",
        ["-C", args.vault, "rev-parse", "--verify", "-q", candidate],
        {
          encoding: "utf-8",
        },
      ).status === 0,
  );
  if (ref === undefined) return undefined;
  const logArgs = [
    "-C",
    args.vault,
    "log",
    "-n",
    String(PREVIOUS_DISTILL_SCAN_LIMIT),
    "--grep=^Distill-Through: ",
    "--format=%H%x1f%(trailers:key=Distill-Through,valueonly,separator=%x1f)%x1e",
  ];
  if (args.since !== undefined && !Number.isNaN(Date.parse(args.since))) {
    logArgs.push(`--since=${args.since}`);
  }
  logArgs.push(ref, "--");
  const res = spawnSync("git", logArgs, {
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return undefined;
  for (const record of res.stdout.split("\x1e")) {
    const [commit, ...throughs] = record.trim().split("\x1f");
    if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) continue;
    for (const raw of throughs) {
      const through = raw.trim();
      if (args.branchIds.has(through)) return { commit, through };
    }
  }
  return undefined;
}

/**
 * The napkin CLI this package depends on. The global `napkin` can predate
 * `land` (it is whatever the user installed), so the run uses the
 * dependency's `bin/napkin.js` and runs it with pi's own node.
 */
export function resolveBundledNapkinCli(): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@cad0p/napkin");
    let dir = path.dirname(entry);
    for (let i = 0; i < 6; i++) {
      const pkg = path.join(dir, "package.json");
      if (fs.existsSync(pkg)) {
        const parsed = JSON.parse(fs.readFileSync(pkg, "utf-8")) as {
          name?: string;
          bin?: string | Record<string, string>;
        };
        if (parsed.name === "@cad0p/napkin") {
          const bin =
            typeof parsed.bin === "string" ? parsed.bin : parsed.bin?.napkin;
          if (!bin) return undefined;
          const cli = path.resolve(dir, bin);
          return fs.existsSync(cli) ? cli : undefined;
        }
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    // unresolvable: the caller falls back to the PATH napkin
  }
  return undefined;
}

/**
 * The ops pipeline's workspace factory: a plain 0700 directory at the path
 * a worktree would take, so the run-state's recomputed-path checks, the
 * wrapper's containment check and its cleanup trap work unchanged. No
 * checkout, no branch: `napkin land` builds the commits from blobs.
 */
export function createDistillScratchDir(
  _vault: string,
  _branchName: string,
  scratchPath: string,
): string {
  fs.mkdirSync(path.dirname(scratchPath), { recursive: true });
  // Exclusive: a directory that already exists belongs to someone else.
  fs.mkdirSync(scratchPath, { mode: 0o700 });
  try {
    fs.chmodSync(scratchPath, 0o700);
  } catch {
    // best-effort on filesystems without posix modes
  }
  return scratchPath;
}
