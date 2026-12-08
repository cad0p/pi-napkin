/**
 * The distill progress marker (r3 §9 Q6 (e)): a claim written by the
 * owning pi into the session, confirmed by the vault.
 *
 * A claim is a hidden CustomEntry (`napkin-distill-claim`) holding
 * `{ runId, throughEntryId }`, appended by the pi process that owns the
 * session at spawn time. Only that process may write it: the detached
 * wrapper can finish after pi exited or while another pi holds the
 * session, and pi keeps its entry tree in memory, so an append from
 * outside becomes an orphan branch no branch walk reaches (r3 §5).
 *
 * The vault is the confirmation channel: a run that landed produced a
 * commit with a `Distill-Run: <runId>` trailer. Confirmation is checked
 * only in the detached helper (it already scans trailers); pi's main
 * thread does the cheap part — walk the in-memory branch and decide
 * whether anything new happened since the last claim.
 *
 * This module is dependency-free on purpose: `index.ts` imports it for
 * the claim append and the skip rule, and the build-helper bundle imports
 * it to resolve the range, so neither side pulls pi into the other.
 */

import {
  DISTILL_CLAIM_CUSTOM_TYPE,
  DISTILL_SESSION_STATE_CUSTOM_TYPE,
  NAPKIN_OWN_CUSTOM_TYPES,
} from "../shared/custom-types";

// Re-exported: the distill helper bundle and the extension both import these
// from here, and the canonical strings live in the shared module so
// napkin-context's overview counts as one of ours (functional F4).
export {
  DISTILL_CLAIM_CUSTOM_TYPE,
  DISTILL_SESSION_STATE_CUSTOM_TYPE,
  NAPKIN_OWN_CUSTOM_TYPES,
};

/** Entry ids and run ids travel into git trailers and the prompt. */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/** One claim as it was written into the session. */
export interface DistillClaim {
  /** Entry id of the claim itself. */
  entryId: string;
  /** Run id = the distill branch suffix (`<hex>-<epoch>`). */
  runId: string;
  /** Last entry the run covers; the next range starts after it. */
  throughEntryId: string;
}

/**
 * The subset of a session entry a claim scan needs. Structurally satisfied
 * by pi's `SessionEntry` and by a line parsed out of the session JSONL, so
 * the same code reads the live branch (parent) and the snapshot prefix
 * (helper).
 */
export interface ClaimSourceEntry {
  type: string;
  id: string;
  parentId?: string | null;
  customType?: string;
  data?: unknown;
}

/** Everything a branch walk says about claims. */
export interface BranchClaimScan {
  /** The entry the walk started from; undefined for an empty session. */
  leafId?: string;
  /** Entries on the current branch, root → leaf. */
  branch: ClaimSourceEntry[];
  /** Claims on the current branch, root → leaf order. */
  claims: DistillClaim[];
  /** The newest claim on the branch, when there is one. */
  lastClaim?: DistillClaim;
}

/** Why the skip rule did or did not fire. */
export type ClaimSkipReason =
  | "no-claim"
  | "no-new-content"
  | "new-content"
  | "claim-boundary-missing";

export interface ClaimSkipDecision {
  skip: boolean;
  reason: ClaimSkipReason;
  lastClaim?: DistillClaim;
}

/**
 * Parse a claim out of a custom session entry. Malformed data is ignored
 * (the schema is user-cache adjacent: a hand-edited or foreign entry must
 * never steer a decision).
 */
export function parseDistillClaim(
  entry: ClaimSourceEntry,
): DistillClaim | undefined {
  if (entry.type !== "custom") return undefined;
  if (entry.customType !== DISTILL_CLAIM_CUSTOM_TYPE) return undefined;
  const data = entry.data as
    | { runId?: unknown; throughEntryId?: unknown }
    | undefined;
  if (!data || typeof data !== "object") return undefined;
  const { runId, throughEntryId } = data;
  if (typeof runId !== "string" || !ID_SHAPE.test(runId)) return undefined;
  if (typeof throughEntryId !== "string" || !ID_SHAPE.test(throughEntryId)) {
    return undefined;
  }
  if (!ID_SHAPE.test(entry.id)) return undefined;
  return { entryId: entry.id, runId, throughEntryId };
}

/** The claim data a spawn writes. */
export function distillClaimData(
  runId: string,
  throughEntryId: string,
): { runId: string; throughEntryId: string } {
  return { runId, throughEntryId };
}

