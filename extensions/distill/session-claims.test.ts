import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { evaluateSessionClaimSkip, readClaimRunOutcome } from "./index";
import {
  type ClaimSourceEntry,
  DISTILL_CLAIM_CUSTOM_TYPE,
  DISTILL_SESSION_STATE_CUSTOM_TYPE,
  distillClaimData,
  evaluateBranchClaimSkip,
  evaluateClaimSkip,
  isNapkinOwnEntry,
  parseDistillClaim,
  resolveConfirmedClaim,
  scanBranchClaims,
} from "./session-claims";

/** A custom claim entry. */
function claim(
  id: string,
  parentId: string | null,
  runId: string,
  throughEntryId: string,
  data?: unknown,
): ClaimSourceEntry {
  return {
    type: "custom",
    id,
    parentId,
    customType: DISTILL_CLAIM_CUSTOM_TYPE,
    data: data ?? distillClaimData(runId, throughEntryId),
  };
}

function message(id: string, parentId: string | null): ClaimSourceEntry {
  return { type: "message", id, parentId };
}

describe("claim parsing (r3 §9 Q6 (e))", () => {
  test("a well-formed claim carries the run id and the boundary", () => {
    expect(
      parseDistillClaim(claim("c1", "m2", "abcdef-1700000001", "m2")),
    ).toEqual({
      entryId: "c1",
      runId: "abcdef-1700000001",
      throughEntryId: "m2",
    });
  });

  test("malformed data is ignored, not coerced", () => {
    expect(
      parseDistillClaim(claim("c1", "m2", "has space", "m2")),
    ).toBeUndefined();
    expect(parseDistillClaim(claim("c1", "m2", "ok", ""))).toBeUndefined();
    expect(
      parseDistillClaim(claim("c1", "m2", "ok", "m2", {})),
    ).toBeUndefined();
    expect(
      parseDistillClaim(claim("c1", "m2", "ok", "m2", "not an object")),
    ).toBeUndefined();
    // A different custom type is not a claim.
    expect(
      parseDistillClaim({
        type: "custom",
        id: "c1",
        parentId: "m2",
        customType: "something-else",
        data: { runId: "ok", throughEntryId: "m2" },
      }),
    ).toBeUndefined();
  });

  test("pi-napkin's own entries are never content", () => {
    expect(isNapkinOwnEntry(claim("c1", null, "r", "x"))).toBe(true);
    expect(
      isNapkinOwnEntry({
        type: "custom",
        id: "s1",
        parentId: null,
        customType: DISTILL_SESSION_STATE_CUSTOM_TYPE,
      }),
    ).toBe(true);
    expect(
      isNapkinOwnEntry({
        type: "custom_message",
        id: "o1",
        parentId: null,
        customType: "napkin-distill-overlap",
      }),
    ).toBe(true);
    expect(
      isNapkinOwnEntry({
        type: "custom_message",
        id: "o1",
        parentId: null,
        customType: "some-other-extension",
      }),
    ).toBe(false);
    expect(isNapkinOwnEntry(message("m1", null))).toBe(false);
  });
});

