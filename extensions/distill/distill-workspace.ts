/**
 * Per-distill workspace management.
 *
 * Each auto-distill invocation gets its own isolated git worktree so
 * concurrent distills (interval, shutdown, or multiple pi sessions) don't
 * race on vault files. Napkin resolves the vault from cwd, so a subprocess
 * launched with cwd = worktree operates on the worktree's copy of the vault.
 *
 * Layout per worktree:
 *   <worktree-root>/
 *     .napkin/
 *       distill/
 *         session.jsonl   # forked session, pi subprocess reads this
 *         meta.json       # DistillMeta, see below
 *
 * Lifecycle:
 *   createDistillWorkspace(vault, sessionFile)
 *     \u2192 createDistillWorktree(vault, branch, path)     (git worktree add -b ...)
 *     \u2192 SessionManager.forkFrom \u2192 session.jsonl
 *     \u2192 write meta.json
 *   ... distill subprocess runs in worktree ...
 *   removeDistillWorktree(vault, worktreePath, branch)
 *     \u2192 git worktree remove --force <path>
 *     \u2192 git branch -D <branch>
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { findVault, NAPKIN_MARKER } from "@cad0p/napkin/vault";
import { resolveMaxParallel } from "./distill-limits";
import {
  distillSessionName,
  isUsableSessionName,
} from "./distill-session-name";
import { DISTILL_WRAPPER_SCRIPT } from "./scripts-paths";
import { forkSessionPrefix } from "./session-fork";

/**
 * Per-subcommand wall-clock ceiling for `git` invocations from the
 * JS-side. Typical git plumbing returns in milliseconds; this is a
 * generous upper bound that catches truly stuck operations (network
 * hangs, lock contention, fsmonitor wedges) without slowing the happy
 * path. Tuned alongside the distill cleanup-trap budget so a single
 * hung subcommand can't keep the wrapper alive past its overall
 * `timeout(1)` wall-clock budget.
 *
 * Re-exported and consumed by `auto-setup.ts`'s sibling `runGit` so
 * both call sites share a single source of truth.
 */
export const GIT_SUBCOMMAND_TIMEOUT_MS = 30_000;

/**
 * Error class thrown by distill-workspace operations. Separate class so
 * callers can distinguish workspace-layer failures (worktree / git / fs)
 * from generic Errors raised by the stdlib.
 */
export class DistillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DistillError";
  }
}

/**
 * Metadata written to each distill workspace's `meta.json`. Consumed by the
 * Phase C `/distill-status` command and the forensic error-log path: if a
 * distill crashes, the on-disk meta plus the dangling branch SHA let us
 * recover the work or at least explain it.
 *
 * Schema is append-only. Readers MUST tolerate unknown fields.
 */
export interface DistillMeta {
  /**
   * PID of the detached wrapper shell. Written first as a pre-spawn
   * placeholder (= `process.pid` of the parent pi session) by
   * `createDistillWorkspace`, rewritten to the child pid by
   * `spawnDistillInWorktree` immediately after `spawn`, and independently
   * rewritten by the wrapper itself (`$$`) after it installs its cleanup
   * trap. The wrapper rewrite is now a compatibility backstop, not the
   * sole liveness write. Liveness checks (`/distill-status.alive`,
   * `cleanupStaleWorktrees`) use this field via `process.kill(pid, 0)`.
   */
  pid: number;
  /** Absolute path to the main vault (NOT the worktree). */
  vault: string;
  /** Git branch name created for this distill, e.g. `distill/a1b2c3-1715198400`. */
  branch: string;
  /** ISO-8601 timestamp when the workspace was created. */
  startedAt: string;
  /** Absolute path to the parent session's .jsonl (for traceability). */
  parentSession: string;
  /**
   * HEAD commit SHA (in the main repo) at the moment the worktree was
   * created. Used by per-distill-completion overlap detection to enumerate
   * exactly the files the distill affected (post-squash, from the main
   * vault):
   *
   *   git -C <vaultPath> log --name-only <startSha>..HEAD
   *
   * Absent on meta.json files written by pre-Phase-C2 code paths — readers
   * MUST tolerate undefined and fall back to scanning the whole worktree.
   */
  startSha?: string;
  /**
   * ISO-8601 timestamp written by the wrapper when its EXIT trap starts.
   * Presence means the distill process has finished even if worktree
   * removal failed afterwards. Optional because pre-fix metas and metas
   * from wrappers that never started do not carry it.
   */
  finishedAt?: string;
}

/**
 * Handle returned by `createDistillWorkspace`. All paths are absolute and
 * live inside the worktree root.
 */
export interface DistillWorkspace {
  /** Worktree root (the `cwd` for the distill subprocess). */
  worktreePath: string;
  /** Branch name created for this distill (unique per invocation). */
  branchName: string;
  /** Path to the forked session .jsonl inside the worktree. */
  sessionForkPath: string;
  /** Path to meta.json inside the worktree. */
  metaPath: string;
  /**
   * Vault HEAD SHA at workspace-creation time — the distill's fork point.
   * Used by per-completion overlap detection (R7-PERF-2): once the distill
   * has squash-merged onto main, `git log --name-only <startSha>..HEAD`
   * from the main vault enumerates exactly the files the distill
   * affected. Undefined if HEAD couldn't be resolved at creation time
   * (e.g. fresh repo with no commits) — callers must tolerate that.
   */
  startSha?: string;
}

/**
 * Generate a unique branch name per distill invocation. Format:
 *   distill/<6-hex-nonce>-<epoch-seconds>
 *
 * Nonce prevents collisions when two distills fire in the same second (unlikely
 * but cheap to prevent; relying on timestamp alone is a latent race).
 */
export function generateDistillBranchName(
  now: Date = new Date(),
  nonceHex?: string,
): string {
  const nonce = nonceHex ?? randomBytes(3).toString("hex");
  const epoch = Math.floor(now.getTime() / 1000);
  return `distill/${nonce}-${epoch}`;
}

/**
 * Relative path (from worktree root) of the distill `.napkin/distill/` dir.
 */
export const DISTILL_SUBDIR = path.join(NAPKIN_MARKER, "distill");

export const DISTILL_PROMPT_CACHE_KEY_ENV = "NAPKIN_DISTILL_PROMPT_CACHE_KEY";

/**
 * Resolve the root directory where this vault's distill worktrees live.
 * Follows XDG Base Directory Spec: `~/.cache/napkin-distill/<hash>/` by
 * default, `$XDG_CACHE_HOME/napkin-distill/<hash>/` when set.
 *
 * `<hash>` is the first 16 hex chars of sha256(vaultContentPath) — stable
 * per vault, unique across vaults. Prevents worktrees from two different
 * vaults colliding under the same cache dir while keeping the path short
 * and inspectable.
 *
 * Worktree placement outside the vault is deliberate:
 *   - Cloud-sync pollution: OneDrive/Dropbox don't respect `.gitignore`;
 *     in-vault worktrees would upload tens of MB per distill spawn.
 *   - Filesystem-walker pollution: Obsidian plugins and `find` descend
 *     into worktrees and would see N full vault copies for N concurrent
 *     distills.
 *   - Autocommit-cron noise: a vault's autocommit hook can surface
 *     in-vault worktrees as gitlinks under some command sequences.
 *   - Git convention: git-worktree docs show worktrees as siblings of
 *     the main repo, never nested inside it.
 *   - Safety escape hatch: `rm -rf ~/.cache/napkin-distill/<hash>/` is
 *     always safe — anything valuable is already on main or was never
 *     going to commit.
 *
 * @param vaultContentPath Absolute path to the vault's content root
 *   (`napkin.vault.contentPath`, NOT configPath — they're distinct in
 *   subdir layout and we want one hash per vault, not per config dir).
 *
 * The path is canonicalised through `fs.realpathSync` before hashing so
 * equivalent paths that differ only in symlink presence (e.g.
 * `~/workplace` → `/workplace/pcad`) resolve to the same cache dir. A
 * stale symlink (ENOENT) falls back to the raw path so the caller sees
 * a deterministic hash rather than an unrelated throw.
 */
export function resolveCacheRoot(vaultContentPath: string): string {
  const cacheHome =
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  let canonical: string;
  try {
    canonical = fs.realpathSync(vaultContentPath);
  } catch {
    // Broken symlink, missing dir, or permission error — fall back to the
    // raw path. Produces a stable hash for the same input even if the
    // realpath machinery is unavailable; worst case is that two different
    // views of the same vault hash to different cache dirs, which is the
    // pre-R4-L-1 behaviour.
    canonical = vaultContentPath;
  }
  const vaultHash = createHash("sha256")
    .update(canonical)
    .digest("hex")
    .slice(0, 16);
  return path.join(cacheHome, "napkin-distill", vaultHash);
}

// ============================================================================
// Run-state model (issue #173 / decision D1)
// ============================================================================
//
// The workspace build (sweep, health check, `git worktree add`, session
// fork, session-writes copy, prompt build) runs in the DETACHED wrapper's
// Node helper (`create-workspace.mjs`), not in pi's process: pi only writes
// this state file and spawns the wrapper, keeping the main-thread block
// under 10 ms. The state file is the single lifecycle record every side
// understands:
//
//   queued    — written by pi at spawn time, before the wrapper exists.
//   building  — the helper picked the request up and owns the build; its
//               pid and the wrapper shell's pid are recorded here.
//   running   — build complete (worktree, fork, autocommit, prompt all in
//               place); the wrapper is about to invoke the agent.
//   finished  — the wrapper's EXIT trap ran with a success-class outcome.
//   failed    — the build or the run failed; terminalClass carries the
//               outcome class.
//
// The sweep (`sweepStaleWorktrees`) reads these files for two reasons:
//   1. a worktree whose meta.json is missing but whose run-state names a
//      LIVE pid is a build in progress and must never be reaped — the
//      pre-D1 sweep could not observe this window at all because the build
//      was serialized inside the spawning pi process;
//   2. a build whose recorded pids are all dead is a crashed build: the
//      sweep may reap it immediately instead of waiting for the 60-minute
//      freshness fallback (stale-lock recovery).
//
// Terminal files are garbage-collected by the sweep once they are old; the
// completion poller reads `startSha` from them within seconds of the run
// ending, so an hour of retention is far more than needed.

/** Lifecycle states of one distill run. Append-only schema: readers MUST tolerate unknown fields and unknown future states. */
export type DistillRunStateName =
  | "queued"
  /**
   * Waiting for a per-vault slot or for the same session's previous run
   * (r3 §9 Q5 (b)). The helper is alive and owns the record; nothing has
   * been built yet. Both pipelines queue the same way.
   */
  | "waiting"
  | "building"
  | "running"
  | "finished"
  | "failed";

/**
 * The run-state record. Written atomically (tmp + rename) at every
 * transition so concurrent readers never observe a partial file.
 */
export interface DistillRunState {
  /** Schema version, currently 1. */
  version: number;
  state: DistillRunStateName;
  /** Absolute path to the main vault content root (NOT a worktree). */
  vault: string;
  /** Absolute path to the vault's config dir (`.napkin`). */
  configPath: string;
  /** Absolute path of the wrapper's forensic/error-log directory. */
  errorDir: string;
  /** Distill branch name, `distill/<hex>-<epoch>`. */
  branchName: string;
  /** Absolute path the worktree will be (or was) created at. */
  worktreePath: string;
  /** Absolute path of the forked session file inside the worktree. */
  sessionForkPath: string;
  /** Absolute path of the parent session .jsonl. */
  sessionFile: string;
  /**
   * Byte length of the parent session file at spawn time. The helper
   * forks exactly this prefix (trimmed to the last line boundary), so
   * entries pi appends after the decision neither corrupt the copy nor
   * silently ride a distill that did not decide on them.
   */
  snapshotBytes: number;
  /** Parent pi session's cwd (prompt-cache parity). */
  parentCwd: string;
  /** Parent session id, when readable. */
  parentSessionId?: string;
  /** Optional `<provider>/<id>` model override. */
  model?: string;
  /** The chat's own list, as `pi --models` takes it (session-models.ts). */
  models?: string;
  /** Hard wall-clock budget for the agent task, in seconds. */
  maxDurationSecs: number;
  /** Resolved distill cache root the worktree lives under. */
  cacheRoot: string;
  /** ISO-8601 when pi wrote the request. */
  queuedAt: string;
  /** Pid of the pi process that wrote the request. */
  spawnedByPid: number;
  /** Pid of the build helper process. */
  buildPid?: number;
  /** Pid of the wrapper shell — the run's liveness token once building. */
  wrapperPid?: number;
  buildingAt?: string;
  runningAt?: string;
  finishedAt?: string;
  /** Outcome sidecar class once terminal (`merged-content`, `failed:x`, …). */
  terminalClass?: string;
  /**
   * `dev:ino` of the session file at spawn time (review round-1 finding
   * 18). pi's session file is append-only in normal operation, but a
   * wholesale replacement (migration rewrite, manual swap) invalidates
   * the byte-count snapshot silently — same length or longer, different
   * content. The helper compares the inode before copying and fails the
   * build loudly on mismatch: a replaced file is not the file the
   * distill decided on.
   */
  sessionInode?: string;
  /** Vault HEAD at worktree creation — the overlap diff fork point. */
  startSha?: string;
  defaultBranch?: string;
  /** SHA of the session-writes autocommit in the worktree, when created. */
  autocommit?: string | null;
  /** Short failure description on the failed state. */
  failureReason?: string;
  /**
   * Which integration the run uses (#176). Absent on records written before
   * the switch, which are worktree runs. `ops` builds a scratch directory
   * at `worktreePath` instead of a worktree and lands through `napkin land`.
   */
  pipeline?: "ops" | "worktree";
  /**
   * The run's boundary (`Distill-Through`), written by the PARENT from its
   * in-memory session leaf at decision time (r3 §9 Q6 (e)) and verified by
   * the helper against the snapshotted prefix. Absent on records written
   * before the claim schema, where the helper derives it from the prefix.
   */
  throughEntryId?: string;
  /** Ops runs: the previous landed distill of this session's branch. */
  previousDistill?: { commit: string; through: string };
  /**
   * Cap on concurrent runs for this vault (`distill.maxParallel`), resolved
   * by the parent and re-validated by the helper. Absent on records written
   * before the cap: the helper falls back to the default.
   */
  maxParallel?: number;
  /** ISO-8601 when the helper started waiting for a queue slot. */
  waitingAt?: string;
  /**
   * The distill child's OWN session name (`<parent name>-distill`, see
   * `distillSessionName`), set only when the parent session is named. The
   * fork inherits the parent's `session_info` entry, so without this the
   * child is listed under the parent's name — a second copy of the
   * interactive session (issue #223). The wrapper passes it to the child as
   * `pi --name`. Absent on unnamed parents (pre-#223 behaviour) and on
   * records written before the field existed.
   */
  distillSessionName?: string;
}

