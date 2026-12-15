/**
 * The distill child's own session name (issue #223).
 *
 * A background distill runs `pi --session <fork> -p <prompt>`. The fork is a
 * byte copy of the parent's session prefix, `session_info` entry included, so
 * `SessionManager.getSessionName()` in the child answers with the PARENT's
 * name: in `ListAgents` and the session list the run looks like a second copy
 * of the interactive session (two `tenant-day-mode` rows).
 *
 * The wrapper therefore hands the child `--name <parent name>-distill`
 * (`appendSessionInfo` overwrites the inherited name) whenever the parent is
 * named. An unnamed parent passes nothing and keeps the pre-#223 behaviour.
 */

/** Suffix appended to the parent's name for the distill child. */
export const DISTILL_SESSION_NAME_SUFFIX = "-distill";

/**
 * The name to give the distill child, or undefined for "inherit as before".
 *
 * Undefined for an unnamed parent, and for a name that cannot ride argv or a
 * shell variable safely: whitespace-only, or containing a C0/C1 control
 * character (a NUL makes node's `spawn` throw outright; the others are a
 * display defect the parent's own name already carries, so the child stays
 * unnamed rather than inventing a mangled variant).
 *
 * Trimming matches pi's own `normalizeSessionName` for `--name`.
 */
export function distillSessionName(
  parentName: string | undefined | null,
): string | undefined {
  if (!isUsableSessionName(parentName)) return undefined;
  return `${parentName.trim()}${DISTILL_SESSION_NAME_SUFFIX}`;
}

/**
 * True when `name` can ride argv and a shell variable unchanged: non-empty
 * after trimming, and free of control characters (Unicode category Cc — NUL
 * makes node's `spawn` throw, a newline breaks the one-line name a session
 * list shows).
 *
 * Shared with the run-state validator (`distill-workspace.ts`) so the rule
 * the writer applies and the rule the reader enforces cannot drift.
 */
export function isUsableSessionName(name: unknown): name is string {
  if (typeof name !== "string") return false;
  const trimmed = name.trim();
  return trimmed.length > 0 && !/\p{Cc}/u.test(trimmed);
}
