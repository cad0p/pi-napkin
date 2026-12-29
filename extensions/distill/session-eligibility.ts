import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Auto-distill session-role gate (issue #116).
 *
 * Every host that loads extensions in-process gets its own pi-napkin
 * activation with its own `session_start` / `session_shutdown`: pi-subagents
 * builds a child `AgentSession` per subagent, an SDK embedder can build one
 * per request, and pi itself replaces the session object on `/fork`,
 * `/tree` branch creation and reload. Only the user's top-level session may
 * run auto-distill. A child's work already reaches the vault through the
 * parent's tool result, so distilling the child transcript duplicates the
 * parent's distill, spawns one extra agent per subagent (RAM spike, frozen
 * windows), and hands the subagent's brief to a distill agent as its
 * conversation (issue #117).
 *
 * Why `hasUI && mode !== "print"`:
 *
 * - `ctx.hasUI` alone cannot identify a child. pi-subagents passes a child UI
 *   proxy to `session.bindExtensions({ uiContext: createChildUIProxy(...) })`
 *   (src/agent-runner.ts), and pi's `hasUI()` is
 *   `uiContext !== noOpUIContext` (dist/core/extensions/runner.js), so a child
 *   reports `hasUI === true` exactly like the TUI. `hasUI` does exclude hosts
 *   that never bind a UI: `pi -p`, headless SDK embedders.
 * - `ctx.mode` is the field that separates a child from a real host session.
 *   `bindExtensions` assigns the mode only when the caller passes one, and pi
 *   defaults `_extensionMode = "print"` (dist/core/agent-session.js, pi 1.5–1.6; the
 *   runner's own default and its `mode` getter are runner.js:168 and :630).
 *   pi-subagents passes `uiContext` and `onError`
 *   only, so every ctx getter in a child reports `mode === "print"`. The
 *   interactive TUI binds `mode: "tui"` (dist/modes/interactive/) and RPC binds
 *   `mode: "rpc"` (dist/modes/rpc/), so a real interactive session never
 *   reports "print".
 * - The session header's `parentSession` is deliberately NOT used. It is true
 *   for a child, but pi also sets it for legitimate top-level sessions: `/new`
 *   with a parent, `/fork`, clone and `/tree` branch creation
 *   (dist/core/agent-session-runtime.js:157-158,205,237;
 *   SessionManager.newSession). Gating on it would silently disable
 *   auto-distill for every forked or resumed-by-fork user session.
 * - `mode` is optional in the ctx type here because an older pi (or a host
 *   that assembles a partial ctx) may not expose it. An absent mode is treated
 *   as "legacy, allow", which keeps the pre-#116 behavior instead of silently
 *   disabling auto-distill for that host.
 *
 * The explicit role entry below is the signal; the mode rule is the backstop
 * for hosts that write no marker.
 *
 * ## Why the explicit role entry comes first (issue #186)
 *
 * pi-subagents records every child's role as a `custom` entry with
 * `customType: "subagents:role"` (cad0p/pi-subagents-tintinweb#310). On a
 * spawn the entry is appended BEFORE extensions bind, so `session_start`
 * already sees it in `ctx.sessionManager.getEntries()`; on a resume it is
 * written before the child session is created. A fork that inherits its
 * parent's context copies the parent's entry and appends the child's own, so
 * the list can hold two — the child's is last. This gate matches the
 * customType anywhere in the entries, so a copied parent entry is enough.
 *
 * The match is on the customType ONLY, never on the payload. The entry is the
 * child's own statement that it is a subagent, and the payload is versioned
 * data (`v`, `role`, `depth`, ...) that a later release may reshape. An
 * entry this build cannot read — a future `v`, a renamed or absent `role`,
 * a malformed `data` — must still refuse: that is the threat model's
 * fail-closed direction. A real top-level session never writes this
 * customType, which is what keeps it safe to refuse on the type alone; a
 * payload-based allow would bring every child's distill back. The string is
 * matched literally on purpose — no import of pi-subagents, so a missing,
 * older or disabled host changes nothing here.
 *
 * The header's `parentSession` is still not a signal (see above), and the
 * marker is re-read at each auto spawn from the same in-memory entries
 * ({@link hasSubagentRoleEntry} in the tick, where the read stays inside the
 * stale-ctx try; {@link sessionRecordsSubagentRole} in `session_start` and
 * at shutdown, where a throw must not escape): a host that reuses one
 * session object to run a child after an eligible `session_start` stops
 * spawning instead of only being refused at teardown.
 *
 * ## Why an environment opt-out (issue #188)
 *
 * An orchestrator that starts one `pi --mode rpc` worker per process has no
 * way to keep those workers from auto-distilling: an RPC session is eligible
 * here by design (Q8, 2026-12-07). One process per worker makes the
 * environment the right carrier, so `NAPKIN_DISTILL_AUTO=off|0|false`
 * (case-insensitive, surrounding whitespace ignored) makes this session
 * ineligible for auto-distill and nothing else: no interval timer, no
 * shutdown distill, no status entry. Unset, empty and every other value
 * change nothing.
 *
 * `NAPKIN_DISTILL_NO_RECURSE` is deliberately NOT reused. It marks a distill
 * child: `isDistillChild` (./child-guard.ts) arms the tool_call fence on it,
 * which would leave a worker unable to write or run anything but napkin, and
 * the variable is inherited by everything the worker spawns. This opt-out
 * arms no fence, and manual `/distill` and `/distill-auto-this-session`
 * ignore it.
 *
 * ## A person's own `pi -p` saves at its end (issue #295)
 *
 * `pi -p` binds no UI and says "print" ("json" under `--mode json`), like a
 * child whose host marks nothing. {@link isPersonsOwnPrintRun} tells them
 * apart: a child is never the first session of its process, and a `pi -p`
 * that an agent started from its shell carries the `PI_SESSION_ID` pi puts
 * there. A person's terminal that was opened from an agent's shell (a tmux
 * server started there) carries it too, so a `pi -p` typed in it isn't saved.
 * A script, cron, an extension or another program's agent that starts
 * `pi -p` looks like a person, and is saved, as in 0.7.3;
 * `NAPKIN_DISTILL_AUTO=off` is how such a caller refuses it.
 *
 * A host that writes no role entry and binds a child with an explicit
 * non-"print" mode would still pass this gate; that is exactly why the mode
 * stays a backstop rather than the signal. Every host that records a role is
 * refused on it before the mode is read.
 */
export type AutoDistillSessionCtx = {
  hasUI: boolean;
  mode?: ExtensionContext["mode"];
  /**
   * The session's live entries, when the host exposes them. Only the explicit
   * subagent-role marker is read from them (issue #186). A host that exposes
   * no entries (an older pi, a partial ctx) is treated as unmarked, the same
   * legacy rule as an absent `mode`; pi has exposed `sessionManager` on
   * every ctx since long before the peer floor.
   */
  sessionManager?: {
    getEntries(): readonly SessionRoleEntryLike[];
  };
};

/** The customType pi-subagents records a session's role under (upstream #310). */
export const SUBAGENT_ROLE_CUSTOM_TYPE = "subagents:role";

/**
 * The part of a pi session entry this gate inspects. Structural on purpose:
 * pi's `SessionEntry` union satisfies it, and the helper stays callable with
 * a plain array in a test. `data` is not read — see
 * {@link hasSubagentRoleEntry}.
 */
export type SessionRoleEntryLike = {
  type?: string;
  customType?: string;
};

/**
 * True when `entries` records an explicit subagent role (issue #186).
 *
 * The customType alone decides: pi-subagents writes this entry only for a
 * child, before extensions bind, and its payload is versioned data a future
 * release may reshape. An entry whose `data` this build cannot parse still
 * says "this session is a subagent", so it refuses. Any match refuses, not
 * just the last one: a fork copies its parent's entry, and matching anywhere
 * makes the decision independent of order.
 */
export function hasSubagentRoleEntry(
  entries: readonly SessionRoleEntryLike[] | undefined,
): boolean {
  if (!entries) return false;
  return entries.some(
    (entry) =>
      entry?.type === "custom" &&
      entry.customType === SUBAGENT_ROLE_CUSTOM_TYPE,
  );
}

/**
 * Re-read of {@link hasSubagentRoleEntry} from a live session manager
 * (issue #186): `getEntries()` is the in-memory array, so this costs one scan
 * and no file read. Used at `session_start` through
 * {@link isAutoDistillEligible} and again at the shutdown spawn in
 * `index.ts`; the interval tick reads {@link hasSubagentRoleEntry} directly
 * inside its stale-ctx try instead, so a stale read still reaches the #96
 * lockdown. Unreadable entries answer `true` here (fail closed): a session
 * we cannot prove is top-level must not arm or spawn. No UI side effect — a
 * child's UI proxy would forward a notify into the parent's window.
 */
export function sessionRecordsSubagentRole(sessionManager: {
  getEntries(): readonly SessionRoleEntryLike[];
}): boolean {
  try {
    return hasSubagentRoleEntry(sessionManager.getEntries());
  } catch {
    return true;
  }
}

/** Env var that turns auto-distill off for one pi process (issue #188). */
export const AUTO_DISTILL_ENV = "NAPKIN_DISTILL_AUTO";

/** The values of `NAPKIN_DISTILL_AUTO` that mean "off", already lowercased. */
const AUTO_DISTILL_OFF_VALUES: ReadonlySet<string> = new Set([
  "off",
  "0",
  "false",
]);

/**
 * True when `NAPKIN_DISTILL_AUTO` asks for auto-distill to stay off in this
 * process (issue #188): `off`, `0` or `false` in any case, surrounded by
 * whitespace or not. Unset, empty and every other value mean "unchanged".
 *
 * Pure on purpose — the caller hands in the environment it read, so the
 * decision is testable without touching `process.env` and is made against
 * one snapshot per `session_start`.
 */
export function isAutoDistillDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env[AUTO_DISTILL_ENV];
  if (typeof raw !== "string") return false;
  return AUTO_DISTILL_OFF_VALUES.has(raw.trim().toLowerCase());
}

const SESSIONS_SEEN = Symbol.for("pi-napkin.distill.sessions-seen");

/**
 * Whether this is the first session of its process; true once. Kept on
 * `globalThis`: an in-process child can load this module a second time.
 */
export function takeFirstSession(): boolean {
  const seen = globalThis as { [SESSIONS_SEEN]?: true };
  if (seen[SESSIONS_SEEN]) return false;
  seen[SESSIONS_SEEN] = true;
  return true;
}

/** Whether a person ran this `pi -p` (see the head of this file). */
function isPersonsOwnPrintRun(
  ctx: AutoDistillSessionCtx,
  env: NodeJS.ProcessEnv,
  firstSession: boolean,
): boolean {
  return (
    firstSession &&
    !ctx.hasUI &&
    (ctx.mode === "print" || ctx.mode === "json") &&
    env.PI_CODING_AGENT === "true" &&
    !env.PI_SESSION_ID &&
    !env.NAPKIN_DISTILL_NO_RECURSE
  );
}

/**
 * True when this session may run auto-distill: an interactive top-level
 * session or a person's own `pi -p` (which has only its end to save at), never a subagent child, and never a process that opted out with
 * `NAPKIN_DISTILL_AUTO=off|0|false`. Decided once, at `session_start`, from
 * the `env` read there; the role marker is re-read at each auto spawn (see
 * ./index.ts) with {@link sessionRecordsSubagentRole}.
 *
 * The explicit role entry is read FIRST (issue #186), then the process
 * opt-out (issue #188), then the `hasUI` / mode backstop (issue #116). The
 * order only decides which refusal wins — every branch returns false.
 */
export function isAutoDistillEligible(
  ctx: AutoDistillSessionCtx,
  env: NodeJS.ProcessEnv,
  firstSession = false,
): boolean {
  if (ctx.sessionManager && sessionRecordsSubagentRole(ctx.sessionManager))
    return false;
  if (isAutoDistillDisabledByEnv(env)) return false;
  if (isPersonsOwnPrintRun(ctx, env, firstSession)) return true;
  if (!ctx.hasUI) return false;
  return ctx.mode !== "print";
}