/**
 * Path of the run-state file for a distill branch. Lives in the cache root
 * next to the worktrees so the sweep sees it in one readdir, and so it
 * survives the worktree's removal — the completion poller reads `startSha`
 * from it after the worktree is gone.
 */
export function runStatePath(cacheRoot: string, branchName: string): string {
  return path.join(
    cacheRoot,
    `${branchName.slice("distill/".length)}.request.json`,
  );
}

/**
 * Atomically write a run-state record (tmp file + rename, same filesystem,
 * fsync before and after so a crash cannot resurrect a zero-byte or stale
 * record — review round-1). Mode 0600: the record names session paths and
 * vault layout, and the cache root itself is 0700.
 * Throws on I/O error — state transitions are load-bearing for the sweep,
 * so a write that cannot land must surface to the caller rather than
 * silently desynchronise the lifecycle.
 */
export function writeRunStateAtomic(
  statePath: string,
  state: DistillRunState,
): void {
  const tmp = `${statePath}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, statePath);
  // Best-effort directory fsync so the rename itself is durable. Not every
  // filesystem supports opening a directory — failure here is not fatal.
  try {
    const dfd = fs.openSync(path.dirname(statePath), "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    // best-effort durability only
  }
}

/**
 * Maximum byte size of a legitimate run-state file. Real requests are
 * ~1 KB of JSON; a cap refuses pathologically large or adversarially
 * planted files before JSON.parse can burn memory/CPU in the helper
 * (review round-1 finding 19).
 */
export const RUN_STATE_MAX_BYTES = 1024 * 1024;

/**
 * Read a run-state file. Returns null when the file is missing, unreadable,
 * malformed, or fails the minimal schema check — callers treat any of those
 * as "no usable state", never as proof the run is dead.
 */
export function readRunState(statePath: string): DistillRunState | null {
  try {
    const st = fs.statSync(statePath);
    if (st.size > RUN_STATE_MAX_BYTES) return null;
    const raw = fs.readFileSync(statePath, "utf-8");
    const parsed = JSON.parse(raw) as DistillRunState;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.state !== "string" ||
      typeof parsed.branchName !== "string" ||
      typeof parsed.worktreePath !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Read-merge-write a run-state transition. Throws when the file cannot be
 * read or written — the helper treats that as a build failure because a
 * lifecycle the sweep cannot observe is unsafe to continue.
 *
 * Terminal states are sticky: once a run is `finished` or `failed`, a
 * late non-terminal write (an orphaned helper's delayed `running`
 * transition landing after the wrapper trap already recorded the
 * terminal state — review round-1 finding 13) is refused rather than
 * resurrecting the run in the lifecycle record.
 */
export function transitionRunState(
  statePath: string,
  patch: Partial<DistillRunState>,
): DistillRunState {
  const current = readRunState(statePath);
  if (!current) {
    throw new DistillError(
      `run-state file missing or unreadable at transition: ${statePath}`,
    );
  }
  if (
    (current.state === "finished" || current.state === "failed") &&
    patch.state !== undefined &&
    patch.state !== "finished" &&
    patch.state !== "failed"
  ) {
    throw new DistillError(
      `refusing terminal→non-terminal run-state transition (${current.state} → ${patch.state}) at ${statePath}`,
    );
  }
  const next = { ...current, ...patch };
  writeRunStateAtomic(statePath, next);
  return next;
}

/**
 * Strictly validate a run-state record for consumption by the detached
 * build helper (review round-1 finding 2). The file lives in a writable
 * cache directory and drives `git worktree` operations plus recursive
 * deletion, so nothing in it may be trusted by shape alone:
 *
 *   - schema: every required field present, correct type, sane bounds;
 *   - `branchName` matches the generated `distill/<hex>-<epoch>` shape;
 *   - every path absolute; `worktreePath`/`sessionForkPath`/`cacheRoot`
 *     must EQUAL the values independently recomputed from `vault` +
 *     `branchName` — the file's copies are never trusted;
 *   - `errorDir` contained in `configPath`.
 *
 * Returns a list of violations; empty means valid. Never throws — a
 * malformed file is data, not an exception.
 */
export function validateRunState(state: DistillRunState): string[] {
  const violations: string[] = [];
  const need = (cond: boolean, msg: string) => {
    if (!cond) violations.push(msg);
  };
  need(state.version === 1, `version must be 1 (got ${state.version})`);
  need(
    ["queued", "waiting", "building", "running", "finished", "failed"].includes(
      state.state,
    ),
    `unknown state '${state.state}'`,
  );
  const abs = (v: unknown): v is string =>
    typeof v === "string" && path.isAbsolute(v);
  for (const key of [
    "vault",
    "configPath",
    "errorDir",
    "worktreePath",
    "sessionForkPath",
    "sessionFile",
    "parentCwd",
    "cacheRoot",
  ] as const) {
    need(abs(state[key]), `${key} must be an absolute path`);
  }
  // NOTE: no early return on the branch name here. An earlier revision
  // bailed out when `branchName` was not an absolute path — which it never
  // is — so every recomputed-path check below was dead code for every
  // record (caught by create-workspace-guards.test.ts). The only bail-out
  // is the accumulated-violations gate above.
  need(
    /^distill\/[0-9a-f]{6,32}-\d{6,}$/.test(state.branchName),
    `branchName '${state.branchName}' does not match the generated shape`,
  );
  need(
    state.pipeline === undefined ||
      state.pipeline === "ops" ||
      state.pipeline === "worktree",
    `pipeline must be "ops" or "worktree" (got ${JSON.stringify(state.pipeline)})`,
  );
  need(
    state.throughEntryId === undefined ||
      (typeof state.throughEntryId === "string" &&
        /^[A-Za-z0-9_-]{1,64}$/.test(state.throughEntryId)),
    `throughEntryId must be an entry id`,
  );
  // #179 review F7: the previous distill reaches the prompt, so it must be
  // a commit sha and an entry id, never free text from the cache dir.
  need(
    state.previousDistill === undefined ||
      (typeof state.previousDistill === "object" &&
        state.previousDistill !== null &&
        typeof state.previousDistill.commit === "string" &&
        /^[0-9a-f]{40,64}$/.test(state.previousDistill.commit) &&
        typeof state.previousDistill.through === "string" &&
        /^[A-Za-z0-9_-]{1,64}$/.test(state.previousDistill.through)),
    `previousDistill must be { commit: <sha>, through: <entry id> }`,
  );
  need(
    Number.isSafeInteger(state.snapshotBytes) && state.snapshotBytes >= 0,
    `snapshotBytes must be a non-negative safe integer`,
  );
  need(
    Number.isSafeInteger(state.maxDurationSecs) &&
      state.maxDurationSecs > 0 &&
      state.maxDurationSecs <= 24 * 3600,
    `maxDurationSecs must be a positive integer within one day`,
  );
  need(
    Number.isSafeInteger(state.spawnedByPid) && state.spawnedByPid > 0,
    `spawnedByPid must be a positive integer`,
  );
  // The cap decides how many runs a vault may hold at once, so a corrupt
  // value must not silently mean "unlimited" or "zero".
  need(
    state.maxParallel === undefined ||
      (Number.isSafeInteger(state.maxParallel) &&
        state.maxParallel >= 1 &&
        state.maxParallel <= 64),
    `maxParallel must be an integer in [1, 64]`,
  );
  need(
    state.waitingAt === undefined ||
      (typeof state.waitingAt === "string" &&
        !Number.isNaN(Date.parse(state.waitingAt))),
    `waitingAt must be an ISO-8601 timestamp`,
  );
  // The child's name reaches argv as `pi --name <value>` and the wrapper's
  // environment through emit-env, so a record must never hand it something
  // the writer would not: a non-empty, single-line string (issue #223).
  need(
    state.distillSessionName === undefined ||
      isUsableSessionName(state.distillSessionName),
    `distillSessionName must be a non-empty single-line string`,
  );
  need(
    state.models === undefined || isUsableSessionName(state.models),
    `models must be a non-empty single-line string`,
  );
  // `queuedAt` gates the decision-time filter on session writes: an
  // unparseable value silently turns that filter off, so a wrote-after-the-
  // decision file would ride this distill's autocommit (round-2 adversarial
  // F5).
  need(
    typeof state.queuedAt === "string" &&
      !Number.isNaN(Date.parse(state.queuedAt)),
    `queuedAt must be an ISO-8601 timestamp`,
  );
  if (violations.length > 0) return violations;
  // Recomputed-path equality: the file's copies are assertions, not input.
  const suffix = state.branchName.slice("distill/".length);
  const wantCacheRoot = resolveCacheRoot(state.vault);
  need(
    state.cacheRoot === wantCacheRoot,
    `cacheRoot mismatch: file says ${state.cacheRoot}, recomputed ${wantCacheRoot}`,
  );
  const wantWorktree = path.join(state.cacheRoot, suffix);
  need(
    state.worktreePath === wantWorktree,
    `worktreePath mismatch: file says ${state.worktreePath}, recomputed ${wantWorktree}`,
  );
  const wantFork = path.join(wantWorktree, DISTILL_SUBDIR, "session.jsonl");
  need(
    state.sessionForkPath === wantFork,
    `sessionForkPath mismatch: file says ${state.sessionForkPath}, recomputed ${wantFork}`,
  );
  // configPath is recomputed, not read: the file's copy is an assertion.
  // Without this the errorDir containment check below is circular — a
  // record claiming `configPath: "/"` would make ANY absolute errorDir
  // "contained" and steer the failure writer's mkdir/append anywhere the
  // user can write (review round-2 adversarial N7).
  //
  // Recomputation goes through napkin itself rather than a hardcoded
  // `<vault>/.napkin`: napkin also resolves the nested Obsidian layout
  // (`<vault>/.obsidian/.napkin`), and `resolveDistillErrorDir` already
  // asks napkin for the config dir. Pure string matching would have
  // disabled distillation permanently on every nested-layout vault
  // (round-3 functional finding).
  let wantConfigPath: string;
  try {
    wantConfigPath = findVault(state.vault).configPath;
  } catch {
    violations.push(
      `vault does not resolve to a napkin config: ${state.vault}`,
    );
    return violations;
  }
  // Third condition (round-2 adversarial F3): the resolved config dir must
  // live INSIDE the vault the record names. napkin's findVault falls back to
  // the user's global config when the directory has none, so equality alone
  // would accept a record pointing at an arbitrary directory and validate
  // its errorDir against the global vault's config dir.
  const relVault = path.relative(state.vault, wantConfigPath);
  need(
    relVault.length > 0 &&
      !relVault.startsWith("..") &&
      !path.isAbsolute(relVault),
    `napkin resolved a config dir outside the record's vault: ${wantConfigPath}`,
  );
  need(
    state.configPath === wantConfigPath,
    `configPath mismatch: file says ${state.configPath}, napkin resolves ${wantConfigPath}`,
  );
  const relErr = path.relative(wantConfigPath, state.errorDir);
  need(
    relErr.length > 0 && !relErr.startsWith("..") && !path.isAbsolute(relErr),
    `errorDir must live inside the vault's config dir`,
  );
  return violations;
}

/**
 * True when the state names a live OWNER process. Only the wrapper shell
 * and the build helper count: ownership of the run passes from pi to the
 * detached wrapper at spawn time — that is the whole point of the
 * shutdown distill surviving pi's exit — so `spawnedByPid` is
 * deliberately excluded. Counting it would keep a crashed build "live"
 * for the entire lifetime of the parent pi (days for a long-lived
 * orchestrator) and the sweep could never reclaim the debris; excluding
 * it is safe because a worktree can only exist after the helper has
 * recorded `buildPid`/`wrapperPid` in the building transition (which
 * happens before `git worktree add`), and because the sweep's dirty and
 * ancestry probes still protect any committed work regardless of pid
 * evidence. Pids are best-effort tokens.
 */
export function runStateHasLivePid(state: DistillRunState): boolean {
  for (const pid of [state.wrapperPid, state.buildPid]) {
    if (typeof pid === "number" && pid > 0 && isPidAlive(pid)) return true;
  }
  return false;
}

/**
 * Throws `DistillError` if `vaultPath` is not a git repository. Phase B
 * requires auto-distill to run in a git context; Phase C's auto-init wires
 * session_start so this throw should never fire in practice for
 * distill.enabled vaults.
 */
function assertVaultIsGitRepo(vaultPath: string): void {
  const gitDir = path.join(vaultPath, ".git");
  if (!fs.existsSync(gitDir)) {
    throw new DistillError(
      `vault not a git repo: ${vaultPath} (auto-distill requires git; Phase C wires auto-init)`,
    );
  }
}

/**
 * Canonicalise a path for the "is this write inside the vault?" comparison:
 * resolve symlinks, and for a path that does not exist yet, resolve the
 * nearest existing ancestor and re-attach the rest. macOS's
 * /var → /private/var tmpdir and symlinked vaults are why a plain lexical
 * compare is wrong; a missing file is why the realpath cannot simply fall
 * back to the raw spelling (that would report it as outside-vault instead
 * of missing).
 */
function realpathOrSelf(p: string): string {
  return canonicalPath(p);
}

const SESSION_HEADER_READ_BYTES = 64 * 1024;

/**
 * Upper bound on how many bytes of the session file the spawn path may
 * read while looking for the header line (`readSessionId`). Exported so
 * the main-thread-cost test can assert the bound structurally instead of
 * timing the call: a regression that parses the whole session would read
 * orders of magnitude more than this.
 */
export const SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

function parseSessionHeaderId(line: string): string | undefined {
  try {
    const parsed = JSON.parse(line) as { type?: unknown; id?: unknown };
    if (parsed.type === "session" && typeof parsed.id === "string") {
      return parsed.id;
    }
  } catch {
    // Malformed first line — no cache key.
  }
  return undefined;
}

/**
 * Read the parent session id from the first JSONL header line without
 * materialising the whole session file. Long-lived orchestrator sessions
 * can exceed V8's maximum string length; parsing the full file here both
 * threw ERR_STRING_TOO_LONG and orphaned the just-created worktree before
 * the wrapper was ever spawned.
 *
 * Exported for regression tests; production callers remain internal.
 */
export function readSessionId(sessionFile: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(sessionFile, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BYTES);
    let pending = "";
    let scanned = 0;
    while (scanned < SESSION_HEADER_SCAN_BYTES) {
      const bytesToRead = Math.min(
        buffer.length,
        SESSION_HEADER_SCAN_BYTES - scanned,
      );
      const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, null);
      if (bytesRead === 0) break;
      scanned += bytesRead;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      const newline = pending.indexOf("\n");
      if (newline !== -1) {
        return parseSessionHeaderId(pending.slice(0, newline));
      }
    }
    pending += decoder.end();
    const firstLine = pending.split("\n", 1)[0];
    return parseSessionHeaderId(firstLine);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close; the header read is already complete.
      }
    }
  }
}

