/**
 * Detached workspace-build helper for auto-distill (issue #173, decision D1).
 *
 * This module is bundled by esbuild into `create-workspace.mjs` (same
 * directory) and run by `distill-wrapper.sh` as its first stage in
 * `--request` mode, OUTSIDE pi's process. Everything expensive that used
 * to block pi's main thread for 3-5 s lives here:
 *
 *   1. the stale-worktree sweep (moved out of the parent's spawn path);
 *   2. the full vault health check (`ensureVaultReadyForDistill(.., "full")`);
 *   3. the session-prefix snapshot copy + fork (`git worktree add` is the
 *      multi-second step on any real vault);
 *   4. the session-touched-files extraction (parse of the session prefix);
 *   5. the session-writes copy + autocommit (commit (a) of the two-commit
 *      contract);
 *   6. default-branch detection and the agent prompt build.
 *
 * Failure contract: any build failure writes the same forensic artifacts
 * the wrapper itself would — an error log and a `failed:workspace-build`
 * outcome sidecar in the vault's distill error dir, plus a failures.log
 * line for the next session_start ledger — rolls back the partial
 * workspace, transitions the run-state file to `failed` and exits 1.
 * The parent poller and the ledger surface it exactly like a wrapper
 * failure, so no error channel changes were needed.
 *
 * Modes:
 *   create-workspace.mjs <stateFile>                  build the workspace
 *   create-workspace.mjs --emit-env <stateFile>       print shell-quoted
 *                                                     variable assignments
 *                                                     for the wrapper
 *   create-workspace.mjs --transition <stateFile> <state> [class]
 *                                                     terminal/phase state
 *                                                     transition (wrapper
 *                                                     trap use)
 *
 * The extra modes exist so the bash wrapper never has to parse or write
 * JSON itself — the same runtime that owns the schema owns every read.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { chatName } from "../../shared/distill/chat-name.ts";
import { ensureVaultReadyForDistill } from "./auto-setup";
import { buildDistillOpsPrompt, buildDistillPrompt } from "./distill-prompt";
import {
  describeBlockers,
  queueTimeoutFor,
  resolveMaxParallel,
  waitForQueueSlot,
} from "./distill-queue";
import { DISTILL_SESSION_NAME_SUFFIX } from "./distill-session-name";
import {
  cleanupDistillWorkspace,
  cleanupStaleWorktrees,
  copySessionWritesToWorktree,
  createDistillWorkspace,
  createDistillWorktree,
  DISTILL_SUBDIR,
  type DistillRunState,
  detectDefaultBranch,
  isPidAlive,
  readRunState,
  resolveCacheRoot,
  transitionRunState,
  validateRunState,
} from "./distill-workspace";
import {
  type BoundaryAnchor,
  createDistillScratchDir,
  firstUserMessage,
  type PreviousDistill,
  readBoundaryAnchor,
  readSessionBoundary,
  resolveBundledNapkinCli,
  resolvePreviousDistill,
  type SessionBoundary,
  scanDistillTrailers,
} from "./ops-run";
import { copySessionPrefixStreaming, forEachSessionLine } from "./session-fork";
import { extractFileOpsFromMessage } from "./session-touched-files";

/** Outcome class written when the build itself fails. Distinct from every
 * agent-phase class so the notification text names the phase. */
const BUILD_FAILURE_CLASS = "workspace-build";

/**
 * The ONE function that creates the distill worktree. Design revision r2
 * will reconsider how the worktree is created (btrfs reflink copies,
 * sparse/no-checkout shapes); every swap is confined to this function —
 * the build pipeline above and the wrapper below do not change.
 */
function createWorkspaceWorktreeForDistill(
  vault: string,
  branchName: string,
  worktreePath: string,
): string {
  return createDistillWorktree(vault, branchName, worktreePath);
}