describe("branch walk over claims", () => {
  test("a linear branch reports the claims in root → leaf order", () => {
    const entries = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      message("m2", "c1"),
      claim("c2", "m2", "run-2", "m2"),
    ];
    const scan = scanBranchClaims(entries, "c2");
    expect(scan.leafId).toBe("c2");
    expect(scan.branch.map((e) => e.id)).toEqual(["m1", "c1", "m2", "c2"]);
    expect(scan.claims.map((c) => c.runId)).toEqual(["run-1", "run-2"]);
    expect(scan.lastClaim?.runId).toBe("run-2");
  });

  test("a rewound-away claim never counts: the walk follows the leaf", () => {
    // m2 was rewound: a new branch m2' hangs off m1 and the claim sits on
    // the abandoned c1 → m2 tail.
    const entries = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      message("m2", "c1"),
      message("m2b", "m1"),
    ];
    const scan = scanBranchClaims(entries, "m2b");
    expect(scan.branch.map((e) => e.id)).toEqual(["m1", "m2b"]);
    expect(scan.claims).toEqual([]);
    expect(evaluateClaimSkip(scan)).toEqual({
      skip: false,
      reason: "no-claim",
    });
  });

  test("a fork's copied claim counts only when the branch reaches it", () => {
    // The fork copied m1 + c1 (same ids) and continued with m2.
    const onBranch = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      message("m2", "c1"),
    ];
    expect(scanBranchClaims(onBranch, "m2").claims).toHaveLength(1);

    // The fork's leaf continues from the pre-claim entry: the claim is in
    // the file but not on the branch.
    const offBranch = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      message("m2", "m1"),
    ];
    expect(scanBranchClaims(offBranch, "m2").claims).toEqual([]);
  });

  test("an empty session and a missing leaf are not crashes", () => {
    expect(scanBranchClaims([], null).claims).toEqual([]);
    expect(scanBranchClaims([message("m1", null)], "missing").branch).toEqual(
      [],
    );
  });

  test("a cyclic parent chain terminates", () => {
    const entries = [message("a", "b"), message("b", "a")];
    const scan = scanBranchClaims(entries, "a");
    expect(scan.branch.map((e) => e.id)).toEqual(["b", "a"]);
  });
});

describe("the parent's skip rule", () => {
  const base = [message("m1", null), claim("c1", "m1", "run-1", "m1")];

  test("skip when only pi-napkin's own entries follow the claim", () => {
    const entries = [
      ...base,
      {
        type: "custom",
        id: "s1",
        parentId: "c1",
        customType: DISTILL_SESSION_STATE_CUSTOM_TYPE,
      },
      claim("c2", "s1", "run-2", "c1"),
    ];
    const decision = evaluateClaimSkip(scanBranchClaims(entries, "c2"));
    expect(decision.skip).toBe(true);
    expect(decision.reason).toBe("no-new-content");
    expect(decision.lastClaim?.runId).toBe("run-2");
  });

  test("do not skip when a message landed after the claim", () => {
    const entries = [...base, message("m2", "c1")];
    const decision = evaluateClaimSkip(scanBranchClaims(entries, "m2"));
    expect(decision.skip).toBe(false);
    expect(decision.reason).toBe("new-content");
  });

  test("no claim at all means no skip (first run of a session)", () => {
    const decision = evaluateClaimSkip(
      scanBranchClaims([message("m1", null)], "m1"),
    );
    expect(decision.skip).toBe(false);
    expect(decision.reason).toBe("no-claim");
  });

  test("a boundary placed after the claim does not skip (functional F3)", () => {
    // Hand-edited data: the boundary names a later entry, which would hide
    // the real user message in between.
    const entries = [
      message("e1", null),
      claim("c1", "e1", "run-1", "e3"),
      message("e2", "c1"),
      message("e3", "e2"),
    ];
    const decision = evaluateClaimSkip(scanBranchClaims(entries, "e3"));
    expect(decision.skip).toBe(false);
    expect(decision.reason).toBe("claim-boundary-missing");
  });

  test("the single-pass branch form agrees with the scanned form", () => {
    const entries = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      message("m2", "c1"),
    ];
    expect(evaluateBranchClaimSkip(entries)).toEqual(
      evaluateClaimSkip(scanBranchClaims(entries, "m2")),
    );
  });

  test("napkin-context's overview is an own entry, not content (functional F4)", () => {
    const entries = [
      message("m1", null),
      claim("c1", "m1", "run-1", "m1"),
      {
        type: "custom_message",
        id: "o1",
        parentId: "c1",
        customType: "napkin-context",
      },
    ];
    expect(evaluateClaimSkip(scanBranchClaims(entries, "o1")).skip).toBe(true);
  });

  test("a claim naming a boundary that is not on the branch does not skip", () => {
    // Hand-edited or foreign claim: throughEntryId is nowhere in the walk.
    const entries = [
      message("m1", null),
      claim("c1", "m1", "run-1", "elsewhere"),
      message("m2", "c1"),
    ];
    const decision = evaluateClaimSkip(scanBranchClaims(entries, "m2"));
    expect(decision.skip).toBe(false);
    expect(decision.reason).toBe("claim-boundary-missing");
  });
});