/**
 * Invoke `git` inside a specific cwd. Returns `{status, stdout, stderr}`.
 * Does not throw on non-zero exit \u2014 callers decide how to react (retry,
 * translate to DistillError, ignore, \u2026). 30s timeout per call is a sanity
 * ceiling; normal git invocations complete in milliseconds.
 *
 * `env: process.env` is required for Bun: unlike Node, Bun's spawnSync
 * does NOT propagate mutations to `process.env` to the child unless
 * `env` is passed explicitly (it snapshots env at runtime startup).
 * Without this, tests that manipulate PATH (e.g. to shim `git`) would
 * silently exec the real git. Matches the same fix in `auto-setup.ts`.
 */
function runGit(
  cwd: string,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout: GIT_SUBCOMMAND_TIMEOUT_MS,
    env: process.env,
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

/**
 * Result of copySessionWritesToWorktree. copied and each skipped[].path
 * are vault-relative when the input resolved inside the vault; outside-vault
 * skips keep the original spelling for diagnostics.
 */
export interface CopySessionWritesResult {
  copied: string[];
  skipped: Array<{ path: string; reason: string }>;
  /**
   * SHA of the autocommit created in the worktree for the copied session
   * writes, or null when nothing was copied. The distill agent rebuilds the
   * two-commit history on top of origin from this SHA.
   */
  autocommit: string | null;
  /** Absolute path of the worktree manifest the agent reads in its push step. */
  manifestPath: string;
}

/**
 * Worktree-relative path of the session-writes manifest. Lives under the
 * distill runtime dir, which is gitignored in production and excluded from
 * every distill commit (prompt + wrapper both exclude `.napkin/distill/`).
 */
export const SESSION_WRITES_MANIFEST = path.join(
  NAPKIN_MARKER,
  "distill",
  "session-writes.json",
);

/**
 * Copy files the parent session wrote directly in the shared vault checkout
 * into this distill's worktree, at the same vault-relative paths.
 *
 * The distill agent only commits what exists in its worktree. Session writes
 * that bypassed napkin's shim (a direct write/edit tool call or a shell
 * redirect into the vault) would otherwise remain uncommitted in the shared
 * checkout indefinitely. This helper is the handoff point: it copies, never
 * removes, so the shared checkout remains byte-for-byte untouched and the
 * vault's own sync can reconcile it after the distill commit lands.
 *
 * Inclusion rules (intentionally conservative):
 *   - resolve relative tool paths against the parent session cwd;
 *   - skip anything outside the vault, anything under .git, non-files,
 *     ignored paths, and paths git does not report as modified/untracked;
 *   - copy regular files only, creating parent directories in the worktree.
 *
 * Throws DistillError when a file that passed all filters cannot be copied.
 * Setup then rolls back the workspace rather than silently dropping session
 * output from the distill commit.
 */
export function copySessionWritesToWorktree(args: {
  vaultPath: string;
  worktreePath: string;
  parentCwd: string;
  touchedFiles: Iterable<string>;
  /** Short session label for the autocommit message (id or name). */
  sessionLabel?: string;
  /**
   * Epoch-ms of the distill decision (the run-state's `queuedAt`). When
   * set, a touched file whose mtime is newer is SKIPPED: the file was
   * modified after pi decided what to distill, and its current bytes were
   * never part of that decision. Copying them would fold an unrelated edit
   * into this distill's autocommit (review round-2 adversarial N5). The
   * write stays in the shared vault for the next distill — the dirty
   * tracked file is also the backstop that keeps it from being stranded.
   */
  notModifiedAfterMs?: number;
}): CopySessionWritesResult {
  // Canonicalise BOTH sides before comparing (round-4 CI finding, macOS):
  // os.tmpdir() is /var/folders/… which realpaths to /private/var/folders/…,
  // and users' vaults are frequently reached through a symlink (~/vault →
  // /mnt/x). A lexical `path.relative` between the raw spellings then says
  // "outside the vault" and the session's own write is silently dropped
  // from the autocommit. realpathOrSelf falls back to the lexical form when
  // the path does not exist (a missing touched file is reported as
  // "missing" below, not as "outside-vault").
  const vaultRoot = realpathOrSelf(args.vaultPath);
  const result: CopySessionWritesResult = {
    copied: [],
    skipped: [],
    autocommit: null,
    manifestPath: path.join(args.worktreePath, SESSION_WRITES_MANIFEST),
  };
  const seen = new Set<string>();

  for (const rawPath of args.touchedFiles) {
    if (typeof rawPath !== "string" || rawPath.length === 0) continue;
    const absolute = realpathOrSelf(
      path.isAbsolute(rawPath)
        ? path.normalize(rawPath)
        : path.resolve(args.parentCwd, rawPath),
    );
    const rel = path.relative(vaultRoot, absolute);
    if (
      rel.length === 0 ||
      rel.startsWith("..") ||
      path.isAbsolute(rel) ||
      rel === ".git" ||
      rel.startsWith(".git" + path.sep)
    ) {
      result.skipped.push({ path: rawPath, reason: "outside-vault" });
      continue;
    }
    if (seen.has(rel)) continue;
    seen.add(rel);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      result.skipped.push({ path: rel, reason: "missing" });
      continue;
    }
    if (!stat.isFile()) {
      result.skipped.push({ path: rel, reason: "not-a-file" });
      continue;
    }

    // --no-index is load-bearing: without it git can suppress ignore answers
    // for tracked paths. The contract is simply "ignored files do not ride
    // the distill commit", regardless of how they became tracked.
    const ignored = runGit(vaultRoot, [
      "check-ignore",
      "-q",
      "--no-index",
      "--",
      rel,
    ]);
    if (ignored.status === 0) {
      result.skipped.push({ path: rel, reason: "ignored" });
      continue;
    }
    if (ignored.status !== 1) {
      result.skipped.push({ path: rel, reason: "ignore-check-failed" });
      continue;
    }

    const status = runGit(vaultRoot, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--",
      rel,
    ]);
    if (status.status !== 0) {
      result.skipped.push({ path: rel, reason: "status-check-failed" });
      continue;
    }
    if (status.stdout.trim().length === 0) {
      result.skipped.push({ path: rel, reason: "unmodified" });
      continue;
    }

    // Decision-time gate (N5): the bytes on disk now are not the bytes the
    // distill decided on when a file was touched after `queuedAt`. Skip it
    // and let the next distill carry it; the shared checkout keeps the
    // write, so nothing is lost.
    if (
      args.notModifiedAfterMs !== undefined &&
      stat.mtimeMs > args.notModifiedAfterMs
    ) {
      result.skipped.push({ path: rel, reason: "modified-after-snapshot" });
      continue;
    }

    const destination = path.join(args.worktreePath, rel);
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(absolute, destination);
      fs.chmodSync(destination, stat.mode & 0o777);
    } catch (err) {
      throw new DistillError(
        "failed to copy session write " +
          rel +
          " into distill worktree: " +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    result.copied.push(rel);
  }

  // The manifest is the agent's source of truth for the autocommit: it names
  // the exact paths that belong to the session (not to the distill's own
  // notes) and the autocommit SHA whose bytes must be re-staged when the
  // agent rebuilds linear history on top of origin.
  const baseSha = runGit(args.worktreePath, [
    "rev-parse",
    "HEAD",
  ]).stdout.trim();
  const writeManifest = (): void => {
    fs.mkdirSync(path.dirname(result.manifestPath), { recursive: true });
    fs.writeFileSync(
      result.manifestPath,
      `${JSON.stringify(
        {
          session: args.sessionLabel ?? "unknown",
          base: baseSha,
          autocommit: result.autocommit,
          paths: result.copied,
        },
        null,
        2,
      )}\n`,
    );
  };

  if (result.copied.length === 0) {
    writeManifest();
    return result;
  }

  // Commit (a): exactly the copied session writes, byte-for-byte, before the
  // distill agent runs. Separating it here (rather than in the prompt) is what
  // guarantees a parallel distill can never fold another session's files into
  // its own autocommit: this commit exists only for paths in THIS session's
  // touched set.
  const add = runGit(args.worktreePath, ["add", "--", ...result.copied]);
  if (add.status !== 0) {
    throw new DistillError(
      `failed to stage session writes in distill worktree: ${add.stderr.trim()}`,
    );
  }
  const n = result.copied.length;
  const message = `autocommit: ${n} file${n === 1 ? "" : "s"} written by session ${args.sessionLabel ?? "unknown"}`;
  const commit = runGit(args.worktreePath, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  ]);
  if (commit.status !== 0) {
    throw new DistillError(
      `failed to create the session autocommit in the distill worktree: ${commit.stderr.trim()}`,
    );
  }
  result.autocommit = runGit(args.worktreePath, [
    "rev-parse",
    "HEAD",
  ]).stdout.trim();
  writeManifest();
  return result;
}

/**
 * Create a git worktree at `worktreePath` checked out to a fresh branch
 * `branchName` rooted at the vault's HEAD.
 *
 * Precondition: vault is a git repo with at least one commit (HEAD
 * resolvable). Phase C's auto-init ensures both.
 *
 * @throws DistillError if:
 *   - vault has no `.git/` directory
 *   - `git worktree add` exits non-zero (branch collision, dirty state, ...)
 *
 * @returns absolute worktree path on success (same as input, for chaining).
 */
export function createDistillWorktree(
  vaultPath: string,
  branchName: string,
  worktreePath: string,
): string {
  assertVaultIsGitRepo(vaultPath);

  // Verify HEAD resolves to a valid commit. An empty repo (git init
  // without any commit) has .git/HEAD pointing at refs/heads/main but no
  // commits to resolve to. `git worktree add ... HEAD` fails with exit
  // 128: "fatal: invalid reference: HEAD". Surface this as a DistillError
  // the caller can catch and log gracefully rather than a cryptic git
  // exit.
  //
  // auto-setup seeds an empty commit so the happy path never hits this,
  // but the guard stays cheap and catches vaults where .git came from
  // outside auto-setup (user's own `git init`, brazil workspace
  // scaffolding, etc.) and never got a commit.
  const headCheck = runGit(vaultPath, ["rev-parse", "--verify", "HEAD"]);
  if (headCheck.status !== 0) {
    throw new DistillError(
      `vault git repo has no commits yet (HEAD unresolvable); ` +
        `auto-distill can't create a worktree. Make an initial commit in ` +
        `${vaultPath} before using auto-distill, or rerun setup.`,
    );
  }

  // Ensure the parent of worktreePath exists; `git worktree add` requires a
  // non-existent target directory but will happily create intermediate dirs
  // for us — except when the parent (e.g. the vault's XDG cache root
  // `~/.cache/napkin-distill/<hash>/`) only exists after first use.
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  const res = runGit(vaultPath, [
    "worktree",
    "add",
    "-b",
    branchName,
    worktreePath,
    "HEAD",
  ]);
  if (res.status !== 0) {
    throw new DistillError(
      `git worktree add failed (exit ${res.status}): ${res.stderr.trim() || res.stdout.trim()}`,
    );
  }

  return worktreePath;
}

/**
 * Remove a distill worktree and delete its branch. Idempotent \u2014 logs and
 * swallows errors because cleanup runs in shutdown / trap contexts where
 * throwing would mask more interesting failures upstream.
 *
 * Order matters: remove the worktree first (which releases the branch), then
 * delete the branch. Calling `git branch -D` while a worktree still holds
 * the branch fails.
 */
export function removeDistillWorktree(
  vaultPath: string,
  worktreePath: string,
  branchName: string,
): void {
  // Guard: vault may have been deleted between spawn and cleanup. Don't
  // throw \u2014 treat as "nothing to clean up".
  if (!fs.existsSync(path.join(vaultPath, ".git"))) return;

  const rmRes = runGit(vaultPath, [
    "worktree",
    "remove",
    "--force",
    worktreePath,
  ]);
  // If worktree removal fails, try to prune stale entries and continue on to
  // branch deletion; leaving a dangling branch is worse than a stale worktree.
  if (rmRes.status !== 0) {
    runGit(vaultPath, ["worktree", "prune"]);
  }

  // -D (force) in case the branch has unmerged content (expected: the squash
  // merge to main doesn't mark it as merged).
  runGit(vaultPath, ["branch", "-D", branchName]);

  // Best-effort rmdir of the parent vault-hash dir. rmdir is non-recursive
  // and only succeeds when the parent is empty (i.e. this was the last
  // distill for this vault).
  try {
    fs.rmdirSync(path.dirname(worktreePath));
  } catch {
    // ENOTEMPTY (other concurrent distills exist for this vault) and
    // ENOENT (race) are expected and benign. Other I/O errors swallowed
    // per this function's idempotent shutdown-context contract.
  }
}

/**
 * Create a distill workspace = a fresh git worktree + session fork + meta.
 *
 * Workflow:
 *   1. Pick a unique branch name (`distill/<hex>-<epoch>`).
 *   2. Compute worktree path: `<cacheRoot>/<branch-suffix>/` where
 *      `cacheRoot = resolveCacheRoot(vault)` (XDG cache; outside vault).
 *   3. `git worktree add -b <branch> <path> HEAD`.
 *   4. Make `<wt>/.napkin/distill/`, fork the source session into it, write
 *      meta.json.
 *   5. Return handle.
 *
 * On failure at any step after the worktree exists, the worktree + branch are
 * torn down via `removeDistillWorktree` so we never leak on throw.
 *
 * @param vault              Absolute path to the vault's content root (NOT a
 *                           worktree, NOT configPath). Used as the input to
 *                           the vault-hash so multi-vault setups isolate
 *                           cleanly.
 * @param sourceSessionFile  Absolute path to the parent session .jsonl.
 * @param parentCwd          Absolute path of the parent pi session's cwd.
 *                           Pinned into the fork header so the distill
 *                           subprocess's system prompt `Current working
 *                           directory:` line matches the parent's,
 *                           preserving prompt-cache hits across the spawn.
 *                           Routing of vault writes to the worktree happens
 *                           via the wrapper's per-distill `napkin` shim,
 *                           NOT cwd-based vault resolution. See
 *                           POST-R6-CACHE in features/pi-napkin-distill/deferred.md.
 *
 * @throws DistillError if vault isn't a git repo, worktree creation fails,
 *         or session fork fails.
 */
/**
 * Optional overrides for {@link createDistillWorkspace}. Production's
 * in-process callers use none of them; the detached build helper
 * (`create-workspace.mjs`, issue #173) uses all three so the workspace it
 * builds matches the run-state file pi wrote at spawn time byte-for-byte.
 */