/** POSIX-safe shell single-quoting: wrap in single quotes, escape embedded ones. */
function shq(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * True when the request's errorDir is contained in its configPath — the
 * same containment validateRunState enforces. Forensic writes check it
 * independently because failBuild also runs for state-validation
 * failures, where the file's errorDir is exactly what must not be
 * trusted: a crafted record must not steer even a small text write
 * outside the vault's own error directory (review round-1 finding 2).
 */
function errorDirTrustworthy(req: DistillRunState): boolean {
  if (!path.isAbsolute(req.errorDir) || !path.isAbsolute(req.configPath)) {
    return false;
  }
  const rel = path.relative(req.configPath, req.errorDir);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Append one line to the wrapper-format forensic error log. */
function writeBuildErrorLog(
  req: DistillRunState,
  err: unknown,
  step: string,
): void {
  const branchShort = req.branchName.replace(/^distill\//, "");
  const ts = isoNow();
  const logPath = path.join(
    req.errorDir,
    `${ts}-${process.pid}-${branchShort}.log`,
  );
  const message = err instanceof Error ? err.message : String(err);
  if (!errorDirTrustworthy(req)) return;
  try {
    fs.mkdirSync(req.errorDir, { recursive: true });
    fs.writeFileSync(
      logPath,
      [
        "# napkin distill error log",
        `branch: ${req.branchName}`,
        `vault: ${req.vault}`,
        `worktree: ${req.worktreePath}`,
        `started: ${ts}`,
        `pid: ${process.pid}`,
        "",
        `${isoNow()} workspace build failed at step '${step}': ${message}`,
        err instanceof Error && err.stack
          ? `${isoNow()} stack: ${err.stack.split("\n").join(" | ")}`
          : "",
        "",
      ].join("\n"),
    );
  } catch {
    // Forensic logging is best-effort; the outcome sidecar is the signal.
  }
}

/**
 * Write the outcome sidecar (atomically, mirroring the wrapper's
 * write_outcome) and append the failure-surface line the next
 * session_start surfaces through the ledger.
 */
function writeBuildOutcome(
  req: DistillRunState,
  hint: string,
  outcomeClass: string = BUILD_FAILURE_CLASS,
): void {
  const branchShort = req.branchName.replace(/^distill\//, "");
  const ts = isoNow();
  const outcomePath = path.join(
    req.errorDir,
    `${ts}-${process.pid}-${branchShort}.outcome`,
  );
  const tmp = `${outcomePath}.tmp`;
  if (!errorDirTrustworthy(req)) return;
  try {
    fs.mkdirSync(req.errorDir, { recursive: true });
    fs.writeFileSync(tmp, `failed:${outcomeClass}\n${hint}\n`);
    fs.renameSync(tmp, outcomePath);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort
    }
  }
  try {
    fs.appendFileSync(
      path.join(req.errorDir, "failures.log"),
      `${isoNow()} failed:${outcomeClass} branch=${req.branchName} dangling=none (build never completed)\n`,
    );
  } catch {
    // best-effort
  }
}

/**
 * Containment guard for every recursive delete the helper performs
 * (review round-1 finding 2, PoC-proven): the recomputed worktree path
 * must be a strict descendant of the recomputed cache root before any
 * cleanup touches it. The check uses the VALIDATED request fields —
 * which validateRunState already forced to equal their recomputed
 * values — so a crafted or corrupted state file cannot steer the
 * deletion outside the cache root.
 */
function assertWorktreeContained(req: DistillRunState): void {
  const root = resolveCacheRoot(req.vault);
  const rel = path.relative(root, req.worktreePath);
  if (
    req.cacheRoot !== root ||
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `worktree path ${req.worktreePath} is not strictly inside the recomputed cache root ${root} — refusing any cleanup`,
    );
  }
}

/**
 * Set to true only after THIS process successfully created the worktree
 * (see `build`). failBuild refuses every destructive step unless it is
 * true — review round-2 adversarial N1, PoC-proven: containment alone
 * proves "inside the cache root", not "created by me", so a crafted or
 * corrupted record naming ANOTHER run's branch made the helper delete that
 * run's live worktree and `git branch -D` it. Ownership is in-memory
 * state of this very process; nothing in the file can forge it.
 */
let worktreeCreatedHere = false;

function failBuild(
  stateFile: string,
  req: DistillRunState,
  step: string,
  err: unknown,
  outcomeClass: string = BUILD_FAILURE_CLASS,
): never {
  const message = err instanceof Error ? err.message : String(err);
  // Ordering invariant (review round-1 functional finding 3): forensic
  // artifacts FIRST, teardown second — the parent poller watches the
  // worktree path and must never observe a removal without the outcome
  // already in place, or it misreads the failed build as a success.
  writeBuildErrorLog(req, err, step);
  writeBuildOutcome(
    req,
    `The distill workspace could not be built (step: ${step}). See the error log alongside this outcome; the next distill retries from scratch. Detail: ${message.slice(0, 300)}`,
    outcomeClass,
  );
  // Roll back the partial workspace. Two independent gates, both required:
  //   1. ownership — this process created the worktree (N1 above);
  //   2. containment — the delete stays inside the recomputed cache root.
  // A failed build of OUR worktree holds no user work: the session writes
  // it copied still exist byte-for-byte in the shared vault checkout
  // (copy-only contract), so deletion loses nothing. A failed build of a
  // worktree we did NOT create deletes nothing at all — that worktree
  // belongs to another run and its output may exist nowhere else.
  if (worktreeCreatedHere) {
    try {
      assertWorktreeContained(req);
      cleanupDistillWorkspace(req.vault, {
        worktreePath: req.worktreePath,
        branchName: req.branchName,
      });
    } catch {
      // best-effort — the sweep reclaims what a failed rollback leaves;
      // a containment refusal means NOTHING is deleted, which is the
      // safe direction.
    }
  }
  try {
    transitionRunState(stateFile, {
      state: "failed",
      terminalClass: `failed:${outcomeClass}`,
      failureReason: `${step}: ${message.slice(0, 300)}`,
      finishedAt: isoNow(),
    });
  } catch {
    // best-effort — the sweep's dead-pid recovery covers a missing write.
  }
  process.exit(1);
}

/**
 * Build mutual exclusion (review round-1 adversarial F6): exactly one
 * helper may build a given run-state. The lock is a DIRECTORY created
 * with mkdirSync — atomic on every filesystem — containing the builder's
 * pid. A lock whose recorded pid is dead is stale (the builder crashed
 * after mkdir); it is removed and acquisition retried once. A lock with
 * a live pid, or one too fresh to judge, refuses the build quietly
 * (exit 2, no forensics): the run is owned elsewhere and this process
 * must neither build nor report.
 */
const LOCK_STALE_MS = 60_000;

/**
 * Exit code for "this process does not own the run": another builder holds
 * the lock, or the request has already left `queued`. Distinct from a
 * build failure (exit 1) so the wrapper can tell "nothing to do, stay
 * silent" from "report this", which is what keeps a losing duplicate
 * invocation from poisoning the owner's run-state (N4) or writing a bogus
 * second outcome.
 */
const NOT_OWNER_EXIT = 75;

function lockPathFor(stateFile: string): string {
  return `${stateFile}.lock`;
}

/**
 * Try to acquire the build lock. Exits the process quietly (code 2) when
 * another builder owns it — deliberately NOT a failBuild: the owning
 * builder is responsible for the run's forensic record, and a second
 * reporter would race its transitions.
 */
function acquireBuildLock(stateFile: string): void {
  const lockDir = lockPathFor(stateFile);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      // Owned. Record the pid before doing anything else so a concurrent
      // staleness probe never sees a pid-less lock in steady state.
      fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid));
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (attempt === 0 && isLockStale(lockDir)) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // best-effort — a failed stale removal surfaces as EEXIST below
        }
        continue;
      }
      console.error(
        "create-workspace: another builder holds the lock for this run-state — exiting without building or reporting",
      );
      process.exit(NOT_OWNER_EXIT);
    }
  }
}