/** True for an entry this package wrote: never new content. */
export function isNapkinOwnEntry(entry: ClaimSourceEntry): boolean {
  if (entry.type !== "custom" && entry.type !== "custom_message") {
    return false;
  }
  return (
    typeof entry.customType === "string" &&
    NAPKIN_OWN_CUSTOM_TYPES.has(entry.customType)
  );
}

/**
 * Walk the current branch from `leafId` back through `parentId` and
 * collect the claims on it. Entries on an abandoned branch (the session
 * was rewound) and entries copied into a fork that are not on its branch
 * are, by construction, never visited — which is exactly the Q6 item 3
 * rule.
 */
export function scanBranchClaims(
  entries: readonly ClaimSourceEntry[],
  leafId: string | null | undefined,
): BranchClaimScan {
  const byId = new Map<string, ClaimSourceEntry>();
  for (const entry of entries) {
    if (entry.type === "session") continue;
    if (typeof entry.id !== "string") continue;
    byId.set(entry.id, entry);
  }
  const branch: ClaimSourceEntry[] = [];
  const seen = new Set<string>();
  let cursor = typeof leafId === "string" ? leafId : undefined;
  while (cursor !== undefined && !seen.has(cursor)) {
    const entry = byId.get(cursor);
    if (!entry) break;
    seen.add(cursor);
    branch.push(entry);
    cursor = typeof entry.parentId === "string" ? entry.parentId : undefined;
  }
  branch.reverse();
  const claims: DistillClaim[] = [];
  for (const entry of branch) {
    const claim = parseDistillClaim(entry);
    if (claim) claims.push(claim);
  }
  return {
    ...(branch.length > 0 ? { leafId: branch[branch.length - 1].id } : {}),
    branch,
    claims,
    ...(claims.length > 0 ? { lastClaim: claims[claims.length - 1] } : {}),
  };
}

/**
 * The parent's cheap skip rule (Q6 item 2): with a claim on the current
 * branch, skip the spawn when every entry after its `throughEntryId` is
 * pi-napkin's own.
 *
 * One reverse pass, no Map and no re-walk: the parent already holds the
 * branch array from `getBranch()`, and the shutdown path may not spend more
 * than a few milliseconds here (functional F5). `scanBranchClaims` stays for
 * the prefix side, where the branch has to be reconstructed from `parentId`.
 *
 * The boundary must sit STRICTLY before the claim. The writer always names
 * the claim's parent, so data that places it at or after the claim is
 * malformed; accepting it would hide the real entries in between, and a user
 * message must never be skipped (functional F3).
 */
export function evaluateBranchClaimSkip(
  branch: readonly ClaimSourceEntry[],
): ClaimSkipDecision {
  let claimIndex = -1;
  let lastClaim: DistillClaim | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const claim = parseDistillClaim(branch[i]);
    if (claim) {
      claimIndex = i;
      lastClaim = claim;
      break;
    }
  }
  if (!lastClaim) return { skip: false, reason: "no-claim" };
  const boundaryIndex = branch.findIndex(
    (entry, index) =>
      index < claimIndex && entry.id === lastClaim.throughEntryId,
  );
  if (boundaryIndex < 0) {
    return { skip: false, reason: "claim-boundary-missing", lastClaim };
  }
  for (let i = boundaryIndex + 1; i < branch.length; i++) {
    if (!isNapkinOwnEntry(branch[i])) {
      return { skip: false, reason: "new-content", lastClaim };
    }
  }
  return { skip: true, reason: "no-new-content", lastClaim };
}

/** Convenience over an already-scanned branch (the helper's shape). */
export function evaluateClaimSkip(scan: BranchClaimScan): ClaimSkipDecision {
  return evaluateBranchClaimSkip(scan.branch);
}

/**
 * The claim base for a queued run's range: the newest claim on the branch
 * that the vault confirms. The caller supplies the confirmed map (the
 * helper's trailer scan); unconfirmed claims are skipped, so a no-content
 * or failed run costs one re-read of its range instead of a gap.
 */
export function resolveConfirmedClaim(
  claims: readonly DistillClaim[],
  confirmed: (runId: string) => { commit: string; through: string } | undefined,
): { claim: DistillClaim; commit: string; through: string } | undefined {
  for (let i = claims.length - 1; i >= 0; i--) {
    const claim = claims[i];
    const landed = confirmed(claim.runId);
    if (!landed) continue;
    return { claim, commit: landed.commit, through: landed.through };
  }
  return undefined;
}
