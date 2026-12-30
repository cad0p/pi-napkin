/**
 * The ops pipeline end to end (issue #176): the wrapper in --request mode,
 * a real build helper, the real napkin land, a bare origin, and a stub pi
 * standing in for the child. The stub does what the ops prompt asks (or
 * fails to), and the assertions read the vault, origin and the cache root,
 * never the stub's word.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { withNapkinOnPath } from "./_test-helpers";
import { ensureVaultReadyForDistill } from "./auto-setup";
import {
  KEPT_CONFLICT_SCRATCH_MS,
  KEPT_FOR_CONFLICT_MARKER,
  readRunState,
  resolveCacheRoot,
  resolveDistillErrorDir,
  runStatePath,
  spawnDistillInWorktree,
  sweepStaleWorktrees,
} from "./distill-workspace";
import { resolvePreviousDistill } from "./ops-run";
import { DISTILL_WRAPPER_SCRIPT } from "./scripts-paths";

function git(args: string[]): string {
  const r = spawnSync("git", args, { encoding: "utf-8" });
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (rc ${r.status}): ${r.stderr || r.stdout}`,
    );
  }
  return r.stdout.trim();
}

function makeNoopSpawnFn(): typeof spawn {
  return (() => {
    const emitter = new EventEmitter() as EventEmitter & {
      unref: () => void;
      pid: number;
    };
    emitter.unref = () => {};
    emitter.pid = 12345;
    return emitter;
  }) as unknown as typeof spawn;
}

function lastEntryId(sessionFile: string): string {
  const ids = fs
    .readFileSync(sessionFile, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type?: string; id?: string })
    .filter((e) => e.type !== "session" && typeof e.id === "string")
    .map((e) => e.id as string);
  return ids[ids.length - 1];
}

describe("ops pipeline end to end (#176)", () => {
  let root: string;
  let vault: string;
  let origin: string;
  let sessionDir: string;
  let sessionFile: string;
  let stub: string;
  let probe: string;
  let savedXdg: string | undefined;
  let napkinPath: { restore: () => void } | null = null;

  beforeEach(() => {
    napkinPath = withNapkinOnPath();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-e2e-"));
    savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(root, "cache");

    vault = path.join(root, "vault");
    fs.mkdirSync(vault);
    git(["-C", vault, "init", "-q", "-b", "main"]);
    git(["-C", vault, "config", "commit.gpgsign", "false"]);
    git(["-C", vault, "config", "user.name", "t"]);
    git(["-C", vault, "config", "user.email", "t@example.com"]);
    fs.mkdirSync(path.join(vault, NAPKIN_MARKER));
    fs.writeFileSync(
      path.join(vault, NAPKIN_MARKER, "config.json"),
      JSON.stringify({ vault: { root: ".." }, distill: { enabled: true } }),
    );
    fs.mkdirSync(path.join(vault, "notes"));
    fs.writeFileSync(
      path.join(vault, "notes", "x.md"),
      "# x\n\n## Log\n\n- one\n",
    );
    git(["-C", vault, "add", "-A"]);
    git(["-C", vault, "commit", "-q", "-m", "seed"]);
    // A vault that has distilled before: the health check's scaffold
    // (managed .gitignore block, git config) is already committed, so the
    // run's own check finds nothing to add.
    ensureVaultReadyForDistill(
      { contentPath: vault, configPath: path.join(vault, NAPKIN_MARKER) },
      "full",
    );
    origin = path.join(root, "origin.git");
    git(["init", "-q", "--bare", "-b", "main", origin]);
    git(["-C", vault, "remote", "add", "origin", origin]);
    git(["-C", vault, "push", "-q", "-u", "origin", "main"]);

    sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir);
    const sm = SessionManager.create(root, sessionDir);
    sm.appendMessage({ role: "user", content: "hello" });
    sm.appendMessage({ role: "assistant", content: "hi" });
    sessionFile = sm.getSessionFile() as string;

    stub = path.join(root, "pi-stub.sh");
    probe = path.join(root, "probe.env");
  });

  afterEach(() => {
    napkinPath?.restore();
    napkinPath = null;
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** The stub child: records its environment, then runs `body`. */
  function writeStub(body: string): void {
    fs.writeFileSync(
      stub,
      [
        "#!/usr/bin/env bash",
        "set -u",
        `env | grep '^NAPKIN_DISTILL_' | sort > ${JSON.stringify(probe)}`,
        'S="$NAPKIN_DISTILL_SCRATCH"',
        body,
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
  }

  function runDistill(
    over: { parentSessionName?: string; models?: string } = {},
  ): {
    status: number | null;
    outcome: string;
    runId: string;
    worktreePath: string;
    errorDir: string;
  } {
    const result = spawnDistillInWorktree({
      vault,
      sessionFile,
      parentCwd: root,
      maxDurationSecs: 120,
      pipeline: "ops",
      // Production always names the boundary; the ops helper now refuses a
      // record without one (adversarial F5).
      throughEntryId: lastEntryId(sessionFile),
      spawnFn: makeNoopSpawnFn(),
      ...(over.parentSessionName
        ? { parentSessionName: over.parentSessionName }
        : {}),
      ...(over.models ? { models: over.models } : {}),
    });
    const cacheRoot = resolveCacheRoot(vault);
    const stateFile = runStatePath(cacheRoot, result.workspace.branchName);
    const errorDir = resolveDistillErrorDir(vault);
    const r = spawnSync(
      "bash",
      [
        DISTILL_WRAPPER_SCRIPT,
        "--request",
        stateFile,
        errorDir,
        cacheRoot,
        vault,
      ],
      {
        cwd: root,
        encoding: "utf-8",
        timeout: 120_000,
        env: {
          ...process.env,
          NAPKIN_DISTILL_NODE: process.execPath,
          NAPKIN_DISTILL_PI_BIN: stub,
        },
      },
    );
    const runId = result.workspace.branchName.slice("distill/".length);
    const outcomeFile = fs
      .readdirSync(errorDir)
      .find((name) => name.endsWith(`-${runId}.outcome`));
    const outcome = outcomeFile
      ? fs.readFileSync(path.join(errorDir, outcomeFile), "utf-8")
      : "";
    expect(readRunState(stateFile)?.pipeline).toBe("ops");
    return {
      status: r.status,
      outcome,
      runId,
      worktreePath: result.workspace.worktreePath,
      errorDir,
    };
  }

  function expectNoWorkspaceLeft(worktreePath: string): void {
    expect(fs.existsSync(worktreePath)).toBe(false);
    expect(git(["-C", vault, "worktree", "list", "--porcelain"])).not.toContain(
      "distill/",
    );
    expect(git(["-C", vault, "branch", "--list", "distill/*"])).toBe("");
  }

  test("the child lands its ops: two commits on origin with both trailers, checkout clean at the tip", () => {
    // Another session's uncommitted write: commit (a) carries it.
    fs.writeFileSync(path.join(vault, "notes", "other.md"), "# other\n");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(vault, "notes", "other.md"), past, past);
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"e2e capture","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- two"}]}
EOF
napkin land --ops "$S/ops.json" --run "$NAPKIN_DISTILL_RUN" --label stub >/dev/null`);

    const run = runDistill();
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("merged-content");

    const tip = git(["--git-dir", origin, "rev-parse", "main"]);
    expect(git(["--git-dir", origin, "log", "-1", "--format=%s", "main"])).toBe(
      "distill: e2e capture",
    );
    const body = git(["--git-dir", origin, "log", "-1", "--format=%B", "main"]);
    expect(body).toContain(`Distill-Run: ${run.runId}`);
    expect(body).toContain(`Distill-Through: ${lastEntryId(sessionFile)}`);
    expect(
      git(["--git-dir", origin, "log", "-1", "--format=%s", "main~1"]),
    ).toMatch(/^autocommit: 1 file written by session/);
    expect(git(["--git-dir", origin, "show", "main:notes/x.md"])).toContain(
      "- two",
    );

    // The checkout is fast-forwarded and clean.
    expect(git(["-C", vault, "rev-parse", "HEAD"])).toBe(tip);
    expect(git(["-C", vault, "status", "--porcelain"])).toBe("");
    expectNoWorkspaceLeft(run.worktreePath);

    // The child ran in ops mode: scratch named, no worktree, run pinned.
    const env = fs.readFileSync(probe, "utf-8");
    expect(env).toContain(`NAPKIN_DISTILL_SCRATCH=${run.worktreePath}\n`);
    expect(env).toContain(`NAPKIN_DISTILL_RUN=${run.runId}\n`);
    expect(env).toContain(
      `NAPKIN_DISTILL_THROUGH=${lastEntryId(sessionFile)}\n`,
    );
    expect(env).not.toContain("NAPKIN_DISTILL_WORKTREE=");
    expect(env).not.toContain("NAPKIN_DISTILL_BRANCH=");
  }, 120_000);

  test("a vault reached through a symlink lands (macOS /var -> /private/var)", () => {
    // napkin land compares the vault path with git's physical top level; a
    // symlinked path gave it a bogus prefix and every op missed its note.
    const link = `${root}-link`;
    fs.symlinkSync(root, link);
    try {
      vault = path.join(link, "vault");
      writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"through a symlink","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- via link"}]}
EOF`);
      const run = runDistill();
      expect(run.outcome.split("\n")[0]).toBe("merged-content");
      expect(run.status).toBe(0);
      expect(git(["--git-dir", origin, "show", "main:notes/x.md"])).toContain(
        "- via link",
      );
    } finally {
      fs.rmSync(link, { force: true });
    }
  }, 120_000);

  test("ops written but not landed: the wrapper's final land lands them", () => {
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"left for the wrapper","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- wrapper landed this"}]}
EOF`);
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("merged-content");
    const body = git(["--git-dir", origin, "log", "-1", "--format=%B", "main"]);
    expect(body).toContain("distill: left for the wrapper");
    expect(body).toContain(`Distill-Run: ${run.runId}`);
    expectNoWorkspaceLeft(run.worktreePath);
  }, 120_000);

  test("nothing to capture on a clean checkout: no-content, nothing pushed", () => {
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    writeStub(":");
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("no-content");
    expect(git(["--git-dir", origin, "rev-parse", "main"])).toBe(before);
    expectNoWorkspaceLeft(run.worktreePath);
  }, 120_000);

  test("a conflict the child leaves unresolved fails as land-conflict, keeps the scratch, and the hint's command resumes it (#179 A2)", () => {
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"stale anchor","ops":[{"op":"replace","path":"notes/x.md","old":"- gone","new":"- new"}]}
EOF
napkin land --ops "$S/ops.json" --run "$NAPKIN_DISTILL_RUN" >/dev/null 2>&1 || true`);
    const run = runDistill();
    expect(run.status).toBe(1);
    const [cls, hint] = run.outcome.split("\n");
    expect(cls).toBe("failed:land-conflict");
    expect(git(["--git-dir", origin, "rev-parse", "main"])).toBe(before);
    const kept = fs
      .readdirSync(run.errorDir)
      .find((name) => name.endsWith(`-${run.runId}.ops.json`));
    expect(kept).toBeDefined();
    expect(
      fs.readFileSync(path.join(run.errorDir, kept as string), "utf-8"),
    ).toContain("stale anchor");

    // The scratch stays for --continue: the ops file and the marker, not
    // the session fork; no worktree or branch exists.
    const internal = path.join(run.worktreePath, NAPKIN_MARKER, "distill");
    expect(fs.existsSync(path.join(run.worktreePath, "ops.json"))).toBe(true);
    expect(fs.existsSync(path.join(internal, "kept-for-conflict"))).toBe(true);
    expect(fs.existsSync(path.join(internal, "session.jsonl"))).toBe(false);
    expect(git(["-C", vault, "worktree", "list", "--porcelain"])).not.toContain(
      "distill/",
    );

    // Fix the op as the hint says, then run the printed command verbatim.
    const marker = "Then run: ";
    // An ops conflict: the hint names the ops file, not a conflicts dir.
    expect(hint).toContain("Fix the op land named in");
    expect(hint).toContain(marker);
    const command = hint.slice(hint.indexOf(marker) + marker.length);
    expect(command).toContain("--continue");
    fs.writeFileSync(
      path.join(run.worktreePath, "ops.json"),
      JSON.stringify({
        version: 1,
        summary: "fixed anchor",
        ops: [
          { op: "replace", path: "notes/x.md", old: "- one", new: "- uno" },
        ],
      }),
    );
    const resumed = spawnSync("bash", ["-c", command], {
      cwd: root,
      encoding: "utf-8",
    });
    expect(resumed.status, resumed.stderr + resumed.stdout).toBe(0);
    expect(resumed.stdout).toMatch(/^landed [0-9a-f]{7,64}$/m);
    const body = git(["--git-dir", origin, "log", "-1", "--format=%B", "main"]);
    expect(body).toContain(`Distill-Run: ${run.runId}`);
    expect(git(["--git-dir", origin, "show", "main:notes/x.md"])).toContain(
      "- uno",
    );
  }, 120_000);

  test("a carry-only land (empty ops) is the run's content, not no-content (#179 F1)", () => {
    fs.writeFileSync(path.join(vault, "notes", "session.md"), "# session\n");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(vault, "notes", "session.md"), past, past);
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    // The prompt passes the session's label (the first 8 characters of its
    // id); the wrapper recognises the carry by it.
    const header = JSON.parse(
      fs.readFileSync(sessionFile, "utf-8").split("\n")[0],
    ) as { id: string };
    const label = header.id.slice(0, 8);
    writeStub(`printf '{"version":1,"ops":[]}' > "$S/ops.json"
napkin land --ops "$S/ops.json" --run "$NAPKIN_DISTILL_RUN" --label ${label} >/dev/null`);
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(git(["--git-dir", origin, "rev-parse", "main"])).not.toBe(before);
    expect(
      git(["--git-dir", origin, "log", "-1", "--format=%s", "main"]),
    ).toMatch(/^autocommit: 1 file written by session /);
    expect(run.outcome.split("\n")[0]).toBe("merged-content");
    expectNoWorkspaceLeft(run.worktreePath);
  }, 120_000);

  test("an earlier run's autocommit the checkout is behind is not this run's carry (#179 round-2 R1)", () => {
    const header = JSON.parse(
      fs.readFileSync(sessionFile, "utf-8").split("\n")[0],
    ) as { id: string };
    const label = header.id.slice(0, 8);
    // Another clone lands the same session's earlier carry; this checkout
    // has not fetched it yet, so its HEAD (startSha) is behind origin.
    const other = path.join(root, "other");
    git(["clone", "-q", origin, other]);
    git(["-C", other, "config", "commit.gpgsign", "false"]);
    git(["-C", other, "config", "user.name", "t"]);
    git(["-C", other, "config", "user.email", "t@example.com"]);
    fs.writeFileSync(path.join(other, "notes", "earlier.md"), "# earlier\n");
    git(["-C", other, "add", "-A"]);
    git([
      "-C",
      other,
      "commit",
      "-q",
      "-m",
      `autocommit: 1 file written by session ${label}`,
    ]);
    git(["-C", other, "push", "-q", "origin", "main"]);
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    writeStub(":");
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(git(["--git-dir", origin, "rev-parse", "main"])).toBe(before);
    expect(run.outcome.split("\n")[0]).toBe("no-content");
  }, 120_000);

  test("the child runs with its label pinned in the environment (#179 round-2 R1)", () => {
    writeStub(":");
    runDistill();
    const header = JSON.parse(
      fs.readFileSync(sessionFile, "utf-8").split("\n")[0],
    ) as { id: string };
    expect(fs.readFileSync(probe, "utf-8")).toContain(
      `NAPKIN_DISTILL_LABEL=${header.id.slice(0, 8)}`,
    );
  }, 120_000);

  test("a local commit origin lacks is pushed before the run, so the checkout ends at the tip", () => {
    fs.writeFileSync(path.join(vault, "notes", "local.md"), "# local\n");
    git(["-C", vault, "add", "notes/local.md"]);
    git(["-C", vault, "commit", "-q", "-m", "local only"]);
    const local = git(["-C", vault, "rev-parse", "HEAD"]);
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"after local","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- after"}]}
EOF`);
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("merged-content");
    const tip = git(["--git-dir", origin, "rev-parse", "main"]);
    expect(
      spawnSync("git", [
        "--git-dir",
        origin,
        "merge-base",
        "--is-ancestor",
        local,
        tip,
      ]).status,
    ).toBe(0);
    expect(git(["-C", vault, "rev-parse", "HEAD"])).toBe(tip);
  }, 120_000);

  // ---- r3 §9 Q5 (b): the per-vault cap and single-flight ---------------

  /** A synthetic contender in the vault's cache root (another live run). */
  function writeBlocker(args: {
    name: string;
    state?: "waiting" | "building" | "running" | "finished" | "failed";
    pid?: number;
    queuedAt?: number;
    session?: string;
  }): string {
    const cacheRoot = resolveCacheRoot(vault);
    fs.mkdirSync(cacheRoot, { recursive: true });
    const file = path.join(cacheRoot, `${args.name}.request.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        state: args.state ?? "running",
        branchName: `distill/${args.name}`,
        vault,
        configPath: path.join(vault, NAPKIN_MARKER),
        errorDir: resolveDistillErrorDir(vault),
        worktreePath: path.join(cacheRoot, args.name),
        sessionForkPath: path.join(cacheRoot, args.name, "session.jsonl"),
        sessionFile,
        snapshotBytes: 10,
        parentCwd: root,
        maxDurationSecs: 120,
        cacheRoot,
        queuedAt: new Date(args.queuedAt ?? Date.now() - 1000).toISOString(),
        spawnedByPid: process.pid,
        ...(typeof args.pid === "number" ? { wrapperPid: args.pid } : {}),
        ...(args.session ? { parentSessionId: args.session } : {}),
      }),
    );
    return file;
  }

  /** Start a real wrapper run in the background (async, so tests can watch). */
  function startRun(
    opts: {
      throughEntryId?: string;
      maxParallel?: number;
      extraEnv?: Record<string, string>;
    } = {},
  ): {
    child: ReturnType<typeof spawn>;
    done: Promise<{ status: number | null; outcome: string }>;
    stateFile: string;
    runId: string;
    worktreePath: string;
    errorDir: string;
    branchName: string;
  } {
    const result = spawnDistillInWorktree({
      vault,
      sessionFile,
      parentCwd: root,
      maxDurationSecs: 120,
      pipeline: "ops",
      spawnFn: makeNoopSpawnFn(),
      throughEntryId: opts.throughEntryId ?? lastEntryId(sessionFile),
      ...(opts.maxParallel !== undefined
        ? { maxParallel: opts.maxParallel }
        : {}),
    });
    const cacheRoot = resolveCacheRoot(vault);
    const stateFile = runStatePath(cacheRoot, result.workspace.branchName);
    const errorDir = resolveDistillErrorDir(vault);
    const runId = result.workspace.branchName.slice("distill/".length);
    const child = spawn(
      "bash",
      [
        DISTILL_WRAPPER_SCRIPT,
        "--request",
        stateFile,
        errorDir,
        cacheRoot,
        vault,
      ],
      {
        cwd: root,
        stdio: "ignore",
        env: {
          ...process.env,
          NAPKIN_DISTILL_NODE: process.execPath,
          NAPKIN_DISTILL_PI_BIN: stub,
          NAPKIN_DISTILL_QUEUE_POLL_MS: "50",
          ...(opts.extraEnv ?? {}),
        },
      },
    );
    const done = new Promise<{ status: number | null; outcome: string }>(
      (resolve) => {
        child.once("exit", (status) => {
          const outcomeFile = fs
            .readdirSync(errorDir)
            .find((name) => name.endsWith(`-${runId}.outcome`));
          resolve({
            status,
            outcome: outcomeFile
              ? fs.readFileSync(path.join(errorDir, outcomeFile), "utf-8")
              : "",
          });
        });
      },
    );
    return {
      child,
      done,
      stateFile,
      runId,
      worktreePath: result.workspace.worktreePath,
      errorDir,
      branchName: result.workspace.branchName,
    };
  }

  /** Poll until the run-state satisfies `check` (or time out). */
  async function waitForState(
    stateFile: string,
    check: (state: NonNullable<ReturnType<typeof readRunState>>) => boolean,
    timeoutMs = 30_000,
  ): Promise<NonNullable<ReturnType<typeof readRunState>>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = readRunState(stateFile);
      if (state && check(state)) return state;
      if (Date.now() > deadline) {
        throw new Error(
          `run-state never matched; last: ${JSON.stringify(state)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Append the claim the owning pi writes for a run. */
  function appendClaim(runId: string, throughEntryId: string): void {
    SessionManager.open(sessionFile).appendCustomEntry("napkin-distill-claim", {
      runId,
      throughEntryId,
    });
  }

  test("runs past the cap wait as 'waiting' and start when a slot frees", async () => {
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"after the queue","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- queued then ran"}]}
EOF`);
    const first = writeBlocker({ name: "aaaaaa-1700000101", pid: process.pid });
    writeBlocker({ name: "bbbbbb-1700000102", pid: process.pid });
    const run = startRun({ maxParallel: 2 });

    // Two live holders, cap 2: this run waits, visibly, before building.
    const waiting = await waitForState(
      run.stateFile,
      (state) =>
        state.state === "waiting" && typeof state.waitingAt === "string",
    );
    expect(waiting.waitingAt).toBeTruthy();
    expect(fs.existsSync(run.worktreePath)).toBe(false);

    // A slot frees: the waiting run builds, runs and lands.
    fs.writeFileSync(
      first,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(first, "utf-8")),
        state: "finished",
      }),
    );
    const { status, outcome } = await run.done;
    expect(status).toBe(0);
    expect(outcome.split("\n")[0]).toBe("merged-content");
    const finalState = readRunState(run.stateFile);
    expect(finalState?.waitingAt).toBeTruthy();
    expect(finalState?.throughEntryId).toBe(lastEntryId(sessionFile));
    expect(git(["--git-dir", origin, "show", "main:notes/x.md"])).toContain(
      "- queued then ran",
    );
    expectNoWorkspaceLeft(run.worktreePath);
  }, 120_000);

  test("a crashed holder's slot is reclaimed instead of wedging the queue", async () => {
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"after a crash","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- after a crash"}]}
EOF`);
    // A run that died: state says running, no pid is alive. With cap 1 this
    // would time out if the dead record still held a slot.
    writeBlocker({
      name: "cccccc-1700000103",
      state: "running",
      pid: 999_999_999,
    });
    const run = startRun({
      maxParallel: 1,
      extraEnv: { NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS: "10" },
    });
    const { status, outcome } = await run.done;
    expect(status).toBe(0);
    expect(outcome.split("\n")[0]).toBe("merged-content");
  }, 120_000);

  test("a queue wait past the bound fails as failed:queue-timeout", async () => {
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    writeStub(":");
    writeBlocker({ name: "dddddd-1700000104", pid: process.pid });
    const run = startRun({
      maxParallel: 1,
      extraEnv: { NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS: "1" },
    });
    const { status, outcome } = await run.done;
    expect(status).toBe(1);
    const [cls, hint] = outcome.split("\n");
    expect(cls).toBe("failed:queue-timeout");
    expect(hint).toContain("dddddd-1700000104");
    expect(git(["--git-dir", origin, "rev-parse", "main"])).toBe(before);
    expect(readRunState(run.stateFile)?.state).toBe("failed");
    expect(fs.existsSync(run.worktreePath)).toBe(false);
  }, 120_000);

  test("a same-session second run waits, then starts after the first run's boundary", async () => {
    // The first run sleeps in its stub so the second is guaranteed to be
    // queued behind it (single-flight, same session file).
    writeStub(`sleep 2
cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"first of the pair","ops":[{"op":"append","path":"notes/x.md","heading":"Log","text":"- first of the pair"}]}
EOF
napkin land --ops "$S/ops.json" --run "$NAPKIN_DISTILL_RUN" --label stub >/dev/null
`);
    const throughEntryId = lastEntryId(sessionFile);
    const first = startRun({ maxParallel: 4, throughEntryId });
    appendClaim(first.runId, throughEntryId);
    const second = startRun({ maxParallel: 4, throughEntryId });
    appendClaim(second.runId, throughEntryId);

    const firstResult = await first.done;
    expect(firstResult.outcome.split("\n")[0]).toBe("merged-content");
    const firstCommit = git(["--git-dir", origin, "rev-parse", "main"]);
    expect(
      git(["--git-dir", origin, "log", "-1", "--format=%B", "main"]),
    ).toContain("Distill-Run: " + first.runId);

    const secondResult = await second.done;
    expect(secondResult.status).toBe(0);
    expect(secondResult.outcome.split("\n")[0]).toBe("no-content");
    const secondState = readRunState(second.stateFile);
    expect(secondState?.waitingAt).toBeTruthy();
    // The range starts after the first run's landed boundary, read from the
    // vault after the wait — not from the 2-second-stale decision time.
    expect(secondState?.previousDistill?.commit).toBe(firstCommit);
    expect(secondState?.previousDistill?.through).toBe(throughEntryId);
  }, 120_000);

  test("a crashed child lands nothing and fails loudly", () => {
    const before = git(["--git-dir", origin, "rev-parse", "main"]);
    writeStub(`cat > "$S/ops.json" <<'EOF'
{"version":1,"summary":"half done","ops":[{"op":"append","path":"notes/x.md","text":"- half"}]}
EOF
exit 3`);
    const run = runDistill();
    expect(run.status).toBe(1);
    expect(run.outcome.split("\n")[0]).toBe("failed:agent-exit-nonzero");
    expect(git(["--git-dir", origin, "rev-parse", "main"])).toBe(before);
    expectNoWorkspaceLeft(run.worktreePath);
  }, 120_000);

  test("the prompt names the previous boundary by timestamp and the user message (#195)", () => {
    /** Append one pi-shaped message entry; returns its id. */
    function appendMessage(
      role: "user" | "assistant",
      content: string,
      at: string,
    ): string {
      const id = randomBytes(4).toString("hex");
      fs.appendFileSync(
        sessionFile,
        `${JSON.stringify({
          type: "message",
          id,
          parentId: lastEntryId(sessionFile),
          timestamp: at,
          message: { role, content },
        })}\n`,
      );
      return id;
    }

    // A first turn lands; a second turn is what the next run covers. The
    // trial's runs grepped the session file for the boundary entry id it
    // named — pi renders ids nowhere, so the prompt now names the boundary
    // by its timestamp and the user message it follows.
    appendMessage(
      "user",
      "second task: fix the distill boundary",
      "2026-09-01T10:00:00.000Z",
    );
    const previousBoundary = appendMessage(
      "assistant",
      "boundary work done",
      "2026-09-01T10:05:00.000Z",
    );
    appendMessage("user", "third task", "2026-09-01T10:10:00.000Z");
    const through = appendMessage(
      "assistant",
      "third task in progress",
      "2026-09-01T10:11:00.000Z",
    );
    git([
      "-C",
      vault,
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      `distill: earlier capture\n\nDistill-Run: earlier-1700000001\nDistill-Through: ${previousBoundary}`,
    ]);
    git(["-C", vault, "push", "-q", "origin", "main"]);

    const argvDump = path.join(root, "argv.txt");
    writeStub(`printf '%s\\n' "$@" > ${JSON.stringify(argvDump)}`);
    const run = runDistill();
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("no-content");

    const argv = fs.readFileSync(argvDump, "utf-8");
    expect(argv).toContain(`up to and including session entry \`${through}\``);
    expect(argv).toContain(
      `through entry \`${previousBoundary}\`, at 2026-09-01T10:05:00.000Z, right after the user message that starts \u201csecond task: fix the distill boundary\u201d`,
    );
    expect(argv).toContain(
      "Session entry ids never appear in the conversation text above",
    );
    expect(argv).not.toContain(
      "not part of this conversation's current branch",
    );
    expect(argv).not.toContain("{{");
    // #223: an unnamed parent passes no --name, exactly as before.
    expect(argv).not.toContain("--name");
  }, 120_000);

  test("a named parent's child is spawned with --name <parent>-distill (#223)", () => {
    // The whole production chain: the parent writes the child's name into
    // the run-state, the helper emits it (DISTILL_SESSION_NAME), the wrapper
    // turns it into `pi --name`. The stub is the only observer of the child
    // argv, so the assertion reads what pi would actually be handed.
    const argvDump = path.join(root, "argv.txt");
    writeStub(`printf '%s\\n' "$@" > ${JSON.stringify(argvDump)}`);

    const run = runDistill({ parentSessionName: "tenant-day-mode" });
    expect(run.status).toBe(0);
    expect(run.outcome.split("\n")[0]).toBe("no-content");

    const argv = fs.readFileSync(argvDump, "utf-8").split("\n");
    const at = argv.indexOf("--name");
    expect(at).toBeGreaterThan(-1);
    expect(argv[at + 1]).toBe("tenant-day-mode-distill");
    // Same invocation as the session it renames; the prompt still rides -p.
    expect(argv).toContain("--session");
    expect(argv).toContain("-p");
    expect(argv.filter((a) => a === "--name")).toHaveLength(1);
    expect(argv).not.toContain("--models");
  }, 120_000);

  test("the chat's own model list reaches the child as --models", () => {
    const argvDump = path.join(root, "argv.txt");
    writeStub(`printf '%s\\n' "$@" > ${JSON.stringify(argvDump)}`);

    expect(runDistill({ models: "one/m,two/m:high" }).status).toBe(0);

    const argv = fs.readFileSync(argvDump, "utf-8").split("\n");
    expect(argv[argv.indexOf("--models") + 1]).toBe("one/m,two/m:high");
  }, 120_000);

  test("a child whose accounts all failed says which", () => {
    const failed = JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        provider: "one",
        stopReason: "error",
        errorMessage: "402 Insufficient credits",
      },
    });
    // $2 is the session the child was given: --session comes first.
    writeStub(`printf '%s\\n' '${failed}' >> "$2"
exit 1`);
    const run = runDistill();
    expect(run.outcome.split("\n")[0]).toBe("failed:agent-exit-nonzero");
    expect(run.outcome).toContain("one is out of credit. ");
  }, 120_000);
});

