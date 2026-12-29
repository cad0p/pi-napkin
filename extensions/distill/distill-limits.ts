/**
 * The per-vault concurrency cap's constants and clamp (r3 §9 Q5 (b)).
 *
 * Kept out of both `distill-queue.ts` (which schedules with it) and
 * `distill-workspace.ts` (which writes it into the run-state) so neither has
 * to import the other: the queue already imports the run-state reader.
 */

/** Default cap on concurrent runs per vault (`distill.maxParallel`). */
export const DEFAULT_MAX_PARALLEL = 4;

/** Upper bound accepted from config and by the run-state validator. */
export const MAX_MAX_PARALLEL = 64;

/**
 * Clamp a config or caller value into the accepted range. Anything that is
 * not a finite number (including a missing value) is the default; the write
 * side and the read side both go through this so a record can never be
 * written in a state its own validator refuses (PR #185 review, F6).
 */
export function resolveMaxParallel(value: unknown): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_MAX_PARALLEL;
  return Math.min(MAX_MAX_PARALLEL, Math.max(1, Math.round(n)));
}
