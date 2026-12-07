import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  contenderIsLive,
  DEFAULT_MAX_PARALLEL,
  describeBlockers,
  evaluateQueue,
  isTerminal,
  listQueue,
  type QueueContender,
  queueTimeoutMs,
  resolveMaxParallel,
  sessionKey,
  waitForQueueSlot,
} from "./distill-queue";
import type { DistillRunState } from "./distill-workspace";

/** A run-state with everything the queue reads. */
function state(
  name: string,
  overrides: Partial<DistillRunState> = {},
): DistillRunState {
  return {
    version: 1,
    state: "running",
    vault: "/vault",
    configPath: "/vault/.napkin",
    errorDir: "/vault/.napkin/distill/errors",
    branchName: `distill/${name}`,
    worktreePath: `/cache/${name}`,
    sessionForkPath: `/cache/${name}/.napkin/distill/session.jsonl`,
    sessionFile: `/sessions/${name}.jsonl`,
    snapshotBytes: 100,
    parentCwd: "/work",
    maxDurationSecs: 600,
    cacheRoot: "/cache",
    queuedAt: new Date(1_700_000_000_000).toISOString(),
    spawnedByPid: 424242,
    ...overrides,
  };
}

function contender(
  name: string,
  overrides: Partial<DistillRunState> = {},
  queuedAtMs = 1_700_000_000_000,
): QueueContender {
  return {
    statePath: `/cache/${name}.request.json`,
    state: state(name, {
      queuedAt: new Date(queuedAtMs).toISOString(),
      ...overrides,
    }),
    queuedAtMs,
  };
}

const NOW = 1_700_000_100_000;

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
  });
});

describe("the queue decision", () => {
  test("a slot is free while fewer than maxParallel runs hold one", () => {
    const contenders = [
      contender("a", { state: "running", wrapperPid: process.pid }),
      contender("b", { state: "running", wrapperPid: process.pid }),
      contender("c", { state: "building", wrapperPid: process.pid }),
    ];
    const mine = contender("d", { state: "waiting" }, 1_700_000_000_500);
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
        1_700_000_000_000 + i,
      ),
    );
    const mine = contender("fifth", { state: "waiting" }, 1_700_000_000_900);
    const blocked = evaluateQueue({
      contenders: [...holders, mine],
      mine,
      maxParallel: 4,
      now: NOW,
    });
    expect(blocked.ready).toBe(false);
    expect(blocked.slotHolders).toHaveLength(4);

    // One holder finishes: the slot frees for the run that was waiting.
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
      1_700_000_000_100,
    );
    const newer = contender(
      "newer",
      { state: "waiting", wrapperPid: process.pid },
      1_700_000_000_200,
    );
    const blocked = evaluateQueue({
      contenders: [older, newer],
      mine: newer,
      maxParallel: 1,
      now: NOW,
    });
    expect(blocked.ahead.map((c) => c.state.branchName)).toEqual([
      older.state.branchName,
    ]);
    expect(blocked.ready).toBe(false);

    // The older run leaves the queue (finished with nothing to do): the
    // newer one is next and starts.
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
    // A1 runs, A2 waits behind A1 (same session), B is a third session.
    const a1 = contender("a1", {
      state: "running",
      wrapperPid: process.pid,
      parentSessionId: "A",
    });
    const a2 = contender(
      "a2",
      { state: "waiting", parentSessionId: "A", wrapperPid: process.pid },
      1_700_000_000_100,
    );
    const b = contender(
      "b",
      { state: "waiting", parentSessionId: "B", wrapperPid: process.pid },
      1_700_000_000_200,
    );
    // cap 2: A1 holds one; A2 is session-blocked and reserves nothing, so
    // B takes the second slot instead of waiting behind A2.
    expect(
      evaluateQueue({
        contenders: [a1, a2, b],
        mine: b,
        maxParallel: 2,
        now: NOW,
      }).ready,
    ).toBe(true);
    // With one slot free, B still waits: A1 occupies it.
    expect(
      evaluateQueue({
        contenders: [a1, a2, b],
        mine: b,
        maxParallel: 1,
        now: NOW,
      }).ready,
    ).toBe(false);
    // A2 waits for A1 regardless of the cap.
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
    const mine = contender("mine", { state: "waiting" }, 1_700_000_000_500);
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

  test("a queued record is live only for the wrapper start grace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "distill-queue-grace-"));
    try {
      const file = path.join(root, "q.request.json");
      fs.writeFileSync(file, JSON.stringify(state("q", { state: "queued" })));
      const queued: QueueContender = {
        statePath: file,
        state: state("q", { state: "queued" }),
        queuedAtMs: NOW,
      };
      expect(contenderIsLive(queued, Date.now())).toBe(true);
      // Older than the 5-minute start grace: the wrapper never started.
      const old = new Date(Date.now() - 10 * 60 * 1000);
      fs.utimesSync(file, old, old);
      expect(contenderIsLive(queued, Date.now())).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a live holder keeps its slot; the same session's live run blocks", () => {
    const live = contender("live", {
      state: "running",
      wrapperPid: process.pid,
      parentSessionId: "session-a",
    });
    const sameSession = contender(
      "same",
      { state: "waiting", parentSessionId: "session-a" },
      1_700_000_000_500,
    );
    const verdict = evaluateQueue({
      contenders: [live, sameSession],
      mine: sameSession,
      maxParallel: 4,
      now: NOW,
    });
    expect(verdict.ready).toBe(false);
    expect(verdict.sessionBlockers).toHaveLength(1);
    expect(describeBlockers(verdict)).toContain("distill/live");

    // A different session is not blocked by it.
    const other = contender(
      "other",
      { state: "waiting", parentSessionId: "session-b" },
      1_700_000_000_600,
    );
    expect(
      evaluateQueue({
        contenders: [live, other],
        mine: other,
        maxParallel: 4,
        now: NOW,
      }).ready,
    ).toBe(true);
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
  ): string {
    const file = path.join(root, `${name}.request.json`);
    fs.writeFileSync(
      file,
      JSON.stringify(
        state(name, {
          cacheRoot: root,
          worktreePath: path.join(root, name),
          ...overrides,
        }),
      ),
    );
    return file;
  }

  test("listQueue reads every request and skips junk", () => {
    writeState("a", { state: "finished" });
    writeState("b");
    fs.writeFileSync(path.join(root, "junk.request.json"), "{not json");
    fs.writeFileSync(path.join(root, "ignore.json"), "{}");
    const queue = listQueue(root);
    expect(queue.map((c) => c.state.branchName).sort()).toEqual([
      "distill/a",
      "distill/b",
    ]);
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
    expect(describeBlockers(result.verdict)).toContain("distill/blocker");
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