describe("sweep of ops scratch dirs (#179 review A2, F5, F6)", () => {
  let root: string;
  let vault: string;
  let savedXdg: string | undefined;
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-sweep-"));
    savedXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = path.join(root, "cache");
    vault = path.join(root, "vault");
    fs.mkdirSync(vault);
    git(["-C", vault, "init", "-q", "-b", "main"]);
    fs.mkdirSync(path.join(vault, NAPKIN_MARKER));
    fs.writeFileSync(
      path.join(vault, NAPKIN_MARKER, "config.json"),
      JSON.stringify({ vault: { root: ".." } }),
    );
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedXdg;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A scratch dir aged `ageMs`, optionally kept for a conflict. */
  function scratch(name: string, ageMs: number, keptAgeMs?: number): string {
    const dir = path.join(resolveCacheRoot(vault), name);
    const internal = path.join(dir, NAPKIN_MARKER, "distill");
    fs.mkdirSync(internal, { recursive: true });
    fs.writeFileSync(path.join(dir, "ops.json"), "{}");
    if (keptAgeMs !== undefined) {
      const marker = path.join(internal, KEPT_FOR_CONFLICT_MARKER);
      fs.writeFileSync(marker, "x");
      const t = new Date(Date.now() - keptAgeMs);
      fs.utimesSync(marker, t, t);
    }
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(dir, t, t);
    return dir;
  }

  test("an old dead scratch is reclaimed and counted; a dry run reports it without deleting", () => {
    const dir = scratch("abcdef-1700000001", 2 * HOUR);
    const dry = sweepStaleWorktrees(
      { contentPath: vault, configPath: path.join(vault, NAPKIN_MARKER) },
      { dryRun: true },
    );
    expect(dry.removedPaths).toContain(dir);
    expect(fs.existsSync(dir)).toBe(true);
    const real = sweepStaleWorktrees({
      contentPath: vault,
      configPath: path.join(vault, NAPKIN_MARKER),
    });
    expect(real.removedPaths).toContain(dir);
    expect(fs.existsSync(dir)).toBe(false);
  });

  test("a scratch kept for a conflict survives the kept window, then goes", () => {
    const fresh = scratch("abcdef-1700000002", 2 * HOUR, 2 * HOUR);
    const stale = scratch(
      "abcdef-1700000003",
      KEPT_CONFLICT_SCRATCH_MS + HOUR,
      KEPT_CONFLICT_SCRATCH_MS + HOUR,
    );
    sweepStaleWorktrees({
      contentPath: vault,
      configPath: path.join(vault, NAPKIN_MARKER),
    });
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });

  /** A non-terminal run-state for `name` with dead pids. */
  function deadRunState(
    name: string,
    dir: string,
    runningAt: number,
    maxDurationSecs: number,
    wrapperPid = 999_999_999,
  ): void {
    fs.writeFileSync(
      path.join(resolveCacheRoot(vault), `${name}.request.json`),
      JSON.stringify({
        version: 1,
        state: "running",
        branchName: `distill/${name}`,
        worktreePath: dir,
        wrapperPid,
        queuedAt: new Date(runningAt).toISOString(),
        runningAt: new Date(runningAt).toISOString(),
        maxDurationSecs,
      }),
    );
  }

  const sweep = () =>
    sweepStaleWorktrees({
      contentPath: vault,
      configPath: path.join(vault, NAPKIN_MARKER),
    });

  test("a run-state from the future or with a huge budget pins nothing (#179 round-2 R2)", () => {
    const future = scratch("abcdef-1700000005", 2 * HOUR);
    deadRunState(
      "abcdef-1700000005",
      future,
      Date.now() + 365 * 24 * HOUR,
      600,
    );
    const huge = scratch("abcdef-1700000006", 2 * HOUR);
    deadRunState("abcdef-1700000006", huge, Date.now() - 2 * HOUR, 1e12);
    // Past a day the one-day clamp has run out for the huge budget too.
    const old = scratch("abcdef-1700000007", 30 * HOUR);
    deadRunState("abcdef-1700000007", old, Date.now() - 30 * HOUR, 1e12);
    sweep();
    expect(fs.existsSync(future)).toBe(false);
    expect(fs.existsSync(old)).toBe(false);
    // Two hours into a (clamped) one-day budget is still in budget.
    expect(fs.existsSync(huge)).toBe(true);
  });

  test("an expired conflict marker still yields to a live pid; a symlinked marker pins nothing (#179 round-2 R3)", () => {
    const live = scratch(
      "abcdef-1700000008",
      KEPT_CONFLICT_SCRATCH_MS + HOUR,
      KEPT_CONFLICT_SCRATCH_MS + HOUR,
    );
    deadRunState(
      "abcdef-1700000008",
      live,
      Date.now() - 30 * HOUR,
      600,
      process.pid,
    );
    const linked = scratch("abcdef-1700000009", 2 * HOUR);
    const target = path.join(root, "elsewhere");
    fs.writeFileSync(target, "x");
    fs.symlinkSync(
      target,
      path.join(linked, NAPKIN_MARKER, "distill", KEPT_FOR_CONFLICT_MARKER),
    );
    const t = new Date(Date.now() - 2 * HOUR);
    fs.utimesSync(linked, t, t);
    sweep();
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(linked)).toBe(false);
  });

  test("a non-terminal run still inside its budget keeps its scratch though every pid is dead", () => {
    const name = "abcdef-1700000004";
    const dir = scratch(name, 2 * HOUR);
    fs.writeFileSync(
      path.join(resolveCacheRoot(vault), `${name}.request.json`),
      JSON.stringify({
        version: 1,
        state: "running",
        branchName: `distill/${name}`,
        worktreePath: dir,
        wrapperPid: 999_999_999,
        queuedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
        runningAt: new Date(Date.now() - 2 * HOUR).toISOString(),
        maxDurationSecs: 4 * 3600,
      }),
    );
    sweepStaleWorktrees({
      contentPath: vault,
      configPath: path.join(vault, NAPKIN_MARKER),
    });
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe("resolvePreviousDistill prefers the claim's boundary (round 2, R2-F4)", () => {
  const commit = "a".repeat(40);
  const branchIds = new Set(["m1", "m2", "m9"]);
  const confirmedRun = new Map([["run-1", { commit, through: "m9" }]]);

  test("the claim's own boundary wins over the commit's trailer pairing", () => {
    // Both markers are on the branch, so only the claim-vs-trailer choice
    // decides: deriving the range from the trailer would start past m9 and
    // skip real content (adversarial F6).
    const resolved = resolvePreviousDistill({
      trailers: { byRunId: confirmedRun },
      claims: [{ entryId: "c1", runId: "run-1", throughEntryId: "m2" }],
      branchIds,
    });
    expect(resolved.previous).toEqual({ commit, through: "m2" });
    expect(resolved.confirmedClaim?.runId).toBe("run-1");
  });

  test("a claim copied out of a fork falls back to the confirmed trailer", () => {
    // The claim's boundary is not on THIS branch (copied from a fork), so
    // the commit's own Distill-Through is the only usable pairing.
    const resolved = resolvePreviousDistill({
      trailers: { byRunId: confirmedRun },
      claims: [{ entryId: "c1", runId: "run-1", throughEntryId: "gone" }],
      branchIds,
    });
    expect(resolved.previous).toEqual({ commit, through: "m9" });
  });

  test("with no confirmed claim the newest Distill-Through on the branch wins", () => {
    const resolved = resolvePreviousDistill({
      trailers: {
        byRunId: new Map(),
        byThrough: { commit, through: "m1" },
      },
      claims: [{ entryId: "c1", runId: "run-1", throughEntryId: "m2" }],
      branchIds,
    });
    expect(resolved).toEqual({ previous: { commit, through: "m1" } });
  });
});