describe("against pi's real session manager", () => {
  let root: string;
  let sm: SessionManager;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claims-session-"));
    sm = SessionManager.create(root, root);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("unchanged after the claim: skip; a new message: no skip", () => {
    const m1 = sm.appendMessage({ role: "user", content: "one" });
    sm.appendCustomEntry(
      DISTILL_CLAIM_CUSTOM_TYPE,
      distillClaimData("run-1", m1),
    );
    expect(evaluateSessionClaimSkip(sm)).toEqual({
      skip: true,
      reason: "no-new-content",
    });

    sm.appendMessage({ role: "assistant", content: "two" });
    expect(evaluateSessionClaimSkip(sm).skip).toBe(false);
    expect(evaluateSessionClaimSkip(sm).reason).toBe("new-content");
  });

  test("a rewind before the claim leaves no claim on the branch", () => {
    const m1 = sm.appendMessage({ role: "user", content: "one" });
    const m2 = sm.appendMessage({ role: "assistant", content: "two" });
    sm.appendCustomEntry(
      DISTILL_CLAIM_CUSTOM_TYPE,
      distillClaimData("run-1", m2),
    );
    expect(evaluateSessionClaimSkip(sm).skip).toBe(true);

    // Rewind to m1: the claim sat on the abandoned tail.
    sm.branch(m1);
    expect(evaluateSessionClaimSkip(sm).reason).toBe("no-claim");

    // A new branch that gets its own claim skips again.
    const m3 = sm.appendMessage({ role: "user", content: "three" });
    sm.appendCustomEntry(
      DISTILL_CLAIM_CUSTOM_TYPE,
      distillClaimData("run-2", m3),
    );
    expect(evaluateSessionClaimSkip(sm).skip).toBe(true);
  });

  test("a fork inherits the claim until it appends its own content", () => {
    sm.appendMessage({ role: "user", content: "one" });
    // An assistant message flushes the file (pi writes nothing before the
    // first assistant turn), so the fork has a source to copy.
    const m2 = sm.appendMessage({ role: "assistant", content: "two" });
    sm.appendCustomEntry(
      DISTILL_CLAIM_CUSTOM_TYPE,
      distillClaimData("run-1", m2),
    );
    const forkDir = fs.mkdtempSync(path.join(os.tmpdir(), "claims-fork-"));
    try {
      const fork = SessionManager.forkFrom(
        sm.getSessionFile() as string,
        root,
        forkDir,
      );
      expect(evaluateSessionClaimSkip(fork).skip).toBe(true);
      fork.appendMessage({ role: "user", content: "fork only" });
      expect(evaluateSessionClaimSkip(fork).skip).toBe(false);
    } finally {
      fs.rmSync(forkDir, { recursive: true, force: true });
    }
  });

  test("the decision is memory-only: no getEntries, no file read", () => {
    const handled = {
      getLeafId: () => "c1",
      getBranch: () => [message("m1", null), claim("c1", "m1", "run-1", "m1")],
      getEntries: () => {
        throw new Error("the claim path must not parse the whole session");
      },
    };
    expect(evaluateSessionClaimSkip(handled).skip).toBe(true);
  });
});