function isLockStale(lockDir: string): boolean {
  let pidAlive = false;
  try {
    const raw = fs.readFileSync(path.join(lockDir, "pid"), "utf-8");
    const pid = Number.parseInt(raw.trim(), 10);
    pidAlive = Number.isFinite(pid) && pid > 0 && isPidAlive(pid);
  } catch {
    pidAlive = false;
  }
  if (pidAlive) return false;
  // No live pid. A fresh lock may be in the microscopic mkdir→pid-write
  // window of a live competitor; only a lock older than the grace is
  // treated as stale. Worst case for a genuinely dead lock younger than
  // that: this build exits 2 and the run waits for the next trigger.
  try {
    return Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function releaseBuildLock(stateFile: string): void {
  try {
    fs.rmSync(lockPathFor(stateFile), { recursive: true, force: true });
  } catch {
    // best-effort — a leaked lock goes stale and is reclaimed by the
    // next builder, never by deletion of anything else.
  }
}

/**
 * Streaming touched-files extraction over the snapshot prefix copy.
 * Semantics identical to getSessionTouchedFiles over the same entries —
 * assistant message entries only, write-class tool calls plus the narrow
 * bash-redirection heuristic — but memory is bounded by the longest
 * single entry rather than the whole session (review round-1 minor: the
 * largest live session on the measurement host is 448 MB, where parsing
 * every entry into an array risks the helper's heap).
 *
 * Throws when the file cannot be read — the caller fails the build on
 * purpose (review round-1: extraction is no longer advisory here,
 * because an empty extraction silently strands the session's direct
 * vault writes out of the autocommit).
 */
function extractTouchedFilesFromPrefix(prefixFile: string): string[] {
  const out = new Set<string>();
  forEachSessionLine(prefixFile, (line) => {
    if (!line.trim()) return;
    let entry: { type?: unknown; message?: unknown };
    try {
      entry = JSON.parse(line) as { type?: unknown; message?: unknown };
    } catch {
      return; // skip malformed lines — pi semantics
    }
    if (entry.type !== "message") return;
    const msg = entry.message as { role?: unknown } | undefined;
    if (msg?.role !== "assistant") return;
    for (const p of extractFileOpsFromMessage(
      msg as { role: string; content?: unknown },
    )) {
      out.add(p);
    }
  });
  return Array.from(out);
}

/** Build phase: everything the pre-#173 parent did synchronously. */
function build(stateFile: string): void {
  const req = readRunState(stateFile);
  if (!req) {
    console.error(`create-workspace: cannot read run-state file ${stateFile}`);
    process.exit(2);
  }

  // Strict validation FIRST (review round-1 finding 2): the file lives in
  // a writable cache directory and drives git operations plus recursive
  // deletion, so nothing in it may be trusted by shape alone. Validation
  // failures still route through failBuild — its forensic writes and its
  // cleanup are each independently containment-gated, so a crafted record
  // cannot steer either.
  const violations = validateRunState(req);
  if (violations.length > 0) {
    failBuild(
      stateFile,
      req,
      "state-validation",
      new Error(`run-state validation failed: ${violations.join("; ")}`),
    );
  }

  // Only a queued request may be built. Anything else means the run is
  // already owned (building/running) or terminal — a second build must
  // neither run nor report. NOT_OWNER_EXIT (not 1, not 2) is the signal
  // the wrapper uses to skip forensics, state transitions and the cleanup
  // trap: as a loser this process must not write anything that the winning
  // run will later read (review round-2 adversarial N3/N4).
  if (req.state !== "queued") {
    console.error(
      "create-workspace: refusing to build a request in state '" +
        req.state +
        "' (expected queued; not building, not reporting)",
    );
    process.exit(NOT_OWNER_EXIT);
  }

  acquireBuildLock(stateFile);

  const wrapperPidEnv = Number.parseInt(
    process.env.NAPKIN_DISTILL_WRAPPER_PID ?? "",
    10,
  );
  const wrapperPid =
    Number.isFinite(wrapperPidEnv) && wrapperPidEnv > 0
      ? wrapperPidEnv
      : process.pid;

  // Vault validation BEFORE the sweep: the sweep runs git commands in the
  // vault and the health check scaffolds into it, so a missing or corrupt
  // vault must fail before either of those touches it.
  if (!fs.existsSync(path.join(req.vault, ".git"))) {
    releaseBuildLock(stateFile);
    failBuild(
      stateFile,
      req,
      "vault-check",
      new Error(`vault is not a git repo: ${req.vault}`),
    );
  }
  if (!fs.existsSync(req.configPath)) {
    releaseBuildLock(stateFile);
    failBuild(
      stateFile,
      req,
      "vault-check",
      new Error(`vault config dir missing: ${req.configPath}`),
    );
  }

  // Session-inode pinning (review round-1 finding 18): the byte-count
  // snapshot is only meaningful for the same append-only file pi
  // measured. A wholesale replacement (migration rewrite, manual swap)
  // invalidates it silently — same length or longer, different content —
  // so a mismatch fails loudly rather than forking the wrong bytes.
  let sessionStat: fs.Stats;
  try {
    sessionStat = fs.statSync(req.sessionFile);
  } catch (err) {
    releaseBuildLock(stateFile);
    failBuild(stateFile, req, "session-inode", err);
  }
  const inodeNow = `${sessionStat.dev}:${sessionStat.ino}`;
  if (req.sessionInode && req.sessionInode !== inodeNow) {
    releaseBuildLock(stateFile);
    failBuild(
      stateFile,
      req,
      "session-inode",
      new Error(
        "session file replaced since spawn (inode " +
          req.sessionInode +
          " -> " +
          inodeNow +
          "); the byte snapshot no longer names the decided prefix",
      ),
    );
  }
  if (sessionStat.size < req.snapshotBytes) {
    releaseBuildLock(stateFile);
    failBuild(
      stateFile,
      req,
      "session-inode",
      new Error(
        "session file shrank since spawn (" +
          req.snapshotBytes +
          " -> " +
          sessionStat.size +
          " bytes); the snapshot prefix is gone",
      ),
    );
  }

  // Queue wait (r3 §9 Q5 (b)), BEFORE anything is built and before the
  // boundary is read: at most `maxParallel` runs per vault, FIFO by
  // `queuedAt`, and one run per session. A same-session predecessor's
  // landed trailer must be visible to this run's range decision, so the
  // wait cannot move below the prompt build.
  const maxParallel = resolveMaxParallel(req.maxParallel);
  try {
    // Record the owner and the phase first: the parent's poller judges
    // liveness by pid, and `waiting` is what the parent's status bar shows
    // instead of a slow build.
    transitionRunState(stateFile, {
      state: "waiting",
      buildPid: process.pid,
      wrapperPid,
      waitingAt: isoNow(),
    });
  } catch (err) {
    releaseBuildLock(stateFile);
    failBuild(stateFile, req, "state-transition", err);
  }
  const timeoutMs = queueTimeoutFor(req.maxDurationSecs);
  const queue = waitForQueueSlot({
    cacheRoot: req.cacheRoot,
    statePath: stateFile,
    maxParallel,
    timeoutMs,
  });
  if (!queue.ready) {
    releaseBuildLock(stateFile);
    failBuild(
      stateFile,
      req,
      "queue-timeout",
      new Error(
        `waited ${Math.round(timeoutMs / 1000)}s for a distill slot (maxParallel=${maxParallel}, state 'waiting'); blocking runs: ${describeBlockers(queue.verdict)}`,
      ),
      "queue-timeout",
    );
  }

  // Transition to building BEFORE any worktree exists, so a concurrent
  // sweep that observes the worktree mid-build always finds a state file
  // naming a live owner.
  try {
    transitionRunState(stateFile, {
      state: "building",
      buildPid: process.pid,
      wrapperPid,
      buildingAt: isoNow(),
    });
  } catch (err) {
    releaseBuildLock(stateFile);
    failBuild(stateFile, req, "state-transition", err);
  }

  // Step-tracked single catch: each phase names itself so the forensic
  // log records exactly where the build failed.
  let step = "workspace-build";
  try {
    // Sweep first — same ordering contract as the pre-#173 spawn path:
    // debris from prior crashed runs is revisited before creating another
    // multi-hundred-MB checkout.
    try {
      cleanupStaleWorktrees({ contentPath: req.vault });
    } catch {
      // Best-effort: never block a distill on cleanup.
    }

    // Full health check. On error findings or a setup error the pre-#173
    // parent aborted the spawn with a UI notify; the build now fails into
    // the forensic channels instead (poll-time notify + ledger).
    step = "health-check";
    const setup = ensureVaultReadyForDistill(
      { contentPath: req.vault, configPath: req.configPath },
      "full",
    );
    const errorFindings = setup.findings.filter((f) => f.kind === "error");
    if (setup.error || errorFindings.length > 0) {
      const detail = [
        setup.error ?? "",
        ...errorFindings.map((f) => `${f.invariant}: ${f.message}`),
      ]
        .filter((s) => s.length > 0)
        .join("; ");
      throw new Error(`vault health check failed: ${detail}`);
    }

    // Snapshot copy of the session prefix. Forking the live file would
    // race pi's concurrent appends (a read can end mid-line) and would
    // silently include entries this distill never decided on.
    const branchSuffix = req.branchName.slice("distill/".length);
    const prefixPath = path.join(
      req.cacheRoot,
      `${branchSuffix}.session-prefix.jsonl`,
    );
    try {
      step = "session-snapshot";
      copySessionPrefixStreaming(
        req.sessionFile,
        req.snapshotBytes,
        prefixPath,
      );

      // Ops runs (#176) never copy session writes: `napkin land`'s commit
      // (a) carries every uncommitted file in the main checkout. They read
      // the boundary from the prefix instead.
      const ops = req.pipeline === "ops";

      // Touched-files extraction — moved out of pi by the decision; the
      // prefix copy parses exactly the entries the parent decided on. A
      // failure here is fatal: an empty extraction would silently strand
      // the session's direct vault writes out of the autocommit.
      step = "touched-files";
      const touched = ops ? [] : extractTouchedFilesFromPrefix(prefixPath);

      step = "boundary";
      // The parent's leaf is the run's boundary (Q6 (e)); the helper verifies
      // it against the snapshot rather than trusting it, and there is no
      // fallback to the prefix's last line — that could be an abandoned
      // branch or an external append (adversarial F5).
      if (ops && !req.throughEntryId) {
        throw new Error(
          "the request carries no throughEntryId, so the run has no boundary (an ops run without the parent's leaf is refused rather than guessed)",
        );
      }
      const boundary = ops
        ? readSessionBoundary(prefixPath, req.throughEntryId as string)
        : undefined;
      if (ops && boundary?.requestedMissing !== undefined) {
        throw new Error(
          `the parent's throughEntryId ${boundary.requestedMissing} is not in the snapshotted prefix; the session file changed shape under the run`,
        );
      }
      if (ops && boundary?.throughEntryId === undefined) {
        throw new Error(
          "the session prefix holds no entry, so the run has no boundary",
        );
      }

      step = ops ? "scratch" : "worktree";
      // Ownership is recorded the instant OUR worktree exists. From here on
      // failBuild may roll it back; before here it never touches a path the
      // record merely names (N1).
      const ws = createDistillWorkspace(
        req.vault,
        req.sessionFile,
        req.parentCwd,
        {
          forkSourceFile: prefixPath,
          branchName: req.branchName,
          pid: wrapperPid,
          worktreeFactory: ops
            ? createDistillScratchDir
            : createWorkspaceWorktreeForDistill,
        },
      );

      worktreeCreatedHere = true;
      if (touched.length > 0) {
        step = "session-writes-copy";
        copySessionWritesToWorktree({
          vaultPath: req.vault,
          worktreePath: ws.worktreePath,
          parentCwd: req.parentCwd,
          touchedFiles: touched,
          sessionLabel: req.parentSessionId
            ? req.parentSessionId.slice(0, 8)
            : "unknown",
          // N5: file CONTENT is sampled here, seconds-to-minutes after the
          // decision. A file modified in that window must not ride this
          // distill's autocommit — it belongs to the next one, exactly like
          // a session entry appended after the snapshot. The vault's own
          // dirty state keeps it from being stranded (D4's backstop).
          notModifiedAfterMs: Date.parse(req.queuedAt) || undefined,
        });
      }

      step = "prompt";
      const defaultBranch = detectDefaultBranch(req.vault);
      const throughEntryId = boundary?.throughEntryId;
      // Range decision, after the wait: the newest claim the vault confirms
      // on this branch, else the newest landed Distill-Through on it.
      const previousDistill =
        ops && boundary
          ? resolvePreviousDistill({
              trailers: scanDistillTrailers({
                vault: req.vault,
                defaultBranch,
                branchIds: boundary.branchIds,
              }),
              claims: boundary.claims,
              branchIds: boundary.branchIds,
            }).previous
          : undefined;
      // #195: the ops prompt may only name the previous boundary by
      // something the model can see. The prefix is still on disk here
      // (removed by the finally below), and the entry is read only when the
      // vault confirmed a previous distill AND that entry is on the branch
      // the run can see — an entry copied in from a fork stays unnamed and
      // the prompt falls back to the whole conversation.
      const previousAnchor = previousBoundaryAnchor(
        prefixPath,
        boundary,
        previousDistill,
      );
      const prompt =
        ops && throughEntryId !== undefined
          ? buildDistillOpsPrompt({
              scratchPath: ws.worktreePath,
              vaultPath: req.vault,
              runId: req.branchName.slice("distill/".length),
              throughEntryId,
              runLabel: req.parentSessionId
                ? req.parentSessionId.slice(0, 8)
                : "unknown",
              previous:
                previousDistill === undefined
                  ? undefined
                  : {
                      ...previousDistill,
                      ...(previousAnchor === undefined
                        ? {}
                        : { anchor: previousAnchor }),
                    },
            })
          : buildDistillPrompt({
              worktreePath: ws.worktreePath,
              vaultPath: req.vault,
              branchName: req.branchName,
              defaultBranch,
            });
      fs.writeFileSync(
        path.join(ws.worktreePath, DISTILL_SUBDIR, "prompt.txt"),
        prompt,
      );

      step = "state-transition";
      transitionRunState(stateFile, {
        state: "running",
        runningAt: isoNow(),
        ...(ws.startSha ? { startSha: ws.startSha } : {}),
        defaultBranch,
        ...(throughEntryId !== undefined ? { throughEntryId } : {}),
        ...(previousDistill !== undefined ? { previousDistill } : {}),
      });
    } finally {
      try {
        fs.rmSync(prefixPath, { force: true });
      } catch {
        // best-effort — a leftover prefix copy is reclaimed with the
        // cache root, and carries no lock semantics.
      }
    }
  } catch (err) {
    releaseBuildLock(stateFile);
    failBuild(stateFile, req, step, err);
  }
  releaseBuildLock(stateFile);
}

/**
 * Where the previous distill's boundary sits in the conversation the child
 * can see (issue #195), or undefined when it should stay unnamed.
 *
 * Two gates, both required: the vault resolved a previous distill, AND its
 * boundary entry is on the branch the child will read. A boundary copied in
 * from a fork is not on that branch, so quoting it would point the child at
 * a turn it cannot find; the prompt then falls back to the whole
 * conversation, which is the safe direction (a re-read, never a gap).
 */
function previousBoundaryAnchor(
  prefixPath: string,
  boundary: SessionBoundary | undefined,
  previous: PreviousDistill | undefined,
): BoundaryAnchor | undefined {
  if (previous === undefined) return undefined;
  if (boundary === undefined) return undefined;
  if (!boundary.branchIds.has(previous.through)) return undefined;
  return readBoundaryAnchor(prefixPath, previous.through);
}

/**
 * What the commit says of the chat its notes came from (Distill-Chat). The
 * name is the parent's own, as it handed it over for the child's (#223); a
 * nameless chat is called by the first words a person wrote in it. Never a
 * reason for a run to fail.
 */
function chatOf(req: DistillRunState): string {
  const child = req.distillSessionName ?? "";
  const name = child.endsWith(DISTILL_SESSION_NAME_SUFFIX)
    ? child.slice(0, -DISTILL_SESSION_NAME_SUFFIX.length)
    : child;
  const own = chatName(name);
  if (own !== "") return own;
  try {
    return chatName(undefined, firstUserMessage(req.sessionForkPath));
  } catch {
    return "";
  }
}

/** Emit shell-quoted assignments the wrapper evals in --request mode. */
function emitEnv(stateFile: string): void {
  const req = readRunState(stateFile);
  if (!req) {
    console.error(`create-workspace: cannot read run-state file ${stateFile}`);
    process.exit(2);
  }
  // Same strict validation the build applies (review round-1): emit-env
  // hands the wrapper every path and the prompt text, so a crafted or
  // corrupted record must not be able to steer what the wrapper cds to
  // or deletes. The recomputed-path equality in validateRunState is what
  // makes the wrapper's own containment check independent of the file.
  const violations = validateRunState(req);
  if (violations.length > 0) {
    console.error(
      `create-workspace: run-state validation failed: ${violations.join("; ")}`,
    );
    process.exit(2);
  }
  if (!req.defaultBranch) {
    console.error(
      "create-workspace: run-state has no defaultBranch — build did not complete",
    );
    process.exit(2);
  }
  const promptPath = path.join(req.worktreePath, DISTILL_SUBDIR, "prompt.txt");
  const prompt = fs.readFileSync(promptPath, "utf-8");
  const pairs: Array<[string, string]> = [
    ["VAULT", req.vault],
    ["WORKTREE", req.worktreePath],
    ["BRANCH", req.branchName],
    ["SESSION_FORK", req.sessionForkPath],
    ["PROMPT", prompt],
    ["ERROR_DIR", req.errorDir],
    ["MODEL", req.model ?? ""],
    ["DEFAULT_BRANCH", req.defaultBranch],
    ["PARENT_CWD", req.parentCwd],
    ["MAX_DURATION_SECS", String(req.maxDurationSecs)],
    ["EXPECTED_CACHE_ROOT", req.cacheRoot],
    // #223: the child's own session name, empty when the parent is unnamed.
    // The wrapper turns it into `pi --name` so a named parent's run is not
    // listed as a second copy of the interactive session.
    ["DISTILL_SESSION_NAME", req.distillSessionName ?? ""],
    // #176: the pipeline and what the ops child is pinned to. Worktree
    // runs emit them empty, so the wrapper's `set -u` reads stay defined.
    ["PIPELINE", req.pipeline === "ops" ? "ops" : "worktree"],
    ["RUN_ID", req.branchName.slice("distill/".length)],
    ["THROUGH_ENTRY_ID", req.throughEntryId ?? ""],
    [
      "RUN_LABEL",
      req.parentSessionId ? req.parentSessionId.slice(0, 8) : "unknown",
    ],
    ["RUN_CHAT", req.pipeline === "ops" ? chatOf(req) : ""],
    ["RUN_CHAT_ID", req.parentSessionId ?? ""],
    [
      "NAPKIN_CLI",
      req.pipeline === "ops" ? (resolveBundledNapkinCli() ?? "") : "",
    ],
  ];
  for (const [key, value] of pairs) {
    process.stdout.write(`${key}=${shq(value)}\n`);
  }
}

function transition(stateFile: string, state: string, cls?: string): void {
  const valid = new Set([
    "queued",
    "building",
    "running",
    "finished",
    "failed",
  ]);
  if (!valid.has(state)) {
    console.error(`create-workspace: invalid state '${state}'`);
    process.exit(2);
  }
  try {
    transitionRunState(stateFile, {
      state: state as DistillRunState["state"],
      finishedAt: isoNow(),
      ...(cls ? { terminalClass: cls } : {}),
    });
  } catch (err) {
    // Terminal transitions are advisory: the outcome sidecar and
    // meta.finishedAt are the primary terminal signals. Never fail the
    // wrapper's cleanup trap over a metadata write.
    console.error(
      `create-workspace: state transition failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * True when this module is the process's entry point — both in the bundle
 * (`node create-workspace.mjs`) and under tsx/vitest for tests. Importing
 * the module must never execute the build: tests import the exported
 * helpers directly.
 */
function isMainModule(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--emit-env" && argv[1]) {
    emitEnv(argv[1]);
  } else if (argv[0] === "--transition" && argv[1] && argv[2]) {
    transition(argv[1], argv[2], argv[3]);
  } else if (argv[0] && !argv[0].startsWith("--")) {
    build(argv[0]);
  } else {
    console.error(
      "usage: create-workspace.mjs <stateFile> | --emit-env <stateFile> | --transition <stateFile> <state> [class]",
    );
    process.exit(2);
  }
}

// Exported for tests; production flow drives these through the CLI modes.
export { build, createWorkspaceWorktreeForDistill, emitEnv };