export interface CreateDistillWorkspaceOptions {
  /**
   * Session file to fork from instead of `sourceSessionFile`. The helper
   * passes its snapshotted prefix copy here so the fork captures exactly
   * the bytes pi decided on, while `sourceSessionFile` remains the real
   * session path recorded in meta.json's `parentSession` field.
   */
  forkSourceFile?: string;
  /**
   * Branch name to use instead of generating a fresh one. The helper must
   * reuse the branch pi recorded in the run-state file, because the
   * worktree path (and the wrapper's positional args) are derived from it.
   */
  branchName?: string;
  /**
   * Value written to meta.json's `pid` field instead of `process.pid`.
   * In-process spawns use the parent-pi placeholder rewritten post-spawn;
   * the helper writes the wrapper shell's pid directly, closing the
   * placeholder window entirely.
   */
  pid?: number;
  /**
   * Worktree-creation seam (design revision r2): the build helper passes
   * its own single function here so a future swap to btrfs reflink copies
   * or a sparse/no-checkout shape is confined to one helper-side
   * definition. Defaults to {@link createDistillWorktree} (full checkout).
   */
  worktreeFactory?: (
    vault: string,
    branchName: string,
    worktreePath: string,
  ) => string;
}

export function createDistillWorkspace(
  vault: string,
  sourceSessionFile: string,
  parentCwd: string,
  options: CreateDistillWorkspaceOptions = {},
): DistillWorkspace {
  assertVaultIsGitRepo(vault);

  // parentCwd is load-bearing for prompt-cache parity (POST-R6-CACHE):
  // pi is spawned at parentCwd so the session-fork header and the
  // resulting system prompt's `<cwd>` section stay
  // byte-identical to the parent's. A relative path or a stale path
  // that doesn't exist would silently degrade to the wrapper's
  // `cd $PARENT_CWD || exit 1` graceful failure (UI-silent, error log
  // only). Validate up-front so the caller gets a clear DistillError
  // instead. (R7-SC-12, R7-CC-7.)
  if (!path.isAbsolute(parentCwd)) {
    throw new DistillError(
      `parentCwd must be an absolute path, got: ${parentCwd}`,
    );
  }
  if (!fs.existsSync(parentCwd)) {
    throw new DistillError(`parentCwd does not exist: ${parentCwd}`);
  }

  const branchName = options.branchName ?? generateDistillBranchName();
  const branchSuffix = branchName.slice("distill/".length);
  // Worktree lives OUTSIDE the vault, under the user's XDG cache dir. See
  // `resolveCacheRoot` for the full rationale (cloud-sync pollution,
  // autocommit-cron noise, plugin re-indexing). `git worktree list`
  // still enumerates these correctly regardless of placement.
  const worktreePath = path.join(resolveCacheRoot(vault), branchSuffix);

  // Capture HEAD SHA BEFORE the worktree is created so meta.json records
  // the exact commit the distill started from. Used by per-completion
  // overlap detection (R7-PERF-2): after the wrapper squash-merges onto
  // main, `git log --name-only <startSha>..HEAD` from the main vault
  // enumerates exactly the files the distill affected.
  // Failure to resolve HEAD is not fatal — leave `startSha` undefined.
  let startSha: string | undefined;
  {
    const headRes = runGit(vault, ["rev-parse", "HEAD"]);
    if (headRes.status === 0) {
      const sha = headRes.stdout.trim();
      if (/^[0-9a-f]{7,64}$/.test(sha)) startSha = sha;
    }
  }

  (options.worktreeFactory ?? createDistillWorktree)(
    vault,
    branchName,
    worktreePath,
  );

  try {
    const distillDir = path.join(worktreePath, DISTILL_SUBDIR);
    fs.mkdirSync(distillDir, { recursive: true });

    // The fork is vendored (./session-fork) rather than pi's
    // SessionManager.forkFrom: the detached build helper runs as a plain
    // node process where the pi-coding-agent peer is unresolvable in
    // production installs (pi installs extensions with peer resolution
    // disabled — review round-1 finding 1). The vendored fork writes the
    // same artifact — fresh header, verbatim entries — directly at the
    // deterministic `session.jsonl` name the wrapper references, and
    // points parentSession at the REAL source session, never at the
    // transient snapshot prefix copy.
    //
    // Target cwd is the PARENT's cwd, not the worktree path — see the
    // `parentCwd` parameter docstring above for the full rationale.
    const sessionForkPath = path.join(distillDir, "session.jsonl");
    forkSessionPrefix({
      prefixFile: options.forkSourceFile ?? sourceSessionFile,
      targetFile: sessionForkPath,
      cwd: parentCwd,
      parentSessionPath: sourceSessionFile,
    });

    const metaPath = path.join(distillDir, "meta.json");
    const meta: DistillMeta = {
      pid: options.pid ?? process.pid,
      vault,
      branch: branchName,
      startedAt: new Date().toISOString(),
      parentSession: sourceSessionFile,
      startSha,
    };
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    return { worktreePath, branchName, sessionForkPath, metaPath, startSha };
  } catch (err) {
    // Roll back worktree + branch so we never leak on failure. The cleanup is
    // itself best-effort; if it fails, the original error is what the caller
    // cares about.
    try {
      removeDistillWorktree(vault, worktreePath, branchName);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Remove a distill workspace. Idempotent: safe to call on partial state and
 * on a path that doesn't exist. Used by the `sh -c` wrapper's trap.
 *
 * Handles both the worktree + branch AND any leftover files inside the
 * worktree path (e.g., if the worktree was partially torn down by git but the
 * directory lingers).
 */
export function cleanupDistillWorkspace(
  vault: string,
  workspace: Pick<DistillWorkspace, "worktreePath" | "branchName">,
): void {
  removeDistillWorktree(vault, workspace.worktreePath, workspace.branchName);
  // Best-effort remove any leftover directory (git worktree remove normally
  // deletes it, but if the worktree was corrupted it may still exist).
  if (fs.existsSync(workspace.worktreePath)) {
    fs.rmSync(workspace.worktreePath, { recursive: true, force: true });
  }
}

/**
 * Parse `git worktree list --porcelain` output into a list of
 * `{ path, branch }` pairs. Only returns entries that have a branch (skips
 * detached-HEAD worktrees — we never create those for distills).
 *
 * Porcelain format is newline-separated records, each record is a block of
 * `key value` lines terminated by a blank line. We care about `worktree`
 * (absolute path) and `branch` (full ref, e.g. `refs/heads/distill/abc-1`).
 */
export function parseWorktreeList(
  porcelain: string,
): Array<{ path: string; branch: string }> {
  const out: Array<{ path: string; branch: string }> = [];
  let wt: string | null = null;
  let branch: string | null = null;
  const flush = () => {
    if (wt && branch) out.push({ path: wt, branch });
    wt = null;
    branch = null;
  };
  for (const line of porcelain.split("\n")) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) wt = line.slice("worktree ".length);
    else if (line.startsWith("branch "))
      branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
  }
  flush();
  return out;
}

/**
 * Liveness check: returns true if `pid` refers to a running process this
 * user can see. Uses signal 0 (no-op) — throws ESRCH when the pid is dead,
 * EPERM when it exists but is owned by another user (still "alive" from our
 * perspective — don't clean up someone else's worktree).
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    // EPERM = exists but not signalable. Treat as alive (don't clobber).
    return e.code === "EPERM";
  }
}

/**
 * Number of minutes past which a worktree with missing or unreadable
 * metadata is considered abandoned. The hour-long window exists only to
 * protect the brief creation/rewrite race: git registers the worktree
 * before meta.json is written, and a concurrent spawn-time sweep must not
 * mistake that fresh partial state for a crashed run. Live distills are
 * never removed on this timestamp alone; the pid/finishedAt/shim evidence
 * below decides those.
 */
export const STALE_WORKTREE_MINUTES = 60;

/**
 * Same threshold expressed in milliseconds for the mtime comparison site.
 * Kept as a separate export because existing callers (and tests) already
 * import `STALE_META_AGE_MS` directly.
 */
export const STALE_META_AGE_MS = STALE_WORKTREE_MINUTES * 60 * 1000;

/**
 * Grace period for a workspace whose recorded pid is alive but which has no
 * evidence that its wrapper reached the distill phase. The wrapper installs
 * <worktree>/.napkin/distill/bin/napkin before spawning pi; absence of that
 * shim after five minutes means the wrapper either never started (the
 * parent-pid placeholder leak fixed here) or died in preflight. Keeping the
 * grace short lets the spawn-time sweep reclaim those never-started full
 * checkouts promptly, while the shim check below prevents the legacy age
 * fallback from deleting a slow-but-live distill merely because it has been
 * running for a long time.
 */
export const WRAPPER_START_GRACE_MS = 5 * 60 * 1000;

/**
 * Maximum age for which a run-state file's pid-liveness evidence is
 * honoured (review round-1 finding 10). Pids are recycled by the OS; a
 * dead run whose recorded pid got reused by an unrelated long-lived
 * process would otherwise be kept — and keep its multi-hundred-MB
 * worktree — forever. Past this age the sweep evaluates the ordinary
 * probes regardless of pid evidence. No legitimate build or run takes a
 * day: the agent budget is minutes.
 */
export const RUNSTATE_LIVE_PID_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function hasDistillWrapperStarted(worktreePath: string): boolean {
  return fs.existsSync(
    path.join(worktreePath, DISTILL_SUBDIR, "bin", "napkin"),
  );
}

function isOlderThanMs(
  pathToStat: string,
  ageMs: number,
  now: number = Date.now(),
): boolean {
  try {
    return now - fs.statSync(pathToStat).mtimeMs > ageMs;
  } catch {
    return false;
  }
}

/**
 * VaultInfo-shaped handle this module accepts. We rely only on `contentPath`
 * (the vault root = the git main worktree root) — kept minimal so tests and
 * callers don't have to construct a full Napkin instance.
 */
export interface StaleCleanupVault {
  contentPath: string;
}

/**
 * Conservative ancestry probe for the sweep's never-delete-unmerged-work
 * invariant. Any failed probe is treated as unmerged.
 */
function isBranchMergedIntoDefault(
  vaultPath: string,
  branchName: string,
  defaultBranch: string,
): boolean {
  const merged = runGit(vaultPath, [
    "merge-base",
    "--is-ancestor",
    branchName,
    defaultBranch,
  ]);
  // Any non-zero/failed probe is treated as unmerged. This deliberately
  // keeps worktrees with unique distill commits, missing refs, corrupt git
  // state, or an unresolvable default branch untouched.
  return merged.status === 0;
}

/**
 * Conservative dirty-worktree probe. Any tracked modification or untracked
 * file outside the internal .napkin/distill/ machinery means the worktree may
 * be the only copy of distill output and is therefore unmerged, regardless of
 * branch ancestry. Probe failure is treated as dirty.
 */
export function hasUnintegratedWorktreeChanges(worktreePath: string): boolean {
  const status = runGit(worktreePath, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (status.status !== 0) return true;
  const internalPrefix = `${NAPKIN_MARKER}/distill/`;
  return status.stdout.split("\0").some((record) => {
    if (record.length < 4) return false;
    const file = record.slice(3);
    return (
      file !== internalPrefix.slice(0, -1) && !file.startsWith(internalPrefix)
    );
  });
}

/**
 * Canonicalise a path through `fs.realpathSync`, walking up to the nearest
 * existing ancestor when the path (or part of it) is missing. `git worktree
 * list` always reports the physical path of a worktree, while the cache root
 * is built from whatever `$XDG_CACHE_HOME` says: on macOS `os.tmpdir()` is
 * `/var/folders/…` and git records `/private/var/folders/…`, so comparing the
 * two spellings lexically keeps every entry and the sweep never fires.
 */
function canonicalPath(p: string): string {
  const absolute = path.resolve(p);
  let current = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length === 0
        ? real
        : path.join(real, ...missing.slice().reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDistillCacheRoot(
  vaultPath: string,
  worktreePath: string,
): boolean {
  const cacheRoot = canonicalPath(resolveCacheRoot(vaultPath));
  const resolved = canonicalPath(worktreePath);
  const relative = path.relative(cacheRoot, resolved);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Outcome of a read-only sweep pass. `removed` is the number of worktrees
 * actually removed. `report` names every entry that was kept and why, so a
 * caller can surface what a dry run would free without deleting anything.
 */
export interface StaleCleanupResult extends DistillRetentionResult {
  removed: number;
  /** Absolute paths of the entries counted in `removed` (also filled by a dry run). */
  removedPaths: string[];
  kept: Array<{ path: string; branch: string; reason: string }>;
}

/**
 * Remove distill worktrees whose runs are finished and whose branches are
 * merged into the vault default branch. Intended to run at `session_start`
 * AND before every distill spawn so long-lived pi sessions don't accumulate
 * debris from crashed or never-spawned wrappers.
 *
 * Safety invariant (deliberately conservative): a worktree is removed only
 * when BOTH hold:
 *   1. its worktree is clean — no tracked modification and no untracked file
 *      outside the internal .napkin/distill/ machinery; and
 *   2. its distill branch tip is an ancestor of the vault default branch
 *      (`git merge-base --is-ancestor`).
 *
 * Squash-merged distill branches are deliberately NOT ancestors, so they are
 * KEPT (and reported) rather than swept; proving squash integration is a
 * separate follow-up (issue #167). Dirty, unknown, and failed-probe entries
 * are kept too, because the sweep can never be sure the worktree is not the
 * only copy of that work.
 *
 * A merged, clean worktree (branch matches `^distill/.*`) is removed if ANY of:
 *   1. `<wt>/.napkin/distill/meta.json` is missing or unreadable
 *   2. meta.json carries `finishedAt` (the wrapper entered its exit trap)
 *   3. meta.json's `pid` is not a running process
 *   4. meta.json is older than WRAPPER_START_GRACE_MS and the wrapper's
 *      pre-distill napkin shim was never installed (legacy fallback for
 *      pre-fix metas whose pid is the still-live parent pi pid)
 *
 * Missing or unreadable metadata is swept only after STALE_META_AGE_MS so
 * the scan cannot race a concurrent workspace creation or pid rewrite.
 *
 * Removal is best-effort: failures on one worktree don't abort the sweep.
 *
 * The sweep also runs the retention janitor ({@link sweepDistillRetention},
 * issue #196): old per-run error-dir sidecars are pruned, `child-refusals.log`
 * is rotated past one MiB, and empty per-vault cache dirs are rmdir'd. Those
 * run even when the vault has no git registry, and a dry run reports what
 * they would reclaim without deleting anything.
 *
 * @returns the worktree count and paths removed, what was kept and why, and
 *   what the retention janitor pruned.
 */
export function sweepStaleWorktrees(
  vault: StaleCleanupVault,
  options: { dryRun?: boolean; now?: number } = {},
): StaleCleanupResult {
  const dryRun = options.dryRun === true;
  const now = options.now ?? Date.now();
  // Retention janitor (issue #196) first, and before the git gate: the
  // errors dir and the per-vault cache dir are per-user state that must age
  // out even when the vault's git registry is unreadable (session_start can
  // call us before auto-init). Worktree removal below stays git-gated.
  const result: StaleCleanupResult = {
    removed: 0,
    removedPaths: [],
    kept: [],
    ...sweepDistillRetention(vault, { dryRun, now }),
  };
  const vaultPath = vault.contentPath;
  // No git in the vault → no worktrees to clean up. session_start may call us
  // before auto-init runs on first launch.
  if (!fs.existsSync(path.join(vaultPath, ".git"))) return result;

  const listRes = runGit(vaultPath, ["worktree", "list", "--porcelain"]);
  if (listRes.status !== 0) return result;

  const allWorktrees = parseWorktreeList(listRes.stdout);
  const registeredPaths = new Set(allWorktrees.map((e) => e.path));
  const entries = allWorktrees.filter((e) => e.branch.startsWith("distill/"));
  const defaultBranch = detectDefaultBranch(vaultPath);

  for (const entry of entries) {
    const keep = (reason: string) => {
      result.kept.push({ path: entry.path, branch: entry.branch, reason });
    };
    try {
      // A worktree whose directory is already gone holds no work at all:
      // nothing can be lost by unregistering it. Prune the registration (and
      // delete the now-unreferenced distill branch) instead of keeping a
      // registration that the dirty probe can never examine. Safe even on a
      // dry run because the directory does not exist.
      if (!fs.existsSync(entry.path)) {
        if (dryRun) {
          // A dry run must stay read-only: report the prune without running it.
          result.removed += 1;
          result.removedPaths.push(entry.path);
          continue;
        }
        runGit(vaultPath, ["worktree", "prune"]);
        const gone = runGit(vaultPath, [
          "show-ref",
          "--verify",
          `refs/heads/${entry.branch}`,
        ]);
        if (gone.status === 0) {
          runGit(vaultPath, ["branch", "-D", entry.branch]);
        }
        result.removed += 1;
        result.removedPaths.push(entry.path);
        continue;
      }

      const metaPath = path.join(entry.path, DISTILL_SUBDIR, "meta.json");
      let finished: { ok: true } | { ok: false; reason: string };

      if (!fs.existsSync(metaPath)) {
        // Since #173 the workspace build runs in the detached helper, so a
        // missing meta.json is the NORMAL state of a build in progress —
        // potentially for minutes under load, not the in-process
        // milliseconds of the pre-D1 create race. Consult the run-state
        // file first: a non-terminal state with a live recorded pid means
        // the build is owned and must never be reaped regardless of age;
        // the same state with every recorded pid dead is a crashed build
        // the sweep may reclaim immediately (stale-lock recovery) instead
        // of waiting out the 60-minute freshness fallback.
        const stateFilePath = runStatePath(
          resolveCacheRoot(vaultPath),
          entry.branch,
        );
        const state = readRunState(stateFilePath);
        // Review round-1 finding 10: pid evidence decays. A recycled pid
        // belonging to an unrelated long-lived process would otherwise pin
        // a dead run's debris forever — past 24 h the live-pid exemption
        // is ignored and the ordinary probes decide. No legitimate build
        // takes a day.
        let stateAgeMs = 0;
        try {
          stateAgeMs = now - fs.statSync(stateFilePath).mtimeMs;
        } catch {
          stateAgeMs = Number.POSITIVE_INFINITY;
        }
        const pidEvidenceValid = stateAgeMs < RUNSTATE_LIVE_PID_MAX_AGE_MS;
        if (state && state.state !== "finished" && state.state !== "failed") {
          finished =
            pidEvidenceValid && runStateHasLivePid(state)
              ? {
                  ok: false,
                  reason: `workspace build in progress (state ${state.state})`,
                }
              : { ok: true };
        } else if (state) {
          // Terminal state whose meta never landed: the build failed or
          // the wrapper died before writing meta.json — safe to evaluate
          // on the probes below without any freshness grace.
          finished = { ok: true };
        } else {
          // No state file at all: either a pre-#173 leftover or a build
          // whose request file was lost. Fall back to the pre-#173
          // freshness rule — never treat a fresh missing meta as proof of
          // death.
          finished = isOlderThanMs(entry.path, STALE_META_AGE_MS, now)
            ? { ok: true }
            : { ok: false, reason: "missing meta.json (fresh, create race)" };
        }
      } else {
        let mtime = 0;
        try {
          mtime = fs.statSync(metaPath).mtimeMs;
        } catch {
          mtime = 0;
        }
        const meta = mtime === 0 ? null : readDistillMeta(entry.path);
        if (!meta) {
          // Malformed/truncated metadata can also be a transient create- or
          // pid-rewrite race. Sweep it only once it is clearly old.
          finished = isOlderThanMs(metaPath, STALE_META_AGE_MS, now)
            ? { ok: true }
            : { ok: false, reason: "unreadable meta.json (fresh)" };
        } else if (
          (typeof meta.finishedAt === "string" && meta.finishedAt.length > 0) ||
          fs.existsSync(`${metaPath}.finished`)
        ) {
          finished = { ok: true };
        } else if (!isPidAlive(meta.pid)) {
          // Review round-1 finding 17: a dead wrapper pid can mean an
          // orphaned agent still working — the wrapper shell died while
          // its child pi survived. The dirty/ancestry probes below catch
          // most of those, but an agent in a momentarily-clean state is
          // reapable while still in-budget. Consult the run-state: a
          // non-terminal run whose agent budget (plus kill grace) has not
          // yet elapsed is kept as possibly-orphaned rather than finished.
          const stateForOrphan = readRunState(
            runStatePath(resolveCacheRoot(vaultPath), entry.branch),
          );
          const orphanBasis =
            stateForOrphan?.runningAt ??
            stateForOrphan?.buildingAt ??
            stateForOrphan?.queuedAt;
          const orphanBudgetMs = runBudgetMs(stateForOrphan?.maxDurationSecs);
          const orphanInBudget =
            stateForOrphan &&
            stateForOrphan.state !== "finished" &&
            stateForOrphan.state !== "failed" &&
            typeof orphanBasis === "string" &&
            elapsedSince(Date.parse(orphanBasis), now) < orphanBudgetMs;
          finished = orphanInBudget
            ? {
                ok: false,
                reason:
                  "wrapper pid dead but run-state non-terminal and within budget (possibly orphaned agent)",
              }
            : { ok: true };
        } else if (
          now - mtime > WRAPPER_START_GRACE_MS &&
          !hasDistillWrapperStarted(entry.path)
        ) {
          // Legacy never-started workspaces contain only the fork + meta:
          // their pid is the still-live parent pi process. A real wrapper
          // installs its napkin shim before the potentially long pi phase,
          // so the shim's presence exempts slow-but-live distills from this
          // age-based recovery path.
          finished = { ok: true };
        } else {
          finished = {
            ok: false,
            reason: `run still live (pid ${meta.pid})`,
          };
        }
      }

      if (!finished.ok) {
        keep(finished.reason);
        continue;
      }

      // Cheap, purely local gates first; the git probes run only for entries
      // whose run is already known to be finished.
      if (!isInsideDistillCacheRoot(vaultPath, entry.path)) {
        keep("outside this vault's distill cache root");
        continue;
      }
      if (hasUnintegratedWorktreeChanges(entry.path)) {
        keep("worktree has uncommitted or untracked output");
        continue;
      }
      if (!isBranchMergedIntoDefault(vaultPath, entry.branch, defaultBranch)) {
        keep(
          "branch head is not an ancestor of the default branch (unmerged or squash-merged)",
        );
        continue;
      }

      if (dryRun) {
        result.removed += 1;
        result.removedPaths.push(entry.path);
        continue;
      }

      cleanupDistillWorkspace(vaultPath, {
        worktreePath: entry.path,
        branchName: entry.branch,
      });
      // cleanupDistillWorkspace is intentionally best-effort. Count only a
      // directory that actually disappeared; a failed removal remains visible
      // to the caller as unremoved rather than being misreported.
      if (!fs.existsSync(entry.path)) {
        result.removed += 1;
        result.removedPaths.push(entry.path);
      } else {
        keep("removal failed");
      }
    } catch (err) {
      keep(`sweep error: ${(err as Error).message}`);
    }
  }

  // Ops-run scratch directories (#176): plain directories at the path a
  // worktree would take, never registered with git. A wrapper that is
  // SIGKILLed skips its trap and leaves one behind. They hold a session copy
  // and an ops file, never user work (napkin land reads the main checkout).
  // Counted like worktrees, and reported on a dry run too (#179 review F6).
  try {
    const cacheRoot = resolveCacheRoot(vaultPath);
    for (const name of fs.readdirSync(cacheRoot)) {
      if (!SCRATCH_DIR_NAME.test(name)) continue;
      const dirPath = path.join(cacheRoot, name);
      if (registeredPaths.has(dirPath)) continue;
      if (!isReclaimableScratchDir(dirPath, cacheRoot, name, now)) continue;
      if (!dryRun) {
        try {
          fs.rmSync(dirPath, { recursive: true, force: true });
        } catch {
          continue; // best-effort — retried next sweep
        }
        if (fs.existsSync(dirPath)) continue;
      }
      result.removed += 1;
      result.removedPaths.push(dirPath);
    }
  } catch {
    // Missing/unreadable cache root — nothing to sweep.
  }

  // Garbage-collect run-state files (#173). These are small JSON records in
  // the cache root, never user work, so the safety bar is lower than for
  // worktrees — but a file naming a LIVE pid is still never touched, and
  // non-terminal files get the same 60-minute grace as missing metas so a
  // slow-to-start wrapper is never desynchronised. Terminal files are kept
  // for the same window because the completion poller reads `startSha`
  // back from them seconds after the run ends; an hour is far beyond that
  // need. GC is silent and best-effort: counts stay worktree-only.
  if (!dryRun) {
    try {
      const cacheRoot = resolveCacheRoot(vaultPath);
      for (const name of fs.readdirSync(cacheRoot)) {
        // Run-state files plus their transient siblings (review round-1
        // finding 12): crashed atomic-write temps and leftover session
        // prefix copies. Same age guard; the prefix copy carries no lock
        // semantics and tmp files are by definition unfinished writes.
        const isState = name.endsWith(".request.json");
        const isTemp = name.includes(".request.json.") && name.endsWith(".tmp");
        const isPrefix = name.endsWith(".session-prefix.jsonl");
        // Build locks are directories, not files, and a crashed builder
        // leaves one behind. `create-workspace` reclaims a stale lock on
        // its next attempt, but a run that is never retried would keep it
        // forever, so the sweep ages them out too (review round-2 minor).
        if (name.endsWith(".request.json.lock")) {
          if (
            isOlderThanMs(path.join(cacheRoot, name), STALE_META_AGE_MS, now)
          ) {
            try {
              fs.rmSync(path.join(cacheRoot, name), {
                recursive: true,
                force: true,
              });
            } catch {
              // best-effort
            }
          }
          continue;
        }
        if (!isState && !isTemp && !isPrefix) continue;
        const filePath = path.join(cacheRoot, name);
        let ageMs = 0;
        try {
          ageMs = now - fs.statSync(filePath).mtimeMs;
        } catch {
          continue;
        }
        if (ageMs < STALE_META_AGE_MS) continue;
        if (isState) {
          const state = readRunState(filePath);
          // Review round-1 finding 10: the live-pid exemption decays after
          // 24 h — a recycled pid must not pin debris forever.
          if (
            state &&
            ageMs < RUNSTATE_LIVE_PID_MAX_AGE_MS &&
            runStateHasLivePid(state)
          )
            continue;
        }
        try {
          fs.rmSync(filePath, { force: true });
        } catch {
          // best-effort — a locked or racing file is retried next sweep
        }
      }
    } catch {
      // Missing/unreadable cache root — nothing to GC.
    }
  }

  return result;
}

/**
 * True when a directory in the cache root is an ops run's scratch that no
 * live run owns (#176): no `.git` entry (a worktree whose registration
 * vanished may still hold commits, and is left to the operator), no live
 * pid in its run-state or meta.json, and older than the 60-minute grace.
 */
function isReclaimableScratchDir(
  dirPath: string,
  cacheRoot: string,
  name: string,
  now: number,
): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (fs.existsSync(path.join(dirPath, ".git"))) return false;
    if (now - st.mtimeMs < STALE_META_AGE_MS) return false;
  } catch {
    return false;
  }
  // A run blocked on a conflict keeps its scratch for `napkin land
  // --continue` (#179 review A2), for the kept window from the marker.
  // lstat: a symlinked marker is not a marker (#179 round-2 R3), and an
  // expired one falls through to the liveness checks instead of reclaiming
  // outright.
  try {
    const kept = fs.lstatSync(
      path.join(dirPath, DISTILL_SUBDIR, KEPT_FOR_CONFLICT_MARKER),
    );
    if (
      kept.isFile() &&
      elapsedSince(kept.mtimeMs, now) < KEPT_CONFLICT_SCRATCH_MS
    ) {
      return false;
    }
  } catch {
    // no marker: an ordinary run
  }
  const state = readRunState(path.join(cacheRoot, `${name}.request.json`));
  if (state && runStateHasLivePid(state)) return false;
  // #179 review F5: a SIGKILLed wrapper can leave its child running for up
  // to the run's budget. A non-terminal record still inside that budget
  // (plus the kill grace) may have a live agent writing here.
  if (
    state &&
    state.state !== "finished" &&
    state.state !== "failed" &&
    typeof (state.runningAt ?? state.queuedAt) === "string"
  ) {
    const basis = Date.parse(state.runningAt ?? state.queuedAt);
    if (
      !Number.isNaN(basis) &&
      elapsedSince(basis, now) < runBudgetMs(state.maxDurationSecs)
    ) {
      return false;
    }
  }
  const meta = readDistillMeta(dirPath);
  if (meta && !meta.finishedAt && meta.pid > 0 && isPidAlive(meta.pid)) {
    return false;
  }
  return true;
}

/** The SIGKILL grace a run's agent may outlive its budget by. */
const RUN_KILL_GRACE_MS = 90 * 1000;

/**
 * A run's agent budget plus the kill grace, from an unvalidated run-state
 * (#179 round-2 R2): clamped to the one-day bound validateRunState
 * enforces, so a corrupt `maxDurationSecs` cannot pin a directory forever.
 */
function runBudgetMs(maxDurationSecs: number | undefined): number {
  const secs =
    typeof maxDurationSecs === "number" &&
    Number.isFinite(maxDurationSecs) &&
    maxDurationSecs > 0
      ? Math.min(maxDurationSecs, 24 * 3600)
      : 600;
  return secs * 1000 + RUN_KILL_GRACE_MS;
}

/** Clock skew tolerated before a timestamp counts as from the future. */
const FUTURE_SKEW_MS = 60 * 1000;

/**
 * Milliseconds since `ms` (#179 round-2 R2). A timestamp from the future (a
 * clock rollback, a corrupt record) would keep a run "in budget" until the
 * clock caught up with it, so it is not evidence of anything: it reads as
 * infinitely old and pins nothing, leaving the pid checks to decide.
 */
function elapsedSince(ms: number, now: number): number {
  if (ms > now + FUTURE_SKEW_MS) return Number.POSITIVE_INFINITY;
  return Math.max(0, now - ms);
}

/** The cache-root name of a run directory: the branch suffix. */
const SCRATCH_DIR_NAME = /^[0-9a-f]{6,32}-\d{6,}$/;

/** Written by the wrapper into `.napkin/distill/` of a scratch it keeps. */
export const KEPT_FOR_CONFLICT_MARKER = "kept-for-conflict";

/** How long a scratch kept for a conflict survives the sweep. */
export const KEPT_CONFLICT_SCRATCH_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a terminal run-state record is kept for forensics and status. */
export const RUN_STATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Garbage-collect run-state records (PR #185 review, F8). A vault that runs
 * distills for months accumulates one `*.request.json` per run, and every
 * waiter re-lists the cache root every 500 ms. Deletes:
 *
 *   - terminal records older than {@link RUN_STATE_RETENTION_MS};
 *   - non-terminal records past the pid-evidence decay
 *     ({@link RUNSTATE_LIVE_PID_MAX_AGE_MS}, 24 h) whose owner pid is gone —
 *     no legitimate run holds a record that long, and the queue already
 *     refuses their pids.
 *
 * An unreadable record is reclaimed only after the full retention window.
 * Best-effort: never throws, never touches a live record.
 */
export function gcRunStateFiles(cacheRoot: string, now = Date.now()): number {
  let names: string[];
  try {
    names = fs.readdirSync(cacheRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".request.json")) continue;
    const statePath = path.join(cacheRoot, name);
    try {
      const age = now - fs.statSync(statePath).mtimeMs;
      const state = readRunState(statePath);
      if (!state) {
        if (age < RUN_STATE_RETENTION_MS) continue;
      } else if (state.state !== "finished" && state.state !== "failed") {
        if (age < RUNSTATE_LIVE_PID_MAX_AGE_MS) continue;
        if (runStateHasLivePid(state)) continue;
      } else if (age < RUN_STATE_RETENTION_MS) {
        continue;
      }
      fs.rmSync(statePath, { force: true });
      removed += 1;
    } catch {
      // best-effort: a concurrent write or a vanished file is not an error
    }
  }
  return removed;
}

// ============================================================================
// Retention for the distill state that used to grow without bound (issue #196)
// ============================================================================
//
// Three per-user artifacts accumulated forever on the trial-week machine:
//
//   1. `<vault>/.napkin/distill/errors/` held 35,434 sidecars (139 MB) back
//      to 2026-10-02. Every run writes an `.outcome` sidecar (the parent's
//      completion poller reads it within seconds of the run ending) and
//      usually a `.log` / `.warning.log`; nothing ever removed them. The
//      durable failure record lives in `failures.log`, which the next
//      session surfaces — the sidecars are forensics with a short shelf life.
//   2. `child-refusals.log` grows by exactly one line per refused child
//      tool call and has no ceiling at all.
//   3. `<cacheHome>/napkin-distill/` accumulated one per-vault directory per
//      temporary vault the test suite (and abandoned manual runs) ever
//      touched; 205 of the 208 directories on the trial machine were empty.
//
// Retention is deliberately conservative, because it deletes files in the
// user's vault:
//
//   - sidecars must match the wrapper's own name pattern exactly
//     (`<ISO>-<pid>-<branch-suffix>.<ext>`), so `failures.log`,
//     `failures.log.seen` and `child-refusals.log` can never match;
//   - only regular files are removed (lstat, so a symlink named like a
//     sidecar is neither followed nor unlinked);
//   - the 14-day window is far beyond the 24 h run-budget ceiling, so no
//     live run's outcome or log can be inside it;
//   - cache dirs are removed with `rmdir` (never recursively) and only when
//     empty, only for the 16-hex vault-hash shape, and never the current
//     vault's own directory.

/** How long per-run error-dir sidecars are kept (issue #196). */
export const DISTILL_ERROR_SIDECAR_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The wrapper's per-run forensic file names (issue #196):
 *
 *   `<ISO timestamp>-<pid>-<branch suffix>.<ext>`
 *
 * `<branch suffix>` is the part after `distill/`, i.e. `<nonce>-<epoch>`
 * (`generateDistillBranchName`). The wrapper stamps the ISO second
 * (`date -u +%Y-%m-%dT%H:%M:%SZ`); the build helper's pre-helper failure
 * path uses `toISOString()`, so a fractional part is accepted too. The
 * extension is `.outcome`, `.log`, or the wrapper's soft-warning sibling
 * `.warning.log` — all three are per-run forensics with no reader after the
 * parent's poller has seen the outcome.
 *
 * Everything else in the errors dir is a ledger by name (and must never be
 * pruned): `failures.log`, `failures.log.seen`, `child-refusals.log`, and
 * the rotated `child-refusals.log.1`.
 */
export const DISTILL_ERROR_SIDECAR_NAME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z-\d+-[0-9a-f]{6,32}-\d{6,}\.(?:outcome|log|warning\.log)$/;

/**
 * Prune per-run sidecars from a vault's distill errors dir (issue #196).
 *
 * Deletes `.outcome` / `.log` / `.warning.log` files older than
 * {@link DISTILL_ERROR_SIDECAR_RETENTION_MS} whose name matches
 * {@link DISTILL_ERROR_SIDECAR_NAME}. Regular files only; the three ledger
 * files never match the pattern, so they are untouchable by construction.
 *
 * Best-effort and never recursive: a file that vanishes or is locked mid-scan
 * is simply retried on the next sweep.
 *
 * @returns absolute paths of the files pruned — or, on a dry run, of the
 *   files a real run would prune. A dry run deletes nothing.
 */
export function pruneDistillErrorSidecars(
  errorDir: string,
  options: { dryRun?: boolean; now?: number; retentionMs?: number } = {},
): string[] {
  const dryRun = options.dryRun === true;
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? DISTILL_ERROR_SIDECAR_RETENTION_MS;
  let names: string[];
  try {
    names = fs.readdirSync(errorDir);
  } catch {
    // No errors dir yet (a vault that never distilled) is the common case.
    return [];
  }
  const pruned: string[] = [];
  for (const name of names) {
    if (!DISTILL_ERROR_SIDECAR_NAME.test(name)) continue;
    const filePath = path.join(errorDir, name);
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(filePath);
    } catch {
      continue;
    }
    // Regular files only: a symlink is not a sidecar, and unlinking one would
    // let an attacker (or a stray tool) put the pattern on something else.
    if (!entry.isFile()) continue;
    if (now - entry.mtimeMs <= retentionMs) continue;
    if (!dryRun) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        continue; // best-effort — retried on the next sweep
      }
    }
    pruned.push(filePath);
  }
  return pruned;
}

