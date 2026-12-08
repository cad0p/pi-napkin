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
 * Known limit: a host that binds a child with an explicit non-"print" mode
 * would pass this gate. The durable fix is a pi API for session role (e.g. an
 * `isSubagent` / `sessionRole` on ExtensionContext, or a `bindExtensions`
 * option the host sets) — see issue #116 for the upstream note.
 */
export type AutoDistillSessionCtx = {
  hasUI: boolean;
  mode?: ExtensionContext["mode"];
};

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

/**
 * True when this session may run auto-distill: an interactive top-level
 * session, never a subagent child, and never a process that opted out with
 * `NAPKIN_DISTILL_AUTO=off|0|false`. Decided once, at `session_start`, from
 * the `env` read there.
 */
export function isAutoDistillEligible(
  ctx: AutoDistillSessionCtx,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!ctx.hasUI) return false;
  if (isAutoDistillDisabledByEnv(env)) return false;
  return ctx.mode !== "print";
}
