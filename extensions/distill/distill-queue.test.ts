import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  contenderIsLive,
  contenderLifetimeMs,
  DEFAULT_MAX_PARALLEL,
  describeBlockers,
  evaluateQueue,
  isQueueContender,
  isTerminal,
  listQueue,
  QUEUE_LAND_BUDGET_SECS,
  type QueueContender,
  queueTimeoutMs,
  resolveMaxParallel,
  sessionKey,
  waitForQueueSlot,
} from "./distill-queue";
import {
  type DistillRunState,
  RUNSTATE_LIVE_PID_MAX_AGE_MS,
} from "./distill-workspace";

// Relative to the test run: the liveness rules are age-bounded, so a fixed
// epoch in the past would (correctly) read as an expired record.
const QUEUED_AT = Date.now();
const NOW = QUEUED_AT + 5_000;

/** A branch suffix the run-state validator accepts, derived from a label. */
function suffix(label: string): string {
  return `${createHash("sha1").update(label).digest("hex").slice(0, 8)}-1700000000`;
}

/** A run-state with everything the queue reads, valid by construction. */
function state(
  name: string,
  overrides: Partial<DistillRunState> = {},
): DistillRunState {
  const branch = `distill/${suffix(name)}`;
  return {
    version: 1,
    state: "running",
    vault: "/vault",
    configPath: "/vault/.napkin",
    errorDir: "/vault/.napkin/distill/errors",
    branchName: branch,
    worktreePath: path.join("/cache", suffix(name)),
    sessionForkPath: path.join(
      "/cache",
      suffix(name),
      ".napkin/distill/session.jsonl",
    ),
    sessionFile: `/sessions/${name}.jsonl`,
    snapshotBytes: 100,
    parentCwd: "/work",
    maxDurationSecs: 600,
    cacheRoot: "/cache",
    queuedAt: new Date(QUEUED_AT).toISOString(),
    spawnedByPid: 424242,
    ...overrides,
  };
}

function contender(
  name: string,
  overrides: Partial<DistillRunState> = {},
  queuedAtMs = QUEUED_AT,
): QueueContender {
  const runState = state(name, {
    queuedAt: new Date(queuedAtMs).toISOString(),
    ...overrides,
  });
  // Keep worktreePath consistent even when the caller overrode cacheRoot.
  if (overrides.cacheRoot && !overrides.worktreePath) {
    runState.worktreePath = path.join(
      overrides.cacheRoot,
      runState.branchName.slice("distill/".length),
    );
  }
  return {
    statePath: `/cache/${runState.branchName.slice("distill/".length)}.request.json`,
    state: runState,
    queuedAtMs,
  };
}

const branchOf = (name: string): string => `distill/${suffix(name)}`;

describe("distill.maxParallel resolution", () => {
  test("defaults to 4 and clamps into [1, 64]", () => {
    expect(resolveMaxParallel(undefined)).toBe(DEFAULT_MAX_PARALLEL);
    expect(DEFAULT_MAX_PARALLEL).toBe(4);
    expect(resolveMaxParallel("not a number")).toBe(4);
    expect(resolveMaxParallel(0)).toBe(1);
    expect(resolveMaxParallel(-3)).toBe(1);
    expect(resolveMaxParallel(8)).toBe(8);
    expect(resolveMaxParallel("6")).toBe(6);
    expect(resolveMaxParallel(10_000)).toBe(64);
  });

  test("the wait bound follows the agent budget", () => {
    expect(queueTimeoutMs(600)).toBe((600 + 180) * 1000);
    expect(queueTimeoutMs(Number.NaN)).toBe((600 + 180) * 1000);
    // A run may wait, then run, then land: the lifetime covers all three.
    expect(contenderLifetimeMs(600)).toBe(
      (600 + 180 + 600 + QUEUE_LAND_BUDGET_SECS + 120) * 1000,
    );
  });

  test("a maximally waiting run still lands inside its lifetime (round 2, R2-F3)", () => {
    // The worst legal run: it waits the whole queue bound (budget + 180 s),
    // runs its whole agent budget, then builds and lands. Its record must
    // still contend through the land, or a 5th run is admitted while four
    // still run.
    const budget = 600;
    const lifetime = contenderLifetimeMs(budget);
    const worstWaitPlusAgent = queueTimeoutMs(budget) + budget * 1000;
    expect(lifetime).toBeGreaterThan(
      worstWaitPlusAgent + QUEUE_LAND_BUDGET_SECS * 1000,
    );
    expect(QUEUE_LAND_BUDGET_SECS).toBeGreaterThanOrEqual(600);
  });
});