/** The child-refusal ledger's file name (mirrors `DISTILL_CHILD_REFUSALS_FILE` in `child-guard.ts`). */
export const CHILD_REFUSALS_LOG_FILE = "child-refusals.log";

/**
 * Size past which {@link rotateChildRefusalsLog} archives the ledger.
 * One MiB is ~7k refusal lines — far more than anyone reads, and small
 * enough that the file never becomes a load-bearing disk consumer.
 */
export const CHILD_REFUSALS_ROTATE_BYTES = 1024 * 1024;

/**
 * Rotate `child-refusals.log` once it passes
 * {@link CHILD_REFUSALS_ROTATE_BYTES} (issue #196). Keeps exactly one
 * archive (`child-refusals.log.1`), replacing the previous one — the point
 * is a bounded ledger, not a history. The live ledger keeps growing in a
 * fresh file because the child guard appends with `O_APPEND`.
 *
 * @returns true when the ledger was rotated on a real run, or would be
 *   rotated on a dry run. A dry run touches nothing.
 */
export function rotateChildRefusalsLog(
  errorDir: string,
  options: { dryRun?: boolean; maxBytes?: number } = {},
): boolean {
  const dryRun = options.dryRun === true;
  const maxBytes = options.maxBytes ?? CHILD_REFUSALS_ROTATE_BYTES;
  const logPath = path.join(errorDir, CHILD_REFUSALS_LOG_FILE);
  let size: number;
  try {
    const entry = fs.lstatSync(logPath);
    if (!entry.isFile()) return false;
    size = entry.size;
  } catch {
    return false;
  }
  if (size <= maxBytes) return false;
  if (dryRun) return true;
  try {
    fs.rmSync(`${logPath}.1`, { force: true });
    fs.renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false; // best-effort — retried on the next sweep
  }
}