describe("the claim's run outcome gates the skip (adversarial F1)", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claims-outcome-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  /**
   * A full, structurally valid record: the outcome's liveness check reuses
   * `contenderIsLive`, which validates every field the queue reads, so a
   * minimal fixture would read `unknown` for the wrong reason.
   */
  function writeRun(
    runId: string,
    state: string,
    terminalClass?: string,
    extra: Record<string, unknown> = {},
  ): void {
    fs.writeFileSync(
      path.join(root, `${runId}.request.json`),
      JSON.stringify({
        version: 1,
        state,
        branchName: `distill/${runId}`,
        worktreePath: path.join(root, runId),
        cacheRoot: root,
        maxDurationSecs: 600,
        queuedAt: new Date().toISOString(),
        ...(terminalClass ? { terminalClass } : {}),
        ...extra,
      }),
    );
  }

  const runId = "abcdef-1700000001";
  const sm = {
    getBranch: () => [message("m1", null), claim("c1", "m1", runId, "m1")],
  };
  const read = (id: string) => readClaimRunOutcome(root, id);

  test("a failed run does not suppress the retry", () => {
    writeRun(runId, "failed", "failed:queue-timeout");
    expect(read(runId)).toBe("failed");
    expect(evaluateSessionClaimSkip(sm, read)).toEqual({
      skip: false,
      reason: "claim-run-failed",
    });
  });

  test("a finished run with a failure class also retries", () => {
    writeRun(runId, "finished", "failed:land-error");
    expect(read(runId)).toBe("failed");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(false);
  });

  test("no-content skips: the range was read and there was nothing", () => {
    writeRun(runId, "finished", "no-content");
    expect(read(runId)).toBe("succeeded");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(true);
  });

  test("a merged run skips", () => {
    writeRun(runId, "finished", "merged-content");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(true);
  });

  test("an in-flight run skips; the single-flight queue serializes it", () => {
    writeRun(runId, "running", undefined, { wrapperPid: process.pid });
    expect(read(runId)).toBe("in-flight");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(true);
  });

  test("a just-spawned queued record still skips while its wrapper starts", () => {
    // No pid is recorded yet at spawn; the queue's start grace covers it,
    // and the claim's verdict reuses that rule rather than a second one.
    writeRun(runId, "queued");
    expect(read(runId)).toBe("in-flight");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(true);
  });

  test("a 30-day-old running record with a dead pid never suppresses (round 2, R2-F1)", () => {
    writeRun(runId, "running", undefined, {
      queuedAt: new Date(Date.now() - 30 * DAY_MS).toISOString(),
      wrapperPid: 999_999_999,
    });
    expect(read(runId)).toBe("unknown");
    expect(evaluateSessionClaimSkip(sm, read)).toEqual({
      skip: false,
      reason: "claim-run-unknown",
    });
  });

  test("a 30-day-old running record with a recycled live pid never suppresses (round 2, R2-F1)", () => {
    // The sweep keeps a record whose pid is alive, and pids restart after a
    // reboot: only the 24 h decay + lifetime bound can release the skip.
    writeRun(runId, "running", undefined, {
      queuedAt: new Date(Date.now() - 30 * DAY_MS).toISOString(),
      wrapperPid: process.pid,
    });
    expect(read(runId)).toBe("unknown");
    expect(evaluateSessionClaimSkip(sm, read).skip).toBe(false);
  });

  test("a running record with no live pid is not in flight", () => {
    writeRun(runId, "running", undefined, { wrapperPid: 999_999_999 });
    expect(read(runId)).toBe("unknown");
  });

  test("a missing record (crashed, refused, GC'd) never suppresses", () => {
    expect(read(runId)).toBe("unknown");
    expect(evaluateSessionClaimSkip(sm, read)).toEqual({
      skip: false,
      reason: "claim-run-unknown",
    });
  });
});

describe("range resolution from claims (unconfirmed fallback)", () => {
  const claims = [
    { entryId: "c1", runId: "run-1", throughEntryId: "m1" },
    { entryId: "c2", runId: "run-2", throughEntryId: "m2" },
    { entryId: "c3", runId: "run-3", throughEntryId: "m3" },
  ];

  test("the newest confirmed claim wins", () => {
    const resolved = resolveConfirmedClaim(claims, (runId) =>
      runId === "run-1" || runId === "run-2"
        ? { commit: "a".repeat(40), through: `${runId}-through` }
        : undefined,
    );
    expect(resolved?.claim.runId).toBe("run-2");
  });

  test("an unconfirmed claim (no-content, failed) falls back to the previous one", () => {
    // run-3 is the newest claim and has no commit: its range is re-read.
    const resolved = resolveConfirmedClaim(claims, (runId) =>
      runId === "run-1" ? { commit: "a".repeat(40), through: "m1" } : undefined,
    );
    expect(resolved?.claim.runId).toBe("run-1");
    expect(resolved?.through).toBe("m1");
  });

  test("no confirmed claim resolves to nothing, so the vault scan decides", () => {
    expect(resolveConfirmedClaim(claims, () => undefined)).toBeUndefined();
  });
});