describe("a contender must be structurally sound", () => {
  test("valid records pass; forged or truncated ones do not", () => {
    expect(isQueueContender(state("ok"))).toBe(true);
    expect(
      isQueueContender(state("bad-state", { state: "zombie" as never })),
    ).toBe(false);
    expect(
      isQueueContender(state("bad-branch", { branchName: "distill/nope" })),
    ).toBe(false);
    expect(
      isQueueContender(state("bad-queued", { queuedAt: "not a date" })),
    ).toBe(false);
    expect(isQueueContender(state("bad-budget", { maxDurationSecs: 0 }))).toBe(
      false,
    );
    expect(
      isQueueContender(state("bad-root", { cacheRoot: "relative/cache" })),
    ).toBe(false);
    expect(
      isQueueContender(state("bad-path", { worktreePath: "/elsewhere" })),
    ).toBe(false);
  });
});

describe("the queue decision", () => {
  test("a slot is free while fewer than maxParallel runs hold one", () => {
    const contenders = [
      contender("aaa", { state: "running", wrapperPid: process.pid }),
      contender("bbb", { state: "running", wrapperPid: process.pid }),
      contender("ccc", { state: "building", wrapperPid: process.pid }),
    ];
    const mine = contender("ddd", { state: "waiting" }, QUEUED_AT + 500);
    const verdict = evaluateQueue({
      contenders: [...contenders, mine],
      mine,
      maxParallel: 4,
      now: NOW,
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.slotHolders).toHaveLength(3);
  });

  test("the fifth run waits, and starts when a slot frees", () => {
    const holders = Array.from({ length: 4 }, (_, i) =>
      contender(
        `r${i}`,
        { state: "running", wrapperPid: process.pid },
        QUEUED_AT + i,
      ),
    );
    const mine = contender("fifth", { state: "waiting" }, QUEUED_AT + 900);
    const blocked = evaluateQueue({
      contenders: [...holders, mine],
      mine,
      maxParallel: 4,
      now: NOW,
    });
    expect(blocked.ready).toBe(false);
    expect(blocked.slotHolders).toHaveLength(4);

    const finished = {
      ...holders[0],
      state: { ...holders[0].state, state: "finished" as const },
    };
    const freed = evaluateQueue({
      contenders: [finished, ...holders.slice(1), mine],
      mine,
      maxParallel: 4,
      now: NOW,
    });
    expect(freed.ready).toBe(true);
  });

  test("FIFO: an older waiting run reserves the slot a newer one wants", () => {
    const older = contender(
      "older",
      { state: "waiting", wrapperPid: process.pid },
      QUEUED_AT + 100,
    );
    const newer = contender(
      "newer",
      { state: "waiting", wrapperPid: process.pid },
      QUEUED_AT + 200,
    );
    const blocked = evaluateQueue({
      contenders: [older, newer],
      mine: newer,
      maxParallel: 1,
      now: NOW,
    });
    expect(blocked.ahead.map((c) => c.state.branchName)).toEqual([
      branchOf("older"),
    ]);
    expect(blocked.ready).toBe(false);

    const done = {
      ...older,
      state: { ...older.state, state: "finished" as const },
    };
    expect(
      evaluateQueue({
        contenders: [done, newer],
        mine: newer,
        maxParallel: 1,
        now: NOW,
      }).ready,
    ).toBe(true);
  });

  test("a same-session pair reserves one slot, not two, so another session proceeds", () => {
    const a1 = contender("a1", {
      state: "running",
      wrapperPid: process.pid,
      parentSessionId: "A",
    });
    const a2 = contender(
      "a2",
      { state: "waiting", parentSessionId: "A", wrapperPid: process.pid },
      QUEUED_AT + 100,
    );
    const b = contender(
      "b",
      { state: "waiting", parentSessionId: "B", wrapperPid: process.pid },
      QUEUED_AT + 200,
    );
    expect(
      evaluateQueue({
        contenders: [a1, a2, b],
        mine: b,
        maxParallel: 2,
        now: NOW,
      }).ready,
    ).toBe(true);
    expect(
      evaluateQueue({
        contenders: [a1, a2, b],
        mine: b,
        maxParallel: 1,
        now: NOW,
      }).ready,
    ).toBe(false);
    expect(
      evaluateQueue({
        contenders: [a1, a2, b],
        mine: a2,
        maxParallel: 4,
        now: NOW,
      }).ready,
    ).toBe(false);
  });

  test("a crashed holder holds no slot: a dead pid never wedges the queue", () => {
    const dead = contender("dead", {
      state: "running",
      wrapperPid: 999_999_999,
      buildPid: 999_999_998,
    });
    const mine = contender("mine", { state: "waiting" }, QUEUED_AT + 500);
    expect(contenderIsLive(dead, NOW)).toBe(false);
    const verdict = evaluateQueue({
      contenders: [dead, mine],
      mine,
      maxParallel: 1,
      now: NOW,
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.slotHolders).toEqual([]);
  });

  test("a recycled live pid past the record's lifetime holds nothing (adversarial A)", () => {
    // The review's repro: four records with THIS process's pid, 30 days old.
    // A pid-only check made them hold every slot forever.
    const recycled = Array.from({ length: 4 }, (_, i) =>
      contender(
        `h${i}`,
        { state: "running", wrapperPid: process.pid },
        QUEUED_AT - 30 * 24 * 60 * 60 * 1000,
      ),
    );
    const mine = contender("mine", { state: "waiting" }, QUEUED_AT);
    expect(contenderIsLive(recycled[0], NOW)).toBe(false);
    const verdict = evaluateQueue({
      contenders: [...recycled, mine],
      mine,
      maxParallel: 4,
      now: NOW,
    });
    expect(verdict.ready).toBe(true);
    expect(verdict.slotHolders).toEqual([]);
  });

  test("pid evidence decays at the sweep's 24 h bound even inside the lifetime", () => {
    const longBudget = contender(
      "long",
      { state: "running", wrapperPid: process.pid, maxDurationSecs: 24 * 3600 },
      QUEUED_AT - RUNSTATE_LIVE_PID_MAX_AGE_MS - 1000,
    );
    expect(contenderIsLive(longBudget, NOW)).toBe(false);
  });

  test("a queued record is bounded by its own queuedAt, not its mtime (adversarial B)", () => {
    // A refresh loop that keeps the file mtime fresh must not resurrect a
    // request whose wrapper never started.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "distill-queue-b-"));
    try {
      const name = "bbbbbb-1700000999";
      const file = path.join(root, `${name}.request.json`);
      const record = state("queued-b", {
        state: "queued",
        cacheRoot: root,
        worktreePath: path.join(root, name),
        branchName: `distill/${name}`,
        queuedAt: new Date(NOW - 10 * 60 * 1000).toISOString(),
      });
      fs.writeFileSync(file, JSON.stringify(record));
      const queued: QueueContender = {
        statePath: file,
        state: record,
        queuedAtMs: Date.parse(record.queuedAt),
      };
      // Fresh mtime (just written), old queuedAt: past the start grace.
      expect(contenderIsLive(queued, NOW)).toBe(false);

      // A genuinely fresh queued request is live for the wrapper's start.
      const fresh = { ...record, queuedAt: new Date(NOW - 1000).toISOString() };
      const freshContender: QueueContender = {
        statePath: file,
        state: fresh,
        queuedAtMs: Date.parse(fresh.queuedAt),
      };
      expect(contenderIsLive(freshContender, NOW)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("sessionKey prefers the session id and falls back to the file", () => {
    expect(sessionKey(state("a", { parentSessionId: "sid" }))).toBe(
      "session:sid",
    );
    expect(sessionKey(state("a"))).toBe("file:/sessions/a.jsonl");
  });

  test("terminal states are never contenders", () => {
    expect(isTerminal(state("a", { state: "finished" }))).toBe(true);
    expect(isTerminal(state("a", { state: "failed" }))).toBe(true);
    expect(isTerminal(state("a", { state: "waiting" }))).toBe(false);
  });

  test("the blocker hint names at most three runs (functional F9)", () => {
    const holders = Array.from({ length: 5 }, (_, i) =>
      contender(
        `hint${i}`,
        { state: "running", wrapperPid: process.pid },
        QUEUED_AT + i,
      ),
    );
    const mine = contender("hint-mine", { state: "waiting" }, QUEUED_AT + 100);
    const verdict = evaluateQueue({
      contenders: [...holders, mine],
      mine,
      maxParallel: 1,
      now: NOW,
    });
    const hint = describeBlockers(verdict);
    expect(hint).toContain("and 2 more");
    expect(hint.length).toBeLessThan(300);
  });
});

describe("the queue over the real cache root", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "distill-queue-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeState(
    name: string,
    overrides: Partial<DistillRunState> = {},
    ageMs = 0,
  ): string {
    const branch = `distill/${suffix(name)}`;
    const file = path.join(root, `${suffix(name)}.request.json`);
    fs.writeFileSync(
      file,
      JSON.stringify(
        state(name, {
          ...overrides,
          branchName: branch,
          cacheRoot: root,
          worktreePath: path.join(root, suffix(name)),
        }),
      ),
    );
    if (ageMs > 0) {
      const t = new Date(Date.now() - ageMs);
      fs.utimesSync(file, t, t);
    }
    return file;
  }

  test("listQueue reads every fresh request and skips junk", () => {
    writeState("a", { state: "finished" });
    writeState("b");
    fs.writeFileSync(path.join(root, "junk.request.json"), "{not json");
    fs.writeFileSync(path.join(root, "valid-shape.json"), "{}");
    const queue = listQueue(root);
    expect(queue.map((c) => c.state.branchName).sort()).toEqual([
      branchOf("a"),
      branchOf("b"),
    ]);
  });

  test("listQueue stops parsing records past the pid decay (adversarial C)", () => {
    writeState("old", {}, RUNSTATE_LIVE_PID_MAX_AGE_MS + 60_000);
    writeState("fresh");
    const queue = listQueue(root);
    expect(queue.map((c) => c.state.branchName)).toEqual([branchOf("fresh")]);
  });

  test("4000 records stay cheap: one stat each, fresh records only (adversarial C)", () => {
    for (let i = 0; i < 4000; i++) {
      const name = `bulk${i}`;
      const branch = `distill/${suffix(name)}`;
      fs.writeFileSync(
        path.join(root, `${suffix(name)}.request.json`),
        JSON.stringify(
          state(name, {
            state: "finished",
            branchName: branch,
            cacheRoot: root,
            worktreePath: path.join(root, suffix(name)),
          }),
        ),
      );
    }
    const started = performance.now();
    const queue = listQueue(root);
    const elapsed = performance.now() - started;
    expect(queue).toHaveLength(4000);
    // Cold pass parses every fresh record (~30 ms here, the review measured
    // 38 ms for a parse-only scan); the per-wait cache then re-stats only
    // (~10 ms measured).
    expect(elapsed).toBeLessThan(500);

    const cache = new Map();
    expect(listQueue(root, Date.now(), cache)).toHaveLength(4000);
    const cachedStarted = performance.now();
    expect(listQueue(root, Date.now(), cache)).toHaveLength(4000);
    expect(performance.now() - cachedStarted).toBeLessThan(500);
  });

  test("waitForQueueSlot returns once a predecessor becomes terminal", () => {
    const blocker = writeState("blocker", {
      state: "running",
      wrapperPid: process.pid,
    });
    const mine = writeState("mine", {
      state: "waiting",
      queuedAt: new Date(Date.now() + 1000).toISOString(),
    });
    let clock = Date.now();
    let polls = 0;
    const result = waitForQueueSlot({
      cacheRoot: root,
      statePath: mine,
      maxParallel: 1,
      timeoutMs: 10_000,
      pollMs: 10,
      now: () => clock,
      sleep: () => {
        clock += 10;
        polls += 1;
        if (polls === 3) {
          const parsed = JSON.parse(fs.readFileSync(blocker, "utf-8"));
          fs.writeFileSync(
            blocker,
            JSON.stringify({ ...parsed, state: "finished" }),
          );
        }
      },
    });
    expect(result.ready).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  test("waitForQueueSlot times out and names the blockers", () => {
    writeState("blocker", { state: "running", wrapperPid: process.pid });
    const mine = writeState("mine", {
      state: "waiting",
      queuedAt: new Date(Date.now() + 1000).toISOString(),
    });
    let clock = Date.now();
    const result = waitForQueueSlot({
      cacheRoot: root,
      statePath: mine,
      maxParallel: 1,
      timeoutMs: 100,
      pollMs: 10,
      now: () => clock,
      sleep: () => {
        clock += 10;
      },
    });
    expect(result.ready).toBe(false);
    expect(describeBlockers(result.verdict)).toContain(branchOf("blocker"));
  });

  test("a vanished record does not deadlock the wait", () => {
    const result = waitForQueueSlot({
      cacheRoot: root,
      statePath: path.join(root, "gone.request.json"),
      maxParallel: 1,
      timeoutMs: 100,
      pollMs: 10,
    });
    expect(result.ready).toBe(true);
  });
});