/** The per-vault cache directory name shape: `resolveCacheRoot`'s 16-hex sha256 prefix. */
const VAULT_CACHE_DIR_NAME = /^[0-9a-f]{16}$/;

/**
 * Remove empty per-vault cache dirs from the shared
 * `<cacheHome>/napkin-distill/` parent (issue #196). The test suite and
 * abandoned manual runs left 205 empty directories next to the real ones on
 * the trial machine; `removeDistillWorktree` already rmdirs a per-vault dir
 * when it empties, but a sweep/cleanup split leaves the last one behind.
 *
 * Containment: only direct children of the cache-root parent whose name is
 * the 16-hex vault-hash shape, only real directories (lstat — a symlink is
 * never followed), only when `readdirSync` says empty, removed with
 * `rmdir` (never recursive), and never the current vault's own directory
 * (a concurrent run for this vault mkdir-p's its way back in, but the
 * current session's dir is not the sweep's to reclaim).
 *
 * @returns absolute paths of the dirs removed — or, on a dry run, of the
 *   dirs a real run would remove. A dry run deletes nothing.
 */
export function pruneEmptyVaultCacheDirs(
  cacheRoot: string,
  options: { dryRun?: boolean } = {},
): string[] {
  const dryRun = options.dryRun === true;
  const parent = path.dirname(cacheRoot);
  const ownName = path.basename(cacheRoot);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (name === ownName) continue;
    if (!VAULT_CACHE_DIR_NAME.test(name)) continue;
    const dirPath = path.join(parent, name);
    try {
      const entry = fs.lstatSync(dirPath);
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (fs.readdirSync(dirPath).length > 0) continue;
      if (!dryRun) fs.rmdirSync(dirPath);
    } catch {
      // ENOTEMPTY (a concurrent run won the race), ENOENT, EACCES — all
      // benign for a janitor; retried on the next sweep.
      continue;
    }
    removed.push(dirPath);
  }
  return removed;
}

/**
 * Locate the errors dir to retain, or null when it is not inside the vault
 * being swept.
 *
 * Containment is load-bearing, not defensive tidiness:
 * `resolveDistillErrorDir` goes through napkin's `findVault`, which falls
 * back to the user's GLOBAL vault (`$XDG_CONFIG_HOME/napkin/config.json`)
 * when the given path holds no vault anchor. A sweep for a throwaway or
 * temporary vault would then resolve the user's real vault — and prune the
 * real errors dir. The sweep only ever deletes inside the vault it was
 * handed.
 */
function retentionErrorDir(vaultContentPath: string): string | null {
  let resolved: string;
  try {
    resolved = resolveDistillErrorDir(vaultContentPath);
  } catch {
    return null;
  }
  const base = canonicalPath(vaultContentPath);
  const target = canonicalPath(resolved);
  const relative = path.relative(base, target);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return resolved;
}

/** What {@link sweepDistillRetention} reclaimed. */
export interface DistillRetentionResult {
  /** Error-dir sidecars pruned, absolute paths (also filled by a dry run). */
  prunedErrorFiles: string[];
  /** Empty per-vault cache dirs removed, absolute paths (also filled by a dry run). */
  removedCacheDirs: string[];
  /** True when `child-refusals.log` was rotated (also set by a dry run). */
  childRefusalsRotated: boolean;
}

/**
 * The retention janitor (issue #196): prune old error-dir sidecars, rotate
 * the child-refusal ledger past 1 MiB, and drop empty per-vault cache dirs.
 * Called by {@link sweepStaleWorktrees} (session start and before every
 * spawn) and usable on its own — none of the three steps needs git.
 *
 * Best-effort throughout: an unreadable errors dir or cache parent is a
 * no-op, never a throw. Dry runs report without deleting. The errors dir is
 * only touched when it resolves inside `vault.contentPath`
 * ({@link retentionErrorDir}).
 */
export function sweepDistillRetention(
  vault: StaleCleanupVault,
  options: { dryRun?: boolean; now?: number } = {},
): DistillRetentionResult {
  const dryRun = options.dryRun === true;
  const now = options.now ?? Date.now();
  const result: DistillRetentionResult = {
    prunedErrorFiles: [],
    removedCacheDirs: [],
    childRefusalsRotated: false,
  };
  const errorDir = retentionErrorDir(vault.contentPath);
  if (errorDir !== null) {
    result.prunedErrorFiles = pruneDistillErrorSidecars(errorDir, {
      dryRun,
      now,
    });
    result.childRefusalsRotated = rotateChildRefusalsLog(errorDir, { dryRun });
  }
  try {
    result.removedCacheDirs = pruneEmptyVaultCacheDirs(
      resolveCacheRoot(vault.contentPath),
      { dryRun },
    );
  } catch {
    // Missing/unreadable cache root — nothing to sweep.
  }
  return result;
}

/**
 * Sweep stale distill worktrees and return how many were removed. Thin
 * wrapper over {@link sweepStaleWorktrees} for callers that only need the
 * count. Also garbage-collects old run-state records, so the queue's scan
 * does not grow without bound.
 */
export function cleanupStaleWorktrees(vault: StaleCleanupVault): number {
  const removed = sweepStaleWorktrees(vault).removed;
  try {
    gcRunStateFiles(resolveCacheRoot(vault.contentPath));
  } catch {
    // best-effort: never block a distill on the janitor
  }
  return removed;
}

/**
 * Read a workspace's meta.json. Returns null if the file doesn't exist or
 * can't be parsed \u2014 callers treat this as "workspace is gone or stale".
 *
 * Never throws on missing files; throws only on unexpected I/O errors
 * (permissions, disk failure) that indicate a deeper problem.
 */
