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
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { ensureVaultReadyForDistill } from "./auto-setup";
import { buildDistillPrompt } from "./distill-prompt";
import {
  cleanupDistillWorkspace,
  cleanupStaleWorktrees,
  copySessionWritesToWorktree,
  createDistillWorkspace,
  createDistillWorktree,
  DISTILL_SUBDIR,
  type DistillRunState,
  detectDefaultBranch,
  readRunState,
  transitionRunState,
} from "./distill-workspace";
import { getSessionTouchedFiles } from "./session-touched-files";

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
 * Copy exactly the first `snapshotBytes` of the parent session into
 * `destPath`, trimmed back to the last newline so a partially-written
 * trailing line can never corrupt the fork. The copy is race-free even
 * though pi keeps appending to the source: appends only extend the file,
 * never rewrite the prefix.
 */
function copySessionPrefix(
  sessionFile: string,
  snapshotBytes: number,
  destPath: string,
): number {
  const fd = fs.openSync(sessionFile, "r");
  try {
    const st = fs.fstatSync(fd);
    const wanted = Math.max(0, Math.min(snapshotBytes, st.size));
    const buf = Buffer.allocUnsafe(wanted);
    let off = 0;
    while (off < wanted) {
      const n = fs.readSync(fd, buf, off, wanted - off, off);
      if (n === 0) break; // defensive: regular files only EOF at size, never spin
      off += n;
    }
    let end = off;
    // Trim to the last newline so the copy is always whole lines. A file
    // whose size we measured is normally already line-aligned; the trim is
    // the belt for partial-line appends outside pi's usual atomic writes.
    while (end > 0 && buf[end - 1] !== 0x0a) end -= 1;
    fs.writeFileSync(destPath, buf.subarray(0, end));
    return end;
  } finally {
    fs.closeSync(fd);
  }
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
function writeBuildOutcome(req: DistillRunState, hint: string): void {
  const branchShort = req.branchName.replace(/^distill\//, "");
  const ts = isoNow();
  const outcomePath = path.join(
    req.errorDir,
    `${ts}-${process.pid}-${branchShort}.outcome`,
  );
  const tmp = `${outcomePath}.tmp`;
  try {
    fs.mkdirSync(req.errorDir, { recursive: true });
    fs.writeFileSync(tmp, `failed:${BUILD_FAILURE_CLASS}\n${hint}\n`);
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
      `${isoNow()} failed:${BUILD_FAILURE_CLASS} branch=${req.branchName} dangling=none (build never completed)\n`,
    );
  } catch {
    // best-effort
  }
}

function failBuild(
  stateFile: string,
  req: DistillRunState,
  step: string,
  err: unknown,
): never {
  // Roll back the partial workspace. A failed build holds no user work:
  // the session writes it copied still exist byte-for-byte in the shared
  // vault checkout (copy-only contract), so deletion loses nothing.
  try {
    cleanupDistillWorkspace(req.vault, {
      worktreePath: req.worktreePath,
      branchName: req.branchName,
    });
  } catch {
    // best-effort — the sweep reclaims what a failed rollback leaves.
  }
  const message = err instanceof Error ? err.message : String(err);
  writeBuildErrorLog(req, err, step);
  writeBuildOutcome(
    req,
    `The distill workspace could not be built (step: ${step}). See the error log alongside this outcome; the next distill retries from scratch. Detail: ${message.slice(0, 300)}`,
  );
  try {
    transitionRunState(stateFile, {
      state: "failed",
      terminalClass: `failed:${BUILD_FAILURE_CLASS}`,
      failureReason: `${step}: ${message.slice(0, 300)}`,
      finishedAt: isoNow(),
    });
  } catch {
    // best-effort — the sweep's dead-pid recovery covers a missing write.
  }
  process.exit(1);
}

/** Build phase: everything the pre-#173 parent did synchronously. */
function build(stateFile: string): void {
  const req = readRunState(stateFile);
  if (!req) {
    console.error(`create-workspace: cannot read run-state file ${stateFile}`);
    process.exit(2);
  }
  if (req.state !== "queued" && req.state !== "building") {
    console.error(
      `create-workspace: refusing to build a request in state '${req.state}' (expected queued)`,
    );
    process.exit(2);
  }
  const wrapperPidEnv = Number.parseInt(
    process.env.NAPKIN_DISTILL_WRAPPER_PID ?? "",
    10,
  );
  const wrapperPid =
    Number.isFinite(wrapperPidEnv) && wrapperPidEnv > 0
      ? wrapperPidEnv
      : process.pid;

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
    failBuild(stateFile, req, "state-transition", err);
  }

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
      copySessionPrefix(req.sessionFile, req.snapshotBytes, prefixPath);

      // Touched-files extraction — moved out of pi by the decision; the
      // prefix copy parses exactly the entries the parent decided on.
      let touched: string[] = [];
      try {
        const sm = SessionManager.open(prefixPath);
        touched = Array.from(getSessionTouchedFiles(sm));
      } catch {
        // Advisory: overlap detection already treats extraction as
        // best-effort; the build continues with an empty set, which only
        // means direct session writes are not pre-copied this run.
      }

      const ws = createDistillWorkspace(
        req.vault,
        req.sessionFile,
        req.parentCwd,
        {
          forkSourceFile: prefixPath,
          branchName: req.branchName,
          pid: wrapperPid,
          worktreeFactory: createWorkspaceWorktreeForDistill,
        },
      );

      if (touched.length > 0) {
        copySessionWritesToWorktree({
          vaultPath: req.vault,
          worktreePath: ws.worktreePath,
          parentCwd: req.parentCwd,
          touchedFiles: touched,
          sessionLabel: req.parentSessionId
            ? req.parentSessionId.slice(0, 8)
            : "unknown",
        });
      }

      const defaultBranch = detectDefaultBranch(req.vault);
      const prompt = buildDistillPrompt({
        worktreePath: ws.worktreePath,
        vaultPath: req.vault,
        branchName: req.branchName,
        defaultBranch,
      });
      fs.writeFileSync(
        path.join(ws.worktreePath, DISTILL_SUBDIR, "prompt.txt"),
        prompt,
      );

      transitionRunState(stateFile, {
        state: "running",
        runningAt: isoNow(),
        ...(ws.startSha ? { startSha: ws.startSha } : {}),
        defaultBranch,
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
    failBuild(stateFile, req, "workspace-build", err);
  }
}

/** Emit shell-quoted assignments the wrapper evals in --request mode. */
function emitEnv(stateFile: string): void {
  const req = readRunState(stateFile);
  if (!req) {
    console.error(`create-workspace: cannot read run-state file ${stateFile}`);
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
export { build, copySessionPrefix, createWorkspaceWorktreeForDistill, emitEnv };
