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
import {
  type ClaimSourceEntry,
  DISTILL_CLAIM_CUSTOM_TYPE,
  type DistillClaim,
  resolveConfirmedClaim,
  scanBranchClaims,
} from "./session-claims";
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
  /**
   * The entry the run distills up to and including: the parent's in-memory
   * session leaf, supplied in the run-state (Q6 (e)). There is deliberately
   * no fallback to the prefix's last line — an external appender or a
   * rewound branch could put anything there, and an ops run without the
   * parent's boundary must fail loudly instead of guessing (adversarial F5).
   */
  throughEntryId?: string;
  /** Ids on the branch from that entry back to the root (the current branch). */
  branchIds: ReadonlySet<string>;
  /** Claims on the current branch, root → leaf order. */
  claims: DistillClaim[];
  /** Set when the caller named a boundary the prefix does not contain. */
  requestedMissing?: string;
}

/**
 * Read the boundary and the claims from the snapshotted prefix. The
 * current branch is the chain of `parentId` links from the boundary
 * entry, so an entry on a branch the session rewound away from is not on
 * it (r3 §2, the marker can sit on an abandoned branch).
 *
 * `expectedThrough` is the parent's decision (the leaf it read in memory
 * before stat'ing the session). It is verified to be inside this prefix
 * and is then the run's only boundary; a mismatch is a loud build failure,
 * never a silent re-derivation from the byte count.
 */
export function readSessionBoundary(
  prefixFile: string,
  expectedThrough: string,
): SessionBoundary {
  const entries: ClaimSourceEntry[] = [];
  forEachSessionLine(prefixFile, (line) => {
    if (!line.trim()) return;
    let entry: {
      type?: unknown;
      id?: unknown;
      parentId?: unknown;
      customType?: unknown;
      data?: unknown;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry.type === "session") return;
    if (typeof entry.id !== "string" || !ENTRY_ID_SHAPE.test(entry.id)) return;
    entries.push({
      type: typeof entry.type === "string" ? entry.type : "unknown",
      id: entry.id,
      parentId: typeof entry.parentId === "string" ? entry.parentId : null,
      ...(typeof entry.customType === "string"
        ? { customType: entry.customType }
        : {}),
      // `data` is only read for a claim; keeping it for every entry would
      // hold the whole conversation in memory a second time.
      ...(entry.customType === DISTILL_CLAIM_CUSTOM_TYPE
        ? { data: entry.data }
        : {}),
    });
  });
  const scan = scanBranchClaims(entries, expectedThrough);
  return {
    ...(scan.leafId !== undefined ? { throughEntryId: scan.leafId } : {}),
    branchIds: new Set(scan.branch.map((entry) => entry.id)),
    claims: scan.claims,
    ...(scan.leafId === undefined ? { requestedMissing: expectedThrough } : {}),
  };
}

/** The newest landed distill of this session's current branch. */
export interface PreviousDistill {
  commit: string;
  through: string;
}

/** Commits scanned for a previous boundary; a session lands far fewer. */
export const PREVIOUS_DISTILL_SCAN_LIMIT = 2000;

/** The vault's side of the claim confirmation, read in one log walk. */
export interface DistillTrailerIndex {
  /** Newest landed commit per `Distill-Run` id. */
  byRunId: Map<string, PreviousDistill>;
  /** Newest landed commit whose `Distill-Through` is on this branch. */
  byThrough?: PreviousDistill;
}

/**
 * Scan the default branch's recent commits for both trailers at once:
 * `Distill-Run` confirms a claim (Q6 item 2), `Distill-Through` is the
 * pre-claim progress marker. Reads origin's tracking ref when there is
 * one, else the local branch; never fetches.
 *
 * No --since (#179 review F3): a session forked or resumed into a newer
 * file would hide its own previous distill, and the scan limit already
 * bounds the walk (about 33 ms on 10k commits).
 */
export function scanDistillTrailers(args: {
  vault: string;
  defaultBranch: string;
  branchIds: ReadonlySet<string>;
}): DistillTrailerIndex {
  const index: DistillTrailerIndex = { byRunId: new Map() };
  if (args.branchIds.size === 0) return index;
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
  if (ref === undefined) return index;
  const logArgs = [
    "-C",
    args.vault,
    "log",
    "-n",
    String(PREVIOUS_DISTILL_SCAN_LIMIT),
    "--grep=^Distill-Through: ",
    "--grep=^Distill-Run: ",
    "--format=%H%x1f%(trailers:key=Distill-Run,valueonly,separator=%x2c)%x1f%(trailers:key=Distill-Through,valueonly,separator=%x2c)%x1e",
    ref,
    "--",
  ];
  const res = spawnSync("git", logArgs, {
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return index;
  for (const record of res.stdout.split("\x1e")) {
    const [commit, runs = "", throughs = ""] = record.trim().split("\x1f");
    if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) continue;
    const throughList = throughs
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    const branchThrough = throughList.find((value) =>
      args.branchIds.has(value),
    );
    for (const runId of runs
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0)) {
      if (!index.byRunId.has(runId) && throughList.length > 0) {
        index.byRunId.set(runId, { commit, through: throughList[0] });
      }
    }
    if (index.byThrough === undefined && branchThrough !== undefined) {
      index.byThrough = { commit, through: branchThrough };
    }
  }
  return index;
}

/**
 * The range a run starts after (Q6 item 2): the newest claim on the branch
 * the vault confirms, else the newest `Distill-Through` on the branch (a
 * session from before claims, or one whose claims were never mirrored).
 * Unconfirmed claims are skipped, so a no-content or failed run costs a
 * re-read of its range instead of a gap.
 */
export function resolvePreviousDistill(args: {
  trailers: DistillTrailerIndex;
  claims: readonly DistillClaim[];
  branchIds: ReadonlySet<string>;
}): { previous?: PreviousDistill; confirmedClaim?: DistillClaim } {
  const confirmed = resolveConfirmedClaim(args.claims, (runId) =>
    args.trailers.byRunId.get(runId),
  );
  if (confirmed) {
    // The CLAIM's boundary wins when it is on this branch: the trailer scan
    // pairs a run id with the first `Distill-Through` of the same commit,
    // which is the claim's entry in every real landing but could be a
    // different (8-hex) entry in a malformed one — starting the next run
    // past the wrong entry would skip real content (adversarial F6). The
    // commit's trailer is the fallback for a claim copied out of a fork.
    const through = args.branchIds.has(confirmed.claim.throughEntryId)
      ? confirmed.claim.throughEntryId
      : args.branchIds.has(confirmed.through)
        ? confirmed.through
        : confirmed.claim.throughEntryId;
    return {
      previous: { commit: confirmed.commit, through },
      confirmedClaim: confirmed.claim,
    };
  }
  return args.trailers.byThrough !== undefined
    ? { previous: args.trailers.byThrough }
    : {};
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