export function readDistillMeta(worktreePath: string): DistillMeta | null {
  const metaPath = path.join(worktreePath, DISTILL_SUBDIR, "meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = fs.readFileSync(metaPath, "utf-8");
    const parsed = JSON.parse(raw) as DistillMeta;
    // Light schema check: these fields are required by all consumers.
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.vault !== "string" ||
      typeof parsed.branch !== "string" ||
      typeof parsed.startedAt !== "string" ||
      typeof parsed.parentSession !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Result of `spawnDistillInWorktree` — returned for bookkeeping and tests.
 * The caller typically stores nothing beyond `workspace.branchName` so
 * `/distill-status` can later discover active workspaces by enumerating
 * `git worktree list` and reading their `meta.json`.
 */
export interface SpawnDistillResult {
  workspace: DistillWorkspace;
  /** PID of the detached wrapper. The parent process MUST NOT wait on it. */
  pid: number;
}

/**
 * Resolve the absolute path to the distill error log directory for a
 * given vault. Mirrors the logic the wrapper uses internally so the
 * JS-side completion check can find error logs the wrapper produced.
 *
 * Falls back to `<vault>/.napkin/distill/errors/` if napkin's vault
 * resolution throws (defensive — the upstream caller has typically
 * already resolved the vault successfully). The returned path may not
 * exist on disk; callers should check before reading.
 */
export function resolveDistillErrorDir(vault: string): string {
  try {
    return path.join(findVault(vault).configPath, "distill", "errors");
  } catch {
    return path.join(vault, NAPKIN_MARKER, "distill", "errors");
  }
}

/**
 * Find the wrapper-emitted error log for a specific distill branch, if
 * any. The wrapper writes ‘forensic’ logs to
 * `<errorDir>/<ISO-timestamp>-<pid>-<branch-short>.log` whenever it
 * fails (missing napkin, pi subprocess error, agent timeout, post-call
 * validation failure, cd parent_cwd failure, …). Returns the absolute
 * path to the first matching log file, or null when no log exists.
 *
 * `branchShort` is the part after `distill/`, e.g. for
 * `distill/abc1234-1715198400` pass `abc1234-1715198400`.
 *
 * Used by `runDistillWith`'s success path to detect wrapper failures
 * that don't surface as a timeout (e.g. wrapper exited 1 quickly).
 * Mirrors the timeout-surfacing pattern: target gone + error log
 * present → paint failure in UI; target gone + no error log → success.
 */
export function findDistillErrorLogForBranch(
  errorDir: string,
  branchShort: string,
): string | null {
  if (!fs.existsSync(errorDir)) return null;
  if (branchShort.length === 0) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(errorDir);
  } catch {
    return null;
  }
  const suffix = `-${branchShort}.log`;
  // Pick the most recent matching file (lexicographic order is
  // chronologically meaningful because the prefix is an ISO
  // timestamp). Multiple logs for the same branch shouldn't happen in
  // practice, but if they do, returning the latest is the right call.
  const matches = entries.filter((f) => f.endsWith(suffix)).sort();
  if (matches.length === 0) return null;
  return path.join(errorDir, matches[matches.length - 1]);
}

/**
 * Find the most recent outcome sidecar for a distill branch. Returns
 * `{ class, outcomePath }` when a `*.outcome` file exists for
 * `branchShort`, else null.
 *
 * The outcome sidecar (POST-CONV-5) is written by the wrapper as the
 * LAST action before any successful exit-0 path. One-line content is
 * the class string: `merged-content` / `merged-local` / `no-content` /
 * `failed:<reason>`. Used by the JS-side `runDistillWith` poller to
 * dispatch the right UI severity (info vs warn vs error) since multiple
 * `exit 0` wrapper paths previously produced the same notification.
 *
 * Missing outcome AND missing fatal error log = abnormal termination
 * (SIGKILL / `set -e` / disk full / race) — caller must surface this
 * as a warn since the wrapper is detached and we have no other signal
 * channel.
 */
/**
 * Parsed outcome sidecar shape (POST-CONV-5 / PR #12 A4).
 *
 * One canonical type for the wrapper-emitted outcome record so callers
 * (the `findDistillOutcomeForBranch` reader, the strategy `checkOutcome`
 * callbacks in `index.ts`, the `formatOutcomeNotification` dispatcher)
 * stay in sync as the shape evolves. Hand-redeclaring this shape at
 * each call site causes drift on the next field addition / removal
 * (CLEAN-7); pinning it here makes future changes single-edit.
 *
 * Field semantics:
 *   - `outcomeClass`: machine-readable class string (line 1 of the
 *     sidecar). Drives UI severity in `formatOutcomeNotification` per
 *     the locked notification severity contract
 *     (`merged-content`/`merged-local`/`no-content`/`failed:<reason>`).
 *   - `outcomePath`: absolute path to the sidecar file on disk. Used
 *     by tests (and ad-hoc forensic tooling) that need to inspect the
 *     raw bytes; consumers that only want the class/hint can ignore
 *     it.
 *   - `recoveryHint`: lines 2+ of the sidecar concatenated, or `null`
 *     when the wrapper wrote no hint (happy-path classes don't need
 *     one; legacy single-line sidecars have none either). Surfaced
 *     in the failure notification message so the user sees the
 *     recommended recovery action without opening the error log.
 */
export interface DistillOutcome {
  outcomeClass: string;
  outcomePath: string;
  recoveryHint: string | null;
}

export function findDistillOutcomeForBranch(
  errorDir: string,
  branchShort: string,
): DistillOutcome | null {
  if (!fs.existsSync(errorDir)) return null;
  if (branchShort.length === 0) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(errorDir);
  } catch {
    return null;
  }
  const outcomeSuffix = `-${branchShort}.outcome`;
  const outcomes = entries.filter((f) => f.endsWith(outcomeSuffix)).sort();
  if (outcomes.length === 0) return null;
  return readDistillOutcome(path.join(errorDir, outcomes[outcomes.length - 1]));
}

/** Reads one outcome sidecar; null when it can't be read. */
export function readDistillOutcome(outcomePath: string): DistillOutcome | null {
  // PR #12 A4: outcome sidecar format is multi-line
  //   line 1   = outcome class (machine-readable, drives JS-side dispatch)
  //   lines 2+ = optional human-readable recovery hint (failed:* only)
  // Pre-PR-12 sidecars are single-line; the split below handles both
  // shapes: `lines[0]` is always the class, `lines.slice(1).join('\n')`
  // is empty for legacy single-line sidecars.
  let outcomeClass = "";
  let recoveryHint: string | null = null;
  try {
    const raw = fs.readFileSync(outcomePath, "utf-8");
    const lines = raw.split("\n");
    outcomeClass = (lines[0] ?? "").trim();
    const restRaw = lines.slice(1).join("\n").trim();
    recoveryHint = restRaw.length > 0 ? restRaw : null;
  } catch {
    // Treat unreadable outcome as missing — caller will fall through to
    // abnormal-termination handling.
    return null;
  }
  return { outcomeClass, outcomePath, recoveryHint };
}

/**
 * Arguments to `spawnDistillInWorktree`. Separated as an interface so callers
 * don't have to remember positional arg order — and so tests can supply the
 * `spawn` override without pulling in the full function signature.
 */
export interface SpawnDistillOptions {
  /** Absolute path to the main vault (NOT a worktree). */
  vault: string;
  /** Absolute path to the current session .jsonl to fork from. */
  sessionFile: string;
  /**
   * Parent pi session's cwd. Pinned into the fork header and used as the
   * spawn cwd so the distill subprocess's system prompt cwd line matches
   * the parent's, preserving prompt-cache hits. Vault-write routing to the
   * worktree is handled by the wrapper's napkin shim, NOT cwd resolution.
   */
  parentCwd: string;
  /** Optional model override, `<provider>/<id>`. Undefined → pi's default. */
  model?: string;
  /** The chat's own list for `pi --models`. Undefined → the settings' one. */
  models?: string;
  /**
   * Hard wall-clock budget (seconds) for the agent's distill+merge+squash+
   * push+cleanup task. Wired into the wrapper's `timeout(1)` invocation so
   * the agent is SIGTERMed (then SIGKILLed after grace) on overrun. Derived
   * from `distill.maxDurationMinutes` (default 10 min = 600s). Must be a
   * positive integer.
   *
   * PR #12 collapses the old per-phase timeouts (distill / per-file merge /
   * squash) into this single agent-task budget — there are no per-phase
   * subprocesses anymore for the wrapper to time-bound separately.
   */
  maxDurationSecs: number;
  /**
   * Integration pipeline (#176): `ops` (default) lands through
   * `napkin land` from a scratch directory; `worktree` is the
   * one-release fallback (`distill.pipeline: "worktree"`).
   */
  pipeline?: "ops" | "worktree";
  /**
   * The boundary the run covers (r3 §9 Q6 (e)): the session leaf id the
   * caller read from its in-memory session manager. The caller MUST read it
   * before this call (this function stats the session file immediately, so
   * the leaf is by construction inside the snapshot). The helper treats it
   * as the run's `Distill-Through` and verifies it against the prefix
   * instead of re-deriving the boundary from the byte count.
   */
  throughEntryId?: string;
  /**
   * `distill.maxParallel`, resolved by the caller. Absent means the helper's
   * default (4). Recorded here because the helper must not read vault
   * config itself: the parent already did, cheaply, off the same load.
   */
  maxParallel?: number;
  /**
   * The parent pi session's display name (`pi.getSessionName()`), when it
   * has one. The run-state records `<name>-distill` as the child's own
   * name (issue #223) so the child is distinguishable from the interactive
   * session it was forked from. Undefined/blank leaves the child unnamed,
   * exactly as before.
   */
  parentSessionName?: string;
  /**
   * Override for the `spawn` function — wired by unit tests to capture calls
   * without actually starting processes. Defaults to the node:child_process
   * export at module load time.
   */
  spawnFn?: typeof spawn;
}

/**
 * Detect the vault's default mainline branch. Strategy (first hit wins):
 *   1. `git symbolic-ref refs/remotes/origin/HEAD` — when the vault has a
 *      remote `origin`, its HEAD points at the conventional default.
 *   2. Current branch via `git symbolic-ref --short HEAD` — for local-only
 *      vaults (fresh `git init` on a user's machine, no remote), the
 *      currently checked-out branch IS the default.
 *   3. Fall back to `main` — matches our `git init -b main` in auto-setup.
 *
 * Never throws. Returns a plain short branch name (e.g. `main`, `master`,
 * `trunk`) with no `refs/heads/` prefix.
 *
 * The return value is passed to the wrapper so the `git merge <default>`
 * step inside the worktree targets the vault's actual mainline —
 * hardcoding `main` silently corrupts vaults that use `master` or any
 * other default-branch convention.
 */
export function detectDefaultBranch(vaultPath: string): string {
  // origin/HEAD gives `refs/remotes/origin/<branch>` when set.
  const originRes = runGit(vaultPath, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
  ]);
  if (originRes.status === 0) {
    const ref = originRes.stdout.trim();
    const match = ref.match(/^refs\/remotes\/origin\/(.+)$/);
    if (match && match[1].length > 0) return match[1];
  }
  // HEAD gives `<branch>` directly when --short is used.
  const headRes = runGit(vaultPath, ["symbolic-ref", "--short", "HEAD"]);
  if (headRes.status === 0) {
    const branch = headRes.stdout.trim();
    if (branch.length > 0) return branch;
  }
  return "main";
}

/**
 * Spawn a detached wrapper that performs the full auto-distill lifecycle
 * inside a per-distill worktree — WITHOUT blocking the caller's thread on
 * the workspace build (issue #173, decision D1).
 *
 * Pre-D1 this function ran the sweep, the full health check,
 * `git worktree add` (a full checkout of the vault, seconds at any
 * realistic size), the session fork, the session-writes copy and the
 * prompt build synchronously in pi's process: a 3-5 s event-loop stall on
 * every tick, quit, `/new`, `/resume` and `/fork`. Now pi does only
 * the cheap, synchronous minimum:
 *
 *   1. validate the cheap gates (parentCwd shape, session file statable);
 *   2. snapshot the session byte length (`snapshotBytes`) — the detached
 *      helper forks exactly this prefix, so pi's later appends neither
 *      corrupt the fork nor silently ride a distill that did not decide
 *      on them;
 *   3. write the run-state file (`<cacheRoot>/<suffix>.request.json`)
 *      in state `queued` — the single lifecycle record the sweep, the
 *      completion poller and the wrapper all understand;
 *   4. spawn the detached wrapper in `--request` mode and return.
 *
 * Everything expensive happens in the wrapper's Node helper
 * (`create-workspace.mjs`): the sweep, the full health check,
 * `git worktree add`, the fork, the session-writes copy + autocommit,
 * the default-branch detection and the prompt build. The wrapper still
 * survives parent exit (detached + unref'd + stdio ignore), which is what
 * the shutdown distill relies on. Failures in the build are written by
 * the helper to the same forensic log + outcome sidecar channels the
 * wrapper uses, so error surfacing (poll-time notify, session_start
 * ledger) is unchanged.
 *
 * The returned workspace handle is the deterministic path layout the
 * helper will create — nothing exists on disk yet when this returns, and
 * `startSha` is undefined until the helper records it in the run-state
 * file (the completion path reads it back from there).
 *
 * @throws DistillError synchronously only for pre-spawn validation
 *         failures (bad parentCwd, unstatable session file, unwritable
 *         state file). Build failures surface asynchronously through the
 *         outcome sidecar instead.
 */
export function spawnDistillInWorktree(
  opts: SpawnDistillOptions,
): SpawnDistillResult {
  const { vault, sessionFile, parentCwd, model, maxDurationSecs } = opts;
  const pipeline = opts.pipeline === "worktree" ? "worktree" : "ops";
  if (
    opts.throughEntryId !== undefined &&
    !/^[A-Za-z0-9_-]{1,64}$/.test(opts.throughEntryId)
  ) {
    throw new DistillError(
      `throughEntryId is not a session entry id: ${JSON.stringify(opts.throughEntryId)}`,
    );
  }
  const spawnFn = opts.spawnFn ?? spawn;

  // Cheap pre-spawn validation. These are the same contracts
  // createDistillWorkspace enforced in-process; they cost two stats and
  // keep obvious contract violations synchronous and loud rather than
  // deferring them to a detached failure log.
  if (!path.isAbsolute(parentCwd)) {
    throw new DistillError(
      `parentCwd must be an absolute path, got: ${parentCwd}`,
    );
  }
  if (!fs.existsSync(parentCwd)) {
    throw new DistillError(`parentCwd does not exist: ${parentCwd}`);
  }

  // The deterministic path layout. Both sides compute these from the same
  // inputs (vault + branch name), so the helper recreates exactly the
  // layout this function records in the run-state file.
  const branchName = generateDistillBranchName();
  const branchSuffix = branchName.slice("distill/".length);
  const cacheRoot = resolveCacheRoot(vault);
  const worktreePath = path.join(cacheRoot, branchSuffix);
  const distillDir = path.join(worktreePath, DISTILL_SUBDIR);
  const sessionForkPath = path.join(distillDir, "session.jsonl");
  const metaPath = path.join(distillDir, "meta.json");

  // Snapshot the session byte length BEFORE anything else can yield. This
  // is the whole "snapshot" the design requires: the file is append-only
  // for the session's lifetime, so a byte length at a line boundary pins
  // exactly the entries this distill decided on. The inode is recorded
  // alongside: a wholesale file replacement (never an append) invalidates
  // the byte-count contract, and the helper refuses to fork a file that
  // is not the one the parent snapshotted (review round-1 finding 18).
  let snapshotBytes: number;
  let sessionInode: string | undefined;
  try {
    const st = fs.statSync(sessionFile);
    snapshotBytes = st.size;
    sessionInode = `${st.dev}:${st.ino}`;
  } catch (err) {
    throw new DistillError(
      `session file cannot be stat'ed: ${sessionFile} (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }

  const parentSessionId = readSessionId(sessionFile);
  // The child's own name: `<parent name>-distill` when the parent is named,
  // nothing otherwise (issue #223). Resolved once, here, so the record, the
  // helper's emit-env and the wrapper all carry the same bytes.
  const childSessionName = distillSessionName(opts.parentSessionName);

  // Error dir lives on the MAIN vault (not in the worktree — worktrees are
  // removed on cleanup, which would lose the logs). Passed to the wrapper
  // as a positional arg in request mode so even a total node-runtime
  // failure can still write its forensic log there. Creating it here is
  // one cheap mkdir and keeps the error channel ready for every writer
  // (helper, wrapper, ledger) regardless of which one fails first.
  const errorDir = resolveDistillErrorDir(vault);
  fs.mkdirSync(errorDir, { recursive: true });

  // Write the run-state request atomically. The state file is the
  // lifecycle record the sweep consults; writing it BEFORE the spawn
  // means a concurrent sweep can never observe a worktree-less,
  // state-less build — and a spawn failure (below) removes it again so a
  // phantom "queued" entry never outlives its run.
  const statePath = runStatePath(cacheRoot, branchName);
  let configPath: string;
  try {
    configPath = findVault(vault).configPath;
  } catch {
    configPath = path.join(vault, NAPKIN_MARKER);
  }
  const runState: DistillRunState = {
    version: 1,
    state: "queued",
    vault,
    configPath,
    errorDir,
    branchName,
    worktreePath,
    sessionForkPath,
    sessionFile,
    snapshotBytes,
    parentCwd,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(model ? { model } : {}),
    ...(opts.models ? { models: opts.models } : {}),
    maxDurationSecs,
    cacheRoot,
    queuedAt: new Date().toISOString(),
    spawnedByPid: process.pid,
    ...(sessionInode ? { sessionInode } : {}),
    pipeline,
    ...(opts.throughEntryId ? { throughEntryId: opts.throughEntryId } : {}),
    // Clamped HERE, at the write site: the validator accepts only [1, 64], so
    // a raw caller value must never write a record every run then dies on
    // (PR #185 review, F6).
    maxParallel: resolveMaxParallel(opts.maxParallel),
    // Sanitized HERE, at the write site, for the same reason: the wrapper
    // hands this straight to `pi --name` and emit-env (issue #223).
    ...(childSessionName ? { distillSessionName: childSessionName } : {}),
  };
  try {
    // 0700: the cache root holds session-content copies (prefix, fork,
    // state files naming vault layout) — review round-1 finding 16.
    // chmod after mkdir because recursive mkdir applies the umask to
    // intermediate components.
    fs.mkdirSync(cacheRoot, { recursive: true });
    try {
      fs.chmodSync(cacheRoot, 0o700);
    } catch {
      // best-effort on filesystems without posix modes
    }
    writeRunStateAtomic(statePath, runState);
  } catch (err) {
    throw new DistillError(
      `failed to write the distill run-state request ${statePath}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }

  // Detached spawn, identical survival contract to the pre-D1 wrapper:
  // stdio "ignore" + unref() so the parent can exit cleanly while the
  // wrapper continues. cwd is the PARENT's cwd for prompt-cache parity.
  // Bash (not sh) because the wrapper uses bash arrays and pipefail.
  //
  // NAPKIN_DISTILL_NODE hands the wrapper the very runtime pi itself is
  // running on, so the build helper never depends on a bare `node` being
  // on PATH (version managers, stripped cron PATHs, bun-run pis).
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawnFn(
      "bash",
      // argv: --request <state> <errorDir> <cacheRoot> <vault>. The vault
      // and the cache root travel positionally so the wrapper can check the
      // record against what pi actually spawned it for, instead of trusting
      // the record's own copies (review round-2 adversarial N6).
      [
        DISTILL_WRAPPER_SCRIPT,
        "--request",
        statePath,
        errorDir,
        cacheRoot,
        vault,
      ],
      {
        cwd: parentCwd,
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          NAPKIN_DISTILL_NO_RECURSE: "1",
          NAPKIN_DISTILL_NODE: process.execPath,
          ...(parentSessionId
            ? { [DISTILL_PROMPT_CACHE_KEY_ENV]: parentSessionId }
            : {}),
        },
      },
    );
  } catch (err) {
    // A synchronous spawn throw (bad executable, argument type error)
    // means no wrapper ever starts: remove the queued request so it
    // cannot leak as a phantom, then rethrow — this is a pre-spawn
    // contract failure the caller must see.
    try {
      fs.rmSync(statePath, { force: true });
    } catch {
      // best-effort
    }
    throw err;
  }

  // If the OS refuses the spawn (ENOMEM/EMFILE/missing bash), Node reports
  // it asynchronously as an error event. The helper never runs in that
  // case, so the queued request would otherwise leak as a phantom
  // queued-state file in the cache root. The state file is removed — but
  // not silently (review round-1 finding 8): a failures.log line keeps the
  // session_start ledger able to report that this distill never started.
  proc.once("error", (spawnErr) => {
    try {
      fs.rmSync(statePath, { force: true });
    } catch {
      // Cleanup is best-effort in an already-failing spawn path.
    }
    try {
      fs.mkdirSync(errorDir, { recursive: true });
      fs.appendFileSync(
        path.join(errorDir, "failures.log"),
        `${new Date().toISOString()} failed:spawn-refused branch=${branchName} detail=${String(
          spawnErr instanceof Error ? spawnErr.message : spawnErr,
        ).slice(0, 200)}\n`,
      );
    } catch {
      // Forensic append is best-effort in an already-failing spawn path.
    }
  });
  proc.unref();

  return {
    workspace: {
      worktreePath,
      branchName,
      sessionForkPath,
      metaPath,
      startSha: undefined,
    },
    pid: proc.pid ?? -1,
  };
}

// ============================================================================
// Status helpers (/distill-status, Phase C2)
// ============================================================================

/**
 * Shape returned by `getActiveDistills`. Each entry represents a worktree
 * currently linked to the vault's git repo on a `distill/*` branch
 * (placement is under the XDG cache dir, not inside the vault).
 * Liveness (`alive`) is decided at read time via `process.kill(pid, 0)`,
 * so a freshly crashed wrapper is reported with `alive: false` (and
 * `/distill-status` renders it as stale).
 */
export interface ActiveDistill {
  pid: number;
  branch: string;
  worktreePath: string;
  /** ISO-8601 timestamp from meta.json. Null if meta.json is unparseable. */
  startedAt: string | null;
  /** Milliseconds since `startedAt`. 0 when `startedAt` is null. */
  elapsedMs: number;
  /** Absolute path to the parent session's .jsonl. Null if unavailable. */
  sessionPath: string | null;
  /** `process.kill(pid, 0)` result — true if the pid is signalable. */
  alive: boolean;
  /**
   * HEAD SHA from meta.json when the worktree was created. Undefined for
   * pre-Phase-C2 meta files. Used by the overlap injector to diff only
   * files this distill has written.
   */
  startSha?: string;
}

/**
 * Enumerate active distill worktrees for a vault.
 *
 * An "active distill" is a git worktree whose branch is named `distill/*`.
 * We do NOT filter by pid liveness here — dead entries are still reported
 * so the UI can distinguish "in flight" from "crashed, needs cleanup". The
 * caller decides how to render them.
 *
 * Returns an empty array on any error (missing .git, `git worktree list`
 * failure, etc.). Never throws: this is called from UI paths that must not
 * block on git hiccups.
 *
 * Invokes `git worktree list --porcelain` exactly once and does NOT touch
 * the branch list — so callers that only need the active set (e.g. the
 * `/distill-status` slash command) don't pay for a `git branch` invocation
 * they don't need.
 * (R2-4: restored a pre-CLN-3 fast path.)
 */
export function getActiveDistills(vault: StaleCleanupVault): ActiveDistill[] {
  return toActiveDistills(listDistillWorktrees(vault.contentPath));
}

/**
 * Enumerate `distill/*` branches that exist in the vault repo but are NOT
 * currently checked out in any worktree. These are usually leftover from a
 * crashed distill whose worktree was removed but whose branch (or, more
 * often, its squash-merge-candidate commits) lingers pending GC.
 *
 * The output is intended for human triage via `/distill-status` — the user
 * can inspect and `git branch -D` them manually. We do NOT auto-prune
 * here: that's `cleanupStaleWorktrees`' job, and a lingering branch is
 * forensic breadcrumb, not debt.
 *
 * Returns empty on no-git / git-error. Never throws.
 *
 * Calls `git worktree list` + `git branch --list` (both are needed: a
 * branch can exist without a worktree). Skips the per-entry
 * meta.json/liveness hydration that `getActiveDistills` does.
 */
export function getUnmergedDistillBranches(vault: StaleCleanupVault): string[] {
  const vaultPath = vault.contentPath;
  const worktrees = listDistillWorktrees(vaultPath);
  const branches = listDistillBranches(vaultPath);
  const inWorktrees = new Set(worktrees.map((e) => e.branch));
  return branches.filter((b) => !inWorktrees.has(b));
}

/**
 * Combined snapshot of distill state for a vault, returned in a single
 * pass over git plumbing. Used by `/distill-status` — the user wants
 * "what's running" *and* "what's pending cleanup" at the same time.
 *
 * Behavior is equivalent to calling `getActiveDistills` + `getUnmergedDistillBranches`
 * back-to-back, but we invoke `git worktree list --porcelain` exactly once
 * instead of twice. `git branch --list 'distill/*'` is still needed to
 * enumerate orphan branches (a branch can exist without a worktree).
 *
 * Returns `{ active: [], unmerged: [] }` on any error — never throws.
 */
export function getDistillState(vault: StaleCleanupVault): {
  active: ActiveDistill[];
  unmerged: string[];
} {
  const vaultPath = vault.contentPath;
  const worktrees = listDistillWorktrees(vaultPath);
  const active = toActiveDistills(worktrees);
  const branches = listDistillBranches(vaultPath);
  const inWorktrees = new Set(worktrees.map((e) => e.branch));
  const unmerged = branches.filter((b) => !inWorktrees.has(b));
  return { active, unmerged };
}

/**
 * Primitive: enumerate `distill/*` worktree entries for a vault.
 *
 * Returns the subset of `git worktree list --porcelain` entries whose
 * branch is under `distill/*`. Empty on no-git / git-error. Cheap: one
 * `spawnSync` call plus a string split.
 *
 * Used by:
 *   - {@link getActiveDistills} directly (no branch listing needed).
 *   - {@link getUnmergedDistillBranches} (combined with branch list).
 *   - {@link getDistillState} (combined).
 */
function listDistillWorktrees(
  vaultPath: string,
): { path: string; branch: string }[] {
  if (!fs.existsSync(path.join(vaultPath, ".git"))) return [];
  const listRes = runGit(vaultPath, ["worktree", "list", "--porcelain"]);
  if (listRes.status !== 0) return [];
  return parseWorktreeList(listRes.stdout).filter((e) =>
    e.branch.startsWith("distill/"),
  );
}

/**
 * Primitive: enumerate `distill/*` branches (irrespective of worktrees).
 *
 * Empty on no-git / git-error. One `git branch --list` invocation.
 */
function listDistillBranches(vaultPath: string): string[] {
  if (!fs.existsSync(path.join(vaultPath, ".git"))) return [];
  const branchesRes = runGit(vaultPath, [
    "branch",
    "--list",
    "distill/*",
    "--format=%(refname:short)",
  ]);
  if (branchesRes.status !== 0) return [];
  return branchesRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * Primitive: hydrate worktree entries into `ActiveDistill[]` with
 * meta.json + pid-liveness.
 *
 * Per entry: one `readDistillMeta` (bounded FS read) + one
 * `isPidAlive` call (`process.kill(pid, 0)`). No git invocation.
 */
function toActiveDistills(
  entries: { path: string; branch: string }[],
): ActiveDistill[] {
  const active: ActiveDistill[] = [];
  for (const entry of entries) {
    const meta = readDistillMeta(entry.path);
    const pid = meta?.pid ?? -1;
    const startedAt = meta?.startedAt ?? null;
    const elapsedMs =
      startedAt !== null ? Date.now() - new Date(startedAt).getTime() : 0;
    const sessionPath = meta?.parentSession ?? null;
    const alive = pid > 0 ? isPidAlive(pid) : false;
    active.push({
      pid,
      branch: entry.branch,
      worktreePath: entry.path,
      startedAt,
      elapsedMs: Math.max(0, elapsedMs),
      sessionPath,
      alive,
      startSha: meta?.startSha,
    });
  }
  return active;
}

/**
 * Return the list of files affected by commits in the main vault between
 * `startSha` (the distill's fork point) and HEAD (post-squash, after the
 * wrapper's squash-merge has landed). Used by per-completion overlap
 * detection (R7-PERF-2) to compare against the parent session's writes.
 *
 * Runs against the MAIN vault — the distill worktree has been removed by
 * the time we're called. The squash commit on main brings every file the
 * distill affected into `<startSha>..HEAD`'s name range.
 *
 * If `startSha` is missing (legacy distill meta) we cannot reliably
 * compute the post-squash file set without scanning the now-removed
 * worktree, so we return `[]`. Overlap detection is best-effort.
 *
 * Paths are returned relative to the vault root (matching
 * `getSessionTouchedFiles` output for the intersection step).
 *
 * Downstream `intersectFiles` matches paths in three layers — exact /
 * symmetric-suffix / basename-fallback. The basename-fallback's known
 * false-positive shape (two unrelated `README.md`s in different
 * subtrees match) flows through here too; accepted because the overlap
 * notice is non-destructive (advisory message, doesn't modify files).
 * Concurrent-distill log noise is a separate accepted false-positive
 * class (when two pi sessions on the same vault complete in close
 * succession, the second's `<startSha>..HEAD` includes the first's
 * squash commit). See `deferred.md` R8-CC-5.
 */
export function getDistillTouchedFilesPostSquash(
  vaultPath: string,
  startSha: string | undefined,
): string[] {
  if (!startSha) return [];
  const r = runGit(vaultPath, [
    "log",
    `${startSha}..HEAD`,
    "--name-only",
    "--format=",
  ]);
  if (r.status !== 0) return [];
  const files = new Set<string>();
  for (const line of r.stdout.split("\n")) {
    const f = line.trim();
    if (f.length > 0) files.add(f);
  }
  return Array.from(files);
}
