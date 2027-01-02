import { type ChildProcess, fork } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Napkin, VaultOverview } from "@cad0p/napkin";
import type { OverviewProblem } from "@cad0p/napkin/overview";
import { findVault, type VaultInfo } from "@cad0p/napkin/vault";
import {
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionContext,
  keyHint,
  type SessionManager,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import {
  OUTDATED,
  refresh,
  renderNotes,
  type Shown,
} from "../shared/context-refresh";
import {
  hasCustomMessage,
  sendCustomMessageOnce,
  sendCustomMessageWithFallback,
} from "../shared/custom-message";
import {
  NAPKIN_CONTEXT_CUSTOM_TYPE,
  NAPKIN_NOTES_CUSTOM_TYPE,
} from "../shared/custom-types";
import { readNotes } from "../shared/folder-notes";
import { CLI_LATE } from "../shared/late-context";
import { loadNapkinSdk } from "../shared/napkin-sdk";
import {
  autoVaultFromSettingsFiles,
  autoVaultSetting,
  makeVault,
  nameHint,
} from "./auto-vault";

/**
 * The vault this machine makes for itself when it has none (auto-vault.ts).
 *
 * ON BY DEFAULT, and only in an interactive session: a one-off `pi -p` run, an
 * agent's child session and an app's one call per process (one-call.ts, whose
 * context has no `mode`) make nothing. So a print run leaves no vault behind,
 * and two windows opening at once still find one vault — the scaffolder writes
 * only where there is none.
 *
 * pi's own settings may say another place or name (`napkin.autoVault`);
 * `getSettings` is read through optional calls because one-call.ts has no
 * settings file at all, and there the defaults are nobody's business: a
 * piercloud makes its vault once, by its own release, and every chat after
 * that finds it.
 */
function makeVaultFromSettings(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  say?: (line: string) => void,
): VaultInfo | null {
  if (ctx.mode !== "tui") return null;
  let raw: unknown;
  try {
    raw = (
      pi.getSettings?.() as { napkin?: { autoVault?: unknown } } | undefined
    )?.napkin?.autoVault;
  } catch {
    // A settings file pi cannot read is not a reason to leave the machine without notes.
  }
  // AN APP THAT HAS NO PI TO ASK READS PI'S OWN SETTINGS FILE (Pi Roam's one call per process): the same place,
  // so the two apps cannot make two vaults in two folders on one machine.
  if (raw === undefined) raw = autoVaultFromSettingsFiles();
  const setting = autoVaultSetting(raw);
  return say === undefined
    ? makeVault(setting)
    : makeVault(setting, undefined, say);
}

/**
 * No usable vault (none found, or a refused legacy-layout vault): surface
 * napkin's own actionable error to BOTH the user (TUI) and the agent (context),
 * so a session is self-documenting — without this, the kb_* tools are the only
 * discovery path, and a session that never calls them never learns a vault is
 * expected or how to create/configure one.
 */
function reportNoVault(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  e: unknown,
  said?: string,
): void {
  if (!(e instanceof Error && e.name === "VaultNotFoundError")) return;
  sendCustomMessageOnce({
    poster: pi,
    sm: ctx.sessionManager as Partial<SessionManager>,
    customType: NAPKIN_CONTEXT_CUSTOM_TYPE,
    content: said ?? e.message,
    onFallbackFailure: (err) => {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `napkin-context: could not surface no-vault guidance (${
            err instanceof Error ? err.message : String(err)
          })`,
          "warning",
        );
      }
    },
  });
  if (ctx.hasUI) {
    // Unconditional on purpose — unlike the success path it cannot consult
    // loadShowStatus(): no vault exists, so there is no vault config.json to
    // read. The hint must render even when the user never configured
    // showStatus, or nothing explains why no vault context was injected.
    ctx.ui.setStatus("napkin", ctx.ui.theme.fg("dim", "napkin: no vault"));
  }
}

function loadShowStatus(vaultPath: string): boolean {
  const configPath = path.join(vaultPath, "config.json");
  if (!fs.existsSync(configPath)) return true;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    return raw.showStatus !== false;
  } catch {
    return true;
  }
}

function formatKbResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  maxCollapsedLines: number,
): string {
  const output = result.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trimEnd();
  if (!output) return "";
  const lines = output.split(/\r?\n/);
  const maxLines = options.expanded ? lines.length : maxCollapsedLines;
  const displayLines = lines.slice(0, maxLines);
  const remaining = lines.length - maxLines;
  let text = `\n${displayLines.map((line) => theme.fg("toolOutput", line)).join("\n")}`;
  if (remaining > 0) {
    text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")})`;
  }
  return text;
}

// ── TUI render helpers (call line + timing) ───────────────────────
//
// renderCall mirrors the built-in read/grep tools (bold tool name +
// accent arg), so the user sees which note was queried/read. The
// timing line mirrors the built-in bash tool's TUI timing
// (pi dist/core/tools/bash.js): renderCall records a start timestamp
// when execution begins, and renderResult renders a live "Elapsed X"
// counter while the result streams and a final "Took X" once it
// lands. Like bash's, the timing line is TUI-only — never included in
// the model-visible content or details, so the agent doesn't see it.
// It is wired up only for kb_search (potentially heavy); the read /
// outline tools are trivial lookups and don't need it.

interface KbRenderState {
  startedAt?: number;
  endedAt?: number;
  interval?: ReturnType<typeof setInterval>;
}

interface KbRenderContext {
  state: KbRenderState;
  executionStarted: boolean;
  isPartial: boolean;
  isError: boolean;
  invalidate: () => void;
  lastComponent?: unknown;
}

function kbFormatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function kbRecordStart(state: KbRenderState, executionStarted: boolean): void {
  if (executionStarted && state.startedAt === undefined) {
    state.startedAt = Date.now();
    state.endedAt = undefined;
  }
}

/** Renders the tool call line (`kb_read <file>`), like native read's `read <path>`. */
function kbRenderCall(
  context: Pick<
    KbRenderContext,
    "state" | "executionStarted" | "lastComponent"
  >,
  label: string,
  arg: string | undefined,
  theme: Theme,
): Text {
  kbRecordStart(context.state, context.executionStarted);
  const text =
    (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
  const argDisplay = arg
    ? theme.fg("accent", arg)
    : theme.fg("toolOutput", "...");
  text.setText(`${theme.fg("toolTitle", theme.bold(label))} ${argDisplay}`);
  return text;
}

/**
 * The trailing TUI-only timing line. While the result is still
 * streaming it re-invalidates once a second so the counter ticks.
 */
function kbTimingLine(
  context: Pick<
    KbRenderContext,
    "state" | "isPartial" | "isError" | "invalidate"
  >,
  theme: Theme,
): string {
  const state = context.state;
  if (state.startedAt === undefined) return "";
  if (context.isPartial && !state.interval) {
    state.interval = setInterval(() => context.invalidate(), 1000);
  }
  if (!context.isPartial || context.isError) {
    state.endedAt ??= Date.now();
    if (state.interval) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }
  const label = context.isPartial ? "Elapsed" : "Took";
  const endTime = state.endedAt ?? Date.now();
  return `\n\n${theme.fg("muted", `${label} ${kbFormatDuration(endTime - state.startedAt)}`)}`;
}

/**
 * Composes the result body (collapsed/expanded) with an optional
 * header line (e.g. kb_read's resolved path). No timing — used by
 * the trivial read/outline tools.
 */
function kbRenderResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  maxCollapsedLines: number,
  header?: string,
): string {
  const body = formatKbResult(result, options, theme, maxCollapsedLines);
  let text = header ?? "";
  if (body) text = text ? `${text}${body}` : body;
  return text;
}

/** kbRenderResult + the TUI-only timing line (kb_search only). */
function kbRenderTimedResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  maxCollapsedLines: number,
  context: KbRenderContext,
  header?: string,
): string {
  let text = kbRenderResult(result, options, theme, maxCollapsedLines, header);
  const timing = kbTimingLine(context, theme);
  if (timing) text = text ? `${text}${timing}` : timing.replace(/^\n/, "");
  return text;
}

/**
 * Reuse a vault walk younger than this for kb_search (napkin #93). The agent
 * often searches several times in a row; each search would otherwise re-stat
 * every note (~0.4 s on a 28.7k-note vault). Notes written by other processes
 * (distill, other sessions) show up after at most this window.
 */
const SEARCH_FRESHNESS_MS = 5000;

/**
 * Answer a session's FIRST search from the published index and walk the vault
 * in the background afterwards (napkin #188).
 *
 * The freshness window above only helps REpeat searches: a fresh process has
 * no window yet, so the whole-vault stat walk landed on the first kb_search —
 * measured 5.4 s of a 6.8 s first search at load 13, 14.1 s of 17.2 s at load
 * 32, on a 48,844-note vault, against a 1.0-1.4 s query. With this the first
 * search is 0.5 s and napkin walks in a detached child it does not wait for.
 * The cost is bounded: a note changed by ANOTHER process (distill, another
 * session) since the last completed walk is missing from a session's first
 * search and shows up from the next one.
 */
const SEARCH_BACKGROUND_REFRESH = true;

/**
 * Bound for a stuck overview child (pi-napkin #139). A 29.5k-note cold build
 * takes about 25–35 s on a loaded machine and a typical miss a few seconds,
 * but a heavily loaded machine (load average 40–60 on 10 CPUs) stretched one
 * past 120 s. A timed-out child is SIGKILLed and the overview is skipped for
 * the session (#161) — there is no in-thread fallback any more — so a longer
 * bound only gives a slow child more time and still ends a wedged one.
 */
const OVERVIEW_CHILD_TIMEOUT_MS = 300_000;

/** How long a rewind waits for the overview; a later one follows by itself. */
const REWIND_OVERVIEW_MS = 2000;

/**
 * Added to the prompt cache's lifetime before it counts as cold: pi refreshes an
 * idle chat's cache for 30 minutes, and a distill child reads the same prefix
 * (its claim is an entry of the session, and it ends within the margin).
 */
const COLD_MARGIN_MS = 60 * 60_000;

/**
 * Whether the provider can no longer have this chat in its prompt cache:
 * nothing happened in the session for longer than the longest lifetime the
 * model offers, and the margin. A model that gives none is never cold.
 */
function cacheIsCold(ctx: ExtensionContext): boolean {
  const last = ctx.sessionManager?.getBranch?.().at(-1);
  const lifetimes = Object.values(ctx.model?.promptCache ?? {});
  if (last === undefined || lifetimes.length === 0) return false;
  const idle = Date.now() - Date.parse(last.timestamp);
  return idle > Math.max(...lifetimes) * 1000 + COLD_MARGIN_MS;
}

/**
 * Test/debug seams. The env names predate the move from worker_thread to a
 * forked child process (#139) and are kept unchanged so existing escape
 * hatches keep working:
 *  - NAPKIN_CONTEXT_DISABLE_OVERVIEW_WORKER forces the in-thread build (also
 *    a user escape hatch if forking misbehaves on an exotic runtime); it is
 *    the only way the overview is ever built in pi's own thread (#161);
 *  - NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY points the fork at a different
 *    file (tests use it to inject failing/slow children);
 *  - NAPKIN_CONTEXT_OVERVIEW_TIMEOUT_MS shortens the timeout in tests (a
 *    real 120 s wait is untestable).
 */
function overviewChildDisabled(): boolean {
  return !!process.env.NAPKIN_CONTEXT_DISABLE_OVERVIEW_WORKER;
}

function overviewChildEntry(): string {
  const override = process.env.NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY;
  if (override) return override;
  // Plain .mjs next to this file: pi loads index.ts through jiti (which
  // supports import.meta.url under jiti 2.x), but the child needs a file
  // Node can run without a TS loader — a .ts sibling would only work on
  // Node's type-stripping versions, not on the Node range pi supports.
  return fileURLToPath(new URL("overview-child.mjs", import.meta.url));
}

function overviewChildTimeoutMs(): number {
  const override = Number(process.env.NAPKIN_CONTEXT_OVERVIEW_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0
    ? override
    : OVERVIEW_CHILD_TIMEOUT_MS;
}

function getNapkin(cwd: string, configDir?: string | null): Napkin {
  // The SDK is loaded here, on first use, not at extension load (#149).
  const { Napkin } = loadNapkinSdk();
  // THE VAULT THE SESSION RESOLVED, when there is one — by its CONFIG FOLDER, not its content folder: a vault
  // whose `vault.root` points outside itself resolves back to a different vault (or to none) from its content
  // path, and the tools would read the wrong notes. napkin's own resolver reads the config without a BOM and
  // follows only the ordinary `.napkin` layout, so `findVault(cwd)` answers "no vault" for a named nested vault
  // or a BOM'd config: both are cured from the config folder, which is the marker itself.
  return new Napkin(configDir ?? cwd, {
    searchFreshnessMs: SEARCH_FRESHNESS_MS,
    backgroundRefresh: SEARCH_BACKGROUND_REFRESH,
  });
}

interface OverviewPayload {
  text: string;
}

/** The plain overview object the child posts back (IPC-serializable). */
type RawOverview = (VaultOverview & { root?: string }) | null | undefined;

/**
 * Format a raw VaultOverview (built in-thread or posted back by the child)
 * into the injectable payload. Pure: identical inputs give identical text,
 * which is what the child-vs-in-thread equivalence test asserts.
 */
function formatOverview(overview: RawOverview): OverviewPayload | null {
  if (!overview) return null;

  // The tags delimit the injected block so the provider's merge of
  // consecutive user-role turns keeps vault context distinguishable from
  // the user's actual message. Constant tag text keeps the prompt-cache
  // prefix stable. NAPKIN.md is not in it: it goes out before the overview is
  // built, with the folder notes (sendNotes).
  const blocks: string[] = [];
  if (overview.overview && overview.overview.length > 0) {
    let listing = "";
    for (const folder of overview.overview) {
      const collapsed = folder.collapsedFolders
        ? ` (+${folder.collapsedFolders} similar subfolders)`
        : "";
      // The SDK reports the vault root as "/"; the CLI renders it as
      // "./". Mirror that here — "//" looked like a broken path.
      const path = folder.path === "/" ? "." : folder.path;
      listing += `${path}/${collapsed}\n`;
      if (folder.keywords && folder.keywords.length > 0) {
        listing += `  keywords: ${folder.keywords.join(", ")}\n`;
      }
      listing += `  notes: ${folder.notes}\n`;
    }
    if (overview.truncated) {
      // maxRows cap in the SDK dropped the tail of the sorted listing;
      // tell the agent the vault is bigger than what's shown.
      listing += `\n… ${overview.truncated.rows} more folders (${overview.truncated.notes} notes) — use kb_search to find specific content\n`;
    }
    if (overview.problem?.state === "outdated") listing += `\n${OUTDATED}\n`;
    blocks.push(`<napkin-overview>\n${listing.trimEnd()}\n</napkin-overview>`);
  }
  const body = blocks.join("\n\n").trim();
  if (!body) return null;
  return { text: body };
}

/**
 * Build the injectable overview payload in-thread. Only used when the user
 * opted out of the child (NAPKIN_CONTEXT_DISABLE_OVERVIEW_WORKER). A failed
 * child never falls back here (#161): an in-thread build on a large vault
 * freezes pi for seconds and keeps up to ~1 GB resident, and a child most
 * often fails on a heavily loaded machine, where that build is slowest.
 */
async function getOverview(
  cwd: string,
  configDir?: string | null,
): Promise<RawOverview> {
  try {
    const n = getNapkin(cwd, configDir);
    // napkin >= 0.12.3 ships the fork's defaults (collapseDepth 2, maxRows
    // 100) in DEFAULT_CONFIG, so the extension must not diverge from napkin —
    // it relies on napkin's defaults, overridable via the vault config.
    return await n.overview();
  } catch {
    return null;
  }
}

/** What the user is told when the overview's database failed (#277). */
const PROBLEMS: Record<OverviewProblem["state"], string> = {
  rebuilt: "the vault overview's database was unusable and has been rebuilt",
  outdated:
    "another process holds the vault overview's database, so the overview may be out of date",
  unsaved:
    "the vault overview could not be saved, so every session builds it again",
};

/** An error's first line, short enough for a notification. */
const firstLine = (message: string) => message.split("\n")[0].slice(0, 200);

/**
 * Test hook: in-flight background overview builds. The suite polls it to
 * know when the deferred child build has settled instead of racing fixed
 * sleeps; pi itself never reads it.
 */
export const __overviewBuildsPending = { count: 0 };

/**
 * Test hook: pid of the current overview child (null before the first spawn
 * of this process). The suite uses it to prove killed children are really
 * dead (no orphan after shutdown/timeout); pi itself never reads it.
 */
export const __overviewChildPid = { pid: null as number | null };

/**
 * V8 flags for the overview child (#147, #155). A small young generation
 * makes the scavenger collect the short-lived arrays a miss allocates before
 * they reach RSS. With napkin's folder-term rows (napkin #130) the child's
 * working set is small, so 2 MB is enough: on a 29.5k-note vault the child
 * peaks at 69–83 MB instead of 75–92 MB with 4 MB, and pi-memory-budget's
 * spike is released in 0.2 s instead of 12.8 s.
 */
export const OVERVIEW_CHILD_EXEC_ARGV: readonly string[] = [
  "--max-semi-space-size=2",
];

/**
 * Extra environment for the overview child (#155). One glibc malloc arena:
 * the child is single-threaded JS plus a few libuv/V8 helper threads, and
 * per-thread arenas only add resident memory there. Ignored outside glibc.
 * Merged over pi's own environment, so everything else is inherited.
 */
export const OVERVIEW_CHILD_ENV: Readonly<Record<string, string>> = {
  MALLOC_ARENA_MAX: "1",
};

export default function (pi: ExtensionAPI) {
  let hasVault = false;
  let vaultRoot: string | null = null;
  // The resolved vault's config dir, for the one sentence about its name
  // (auto-vault.ts, nameHint): null while no vault resolves.
  let vaultConfigPath: string | null = null;
  // Bumped by every session_start and session_shutdown. A background
  // overview build captures the value and drops its result when the session
  // it was started for is gone (/new, /resume, /fork, quit).
  let sessionGeneration = 0;
  // The one in-flight overview child (a build exists at most once per
  // session). Tracked so session_shutdown can kill it — a dead session's
  // 850 MB build must not run to completion.
  let overviewChild: ChildProcess | null = null;
  // The database problems this session's user has been told about: every
  // rewind builds the overview again.
  const told = new Set<OverviewProblem["state"]>();

  /**
   * Run Napkin.overview() in a forked child process and resolve with the
   * plain result object. Rejects on spawn failure, child error, a posted
   * error, or the timeout; the caller then skips the overview (#161).
   *
   * A child process — not the #132 worker thread — because a terminated
   * worker's freed heap stays inside pi's process (~330 MB resident after a
   * Goldmine build), while the child's whole footprint returns to the OS on
   * exit. The child is always SIGKILLed here once settled, so none of its
   * memory is retained and no orphan outlives the build.
   */
  function runOverviewInChild(
    cwd: string,
    configDir?: string | null,
  ): Promise<RawOverview> {
    return new Promise<RawOverview>((resolve, reject) => {
      __overviewChildPid.pid = null;
      let child: ChildProcess;
      try {
        child = fork(overviewChildEntry(), [], {
          // Same node binary, no inherited flags: --inspect/--import-style
          // flags in execArgv would break or hijack the child. Only the
          // child's own heap sizing goes in (OVERVIEW_CHILD_EXEC_ARGV).
          execPath: process.execPath,
          execArgv: [...OVERVIEW_CHILD_EXEC_ARGV],
          env: { ...process.env, ...OVERVIEW_CHILD_ENV },
          // "advanced" is the V8 serializer — the fork() equivalent of the
          // worker's structured-clone postMessage, so the overview object
          // round-trips identical to the in-thread build.
          serialization: "advanced",
          // stderr is piped (bounded tail below) so a child that dies before
          // posting still explains itself; stdin/stdout are unused.
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
      } catch (err) {
        reject(err);
        return;
      }
      overviewChild = child;
      __overviewChildPid.pid = child.pid ?? null;

      // Bounded tail of the child's stderr, appended to exit-before-result
      // errors (a node that cannot find the entry file reports it there).
      // A failure to hand the child its input, kept for the exit line instead of
      // settling on it (see the send below).
      let sendError: Error | null = null;
      let stderrTail = "";
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-8192);
      });

      const killChild = () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      };
      // SIGKILL a live child when pi exits so no orphan outlives it. The
      // listener is removed on settle, so listeners never pile up across
      // sessions.
      const killOnParentExit = () => killChild();

      const settle = (ok: boolean, v: unknown) => {
        clearTimeout(timer);
        process.off("exit", killOnParentExit);
        if (ok) resolve(v as RawOverview);
        else reject(v);
        if (overviewChild === child) overviewChild = null;
        killChild();
      };
      const timer = setTimeout(() => {
        settle(false, new Error("overview child timed out"));
      }, overviewChildTimeoutMs());
      // Keep the timer from holding the process open if the child dies
      // without settling (defensive; 'exit' covers it).
      timer.unref?.();
      process.once("exit", killOnParentExit);

      child.once(
        "message",
        (msg: { overview?: RawOverview; error?: string }) => {
          if (msg && typeof msg === "object" && "error" in msg && msg.error) {
            settle(false, new Error(`overview child failed: ${msg.error}`));
          } else {
            settle(true, msg?.overview ?? null);
          }
        },
      );
      child.once("error", (err) => settle(false, err));
      child.once("exit", (code, signal) => {
        // Any exit before a message lands is a failed build — including the
        // SIGKILL settle() itself issues, and a child that died on its own
        // (missing entry, throw at module scope). Settling rejects only if
        // not already resolved (a delivered result wins).
        const tail = stderrTail.trimEnd();
        settle(
          false,
          new Error(
            `overview child exited (code ${code}, signal ${signal}) before posting a result` +
              (sendError
                ? ` — the request could not be sent: ${sendError.message}`
                : "") +
              (tail ? ` — stderr: ${tail}` : ""),
          ),
        );
      });

      // A failure to hand the child its input is not, by itself, why no
      // overview came: the child answers and exits on its own schedule, so a
      // "write EPIPE" off the channel can land before the child's own message
      // and hide what the child said (#161). Keep it for the exit line instead
      // of settling on it, and end the child so this still settles at once.
      const noteSendError = (err: unknown) => {
        sendError = err instanceof Error ? err : new Error(String(err));
        killChild();
      };
      try {
        // The config folder of the vault the session resolved, for the same reason the tools get it: a
        // nested or BOM'd-config vault is not reachable from the session's folder (see getNapkin).
        child.send({ cwd: configDir ?? cwd }, (err) => {
          if (err) noteSendError(err);
        });
      } catch (err) {
        noteSendError(err);
      }
    });
  }

  /**
   * Yield once before building so a fresh session's session_start resolves
   * without waiting for the overview (up to ~14 s / ~850 MB on a large
   * vault), then build it in a forked child so pi's main thread never
   * freezes and none of the build's memory is retained (pi-napkin #139).
   *
   * If the child cannot deliver (timeout, crash, error, cannot start), the
   * overview is skipped for this session and `failure` says why (#161).
   * It is never built in-thread instead: that would bring back the freeze
   * and the memory the child exists to keep out of pi. The in-thread build
   * only runs when the user disabled the child.
   */
  async function buildOverview(
    ctx: ExtensionContext,
    generation: number,
  ): Promise<{ overview: OverviewPayload | null; failure?: string }> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const raw = overviewChildDisabled()
        ? await getOverview(ctx.cwd, vaultConfigPath)
        : await runOverviewInChild(ctx.cwd, vaultConfigPath);
      const problem = raw?.problem;
      if (
        problem &&
        generation === sessionGeneration &&
        ctx.hasUI &&
        !told.has(problem.state)
      ) {
        told.add(problem.state);
        ctx.ui.notify(
          `napkin-context: ${PROBLEMS[problem.state]} (${firstLine(problem.reason)})`,
          "warning",
        );
      }
      return { overview: formatOverview(raw) };
    } catch (err) {
      // A child killed by session_shutdown: nothing to report.
      if (generation !== sessionGeneration) return { overview: null };
      // One short line for the UI; the full error (with the child's stderr
      // tail) goes to the console below.
      const message = err instanceof Error ? err.message : String(err);
      const failure = firstLine(message);
      console.error(
        "[napkin-context] overview child failed; skipping the overview this session:",
        err,
      );
      return { overview: null, failure };
    }
  }

  const registerRenderer = (
    customType: string,
    title: (content: string) => string,
  ) =>
    pi.registerMessageRenderer(customType, (message, { expanded }, theme) => {
      if (!expanded) {
        const label = theme.fg(
          "customMessageLabel",
          `📜 ${title(String(message.content))}`,
        );
        const hint = theme.fg("dim", " — Ctrl+O to expand");
        return new Text(label + hint, 1, 0);
      }
      // pi typed message.content as `string | (TextContent | ImageContent)[]`;
      // we only ever set string content via appendCustomMessageEntry so just
      // narrow here. Fallback to empty string if an image-bearing custom
      // message sneaks in — the Markdown renderer can't represent images.
      const body =
        typeof message.content === "string"
          ? message.content
          : message.content
              .filter(
                (c): c is { type: "text"; text: string } => c.type === "text",
              )
              .map((c) => c.text)
              .join("");
      return new Markdown(
        body,
        1,
        0,
        {
          heading: (t) => theme.fg("mdHeading", t),
          link: (t) => theme.fg("mdLink", t),
          linkUrl: (t) => theme.fg("mdLinkUrl", t),
          code: (t) => theme.fg("mdCode", t),
          codeBlock: (t) => theme.fg("mdCodeBlock", t),
          codeBlockBorder: (t) => theme.fg("mdCodeBlockBorder", t),
          quote: (t) => theme.fg("mdQuote", t),
          quoteBorder: (t) => theme.fg("mdQuoteBorder", t),
          hr: (t) => theme.fg("mdHr", t),
          listBullet: (t) => theme.fg("mdListBullet", t),
          bold: (t) => theme.bold(t),
          italic: (t) => theme.italic(t),
          strikethrough: (t) => theme.strikethrough(t),
          underline: (t) => theme.underline(t),
        },
        { color: (t) => theme.fg("customMessageText", t) },
      );
    });
  registerRenderer(NAPKIN_CONTEXT_CUSTOM_TYPE, () => "napkin vault context");
  registerRenderer(
    NAPKIN_NOTES_CUSTOM_TYPE,
    (content) =>
      `napkin notes: ${[...content.matchAll(/^<napkin-note path="(.+)">$/gm)].map((note) => note[1]).join(", ") || "changed folders"}`,
  );

  pi.on("session_start", async (_event, ctx) => {
    const generation = ++sessionGeneration;
    told.clear();

    // Vault resolution only — the same findVault `new Napkin(cwd)` runs, so
    // the same VaultNotFoundError / legacy-layout refusal — without loading
    // the SDK into pi's main process (#149).
    let vault: VaultInfo;
    try {
      vault = findVault(ctx.cwd);
    } catch (e) {
      // A MACHINE WITH NO VAULT MAKES ONE (auto-vault.ts, and the reason it
      // exists is written there) — called `kb`, in `~/kb` unless pi's settings
      // name another place. Only "no vault found" is cured: napkin throws the
      // same VaultNotFoundError for a refused legacy layout, which is a fact
      // about a vault that already exists, so the message is what says which.
      // THE MAKER'S OWN LINE IS WHAT AN AGENT SHOULD READ WHEN IT REFUSED. napkin's sentence sends an agent
      // to `napkin init`, and that init writes the machine's default when it makes a vault
      // (napkin's commands/init.ts) — the very line a refusal may just have kept. A refusal that said
      // nothing (two vaults beside the place, a folder inside a vault) leaves napkin's message alone.
      const said: string[] = [];
      const made =
        e instanceof Error &&
        e.name === "VaultNotFoundError" &&
        e.message.startsWith("No napkin vault found")
          ? makeVaultFromSettings(pi, ctx, (line) => said.push(line))
          : null;
      if (made === null) {
        hasVault = false;
        vaultRoot = null;
        vaultConfigPath = null;
        reportNoVault(
          pi,
          ctx,
          e,
          said.length
            ? said
                .map((line) => line.replace(/^\[napkin-context\] /, ""))
                .join("\n")
            : undefined,
        );
        return;
      }
      vault = made;
      if (ctx.hasUI) {
        ctx.ui.notify(
          `napkin: made the notes vault ${made.contentPath}`,
          "info",
        );
      }
    }

    // Derive vault presence/root from the resolved vault, not from the
    // overview: the background build may be skipped (resumed history) or
    // still running, and before_agent_start needs the root on the first
    // prompt.
    hasVault = true;
    vaultRoot = vault.contentPath;
    vaultConfigPath = vault.configPath;

    const showStatus = ctx.hasUI && loadShowStatus(vault.configPath);

    const paintStatus = (hasOverview: boolean, failed = false): void => {
      if (!showStatus || !ctx.ui) return;
      const theme = ctx.ui.theme;
      ctx.ui.setStatus(
        "napkin",
        hasOverview
          ? `📜${theme.fg("dim", " napkin")}`
          : failed
            ? theme.fg("dim", "napkin: overview unavailable")
            : theme.fg("dim", "napkin: no NAPKIN.md"),
      );
    };

    // Forked and resumed sessions (distill's SessionManager.forkFrom, pi
    // --resume, pi -c) already replay the injected overview in their
    // history. Their prompt-cache prefix is unchanged by it, so rebuilding
    // would burn the full overview just to discard the duplicate.
    if (hasCustomMessage(ctx.sessionManager, "napkin-context")) {
      paintStatus(true);
      return;
    }

    // Read here, not with the overview: the overview's child can answer after
    // the first tool calls, and these few lines are what the agent needs before.
    const notes = readNotes(ctx.cwd, vault.contentPath);
    if (notes.length > 0) {
      sendCustomMessageOnce({
        poster: pi,
        sm: ctx.sessionManager as Partial<SessionManager>,
        customType: NAPKIN_NOTES_CUSTOM_TYPE,
        content: renderNotes(notes),
        sendOptions: { triggerTurn: false },
      });
    }

    const buildAndDeliver = async (): Promise<void> => {
      __overviewBuildsPending.count++;
      try {
        const { overview, failure } = await buildOverview(ctx, generation);

        // The session was replaced while the overview built (session_shutdown
        // bumped the generation). Never post into the new session from the
        // old build, and never touch its UI.
        if (generation !== sessionGeneration) return;

        // A message may have appeared while we built; re-check rather than
        // posting a second copy.
        if (hasCustomMessage(ctx.sessionManager, "napkin-context")) {
          paintStatus(true);
          return;
        }

        if (overview) {
          // Send via the public message event path (message_start) so the TUI
          // renders the custom message live. A direct sessionManager append is
          // only picked up by the next full chat rebuild — on /new the chat is
          // rebuilt BEFORE session_start handlers run, so a direct append would
          // leave the vault overview invisible in the new session's chat (the
          // stale line survives as terminal pixels until the next repaint).
          //
          // Never steer and never ask for a turn: a steered message still
          // pending after the final assistant response keeps pi's agent loop
          // going (pi-agent-core getSteeringMessages → another LLM call), and
          // this context must not cost a turn. triggerTurn:false appends it
          // without starting or extending a run — immediately when idle,
          // before the starting messages when a run is about to begin, and at
          // the next turn_end (never mid tool call) when one is in flight.
          sendCustomMessageOnce({
            poster: pi,
            sm: ctx.sessionManager as Partial<SessionManager>,
            customType: NAPKIN_CONTEXT_CUSTOM_TYPE,
            content: overview.text,
            sendOptions: { ...CLI_LATE },
            onFallbackFailure: (err) => {
              if (ctx.hasUI) {
                ctx.ui.notify(
                  `napkin-context: could not inject vault overview (${
                    err instanceof Error ? err.message : String(err)
                  })`,
                  "warning",
                );
              }
            },
          });
        }

        // A failed child skips the overview (#161): say so once, and keep
        // the status distinct from a vault that has nothing to render.
        if (failure !== undefined) {
          paintStatus(false, true);
          if (ctx.hasUI) {
            ctx.ui.notify(
              `napkin-context: vault overview skipped this session (${failure}); kb_search and kb_read still work`,
              "warning",
            );
          }
          return;
        }

        // An empty vault keeps the "no NAPKIN.md" status.
        paintStatus(!!overview || notes.length > 0);
      } finally {
        __overviewBuildsPending.count--;
      }
    };

    void buildAndDeliver().catch((err) => {
      // buildOverview turns overview failures into null; anything reaching
      // here happened after session_start returned, so surfacing it there is
      // no longer possible.
      console.error("[napkin-context] background overview failed:", err);
    });
  });

  /** This package's messages as the chat shows them, edits and rewinds applied. */
  const shown = (sm: Pick<SessionManager, "buildSessionProjection">): Shown[] =>
    sm
      .buildSessionProjection()
      .entries.flatMap(({ sourceEntry: entry, messages }) => {
        if (entry.type !== "custom_message") return [];
        const ours =
          entry.customType === NAPKIN_CONTEXT_CUSTOM_TYPE ||
          entry.customType === NAPKIN_NOTES_CUSTOM_TYPE;
        const content = messages.flatMap((one) =>
          one.role === "custom" ? [one.content] : [],
        )[0];
        return ours && typeof content === "string"
          ? [{ id: entry.id, text: content }]
          : [];
      });
  const typeOf = (text: string) =>
    text.includes("<napkin-overview>")
      ? NAPKIN_CONTEXT_CUSTOM_TYPE
      : NAPKIN_NOTES_CUSTOM_TYPE;

  // Tells the chat what changed in the vault since what it shows; see
  // ../shared/context-refresh.ts. Written straight into the session: a sent
  // message would wait behind a rewind's own continuation.
  async function bringUpToDate(
    ctx: ExtensionContext,
    vault: string,
    inPlace: boolean,
  ): Promise<void> {
    const generation = sessionGeneration;
    // pi hands out the full manager and types it read-only.
    const sm = ctx.sessionManager as SessionManager;

    // The overview takes 0.3 s when nothing was written since it was last
    // built, else many: the rewind doesn't wait for that.
    let overview: string | undefined;
    if (__overviewBuildsPending.count === 0) {
      __overviewBuildsPending.count++;
      let late = false;
      const build = buildOverview(ctx, generation)
        .then((built) => {
          overview = built.overview?.text;
          if (!late || generation !== sessionGeneration) return;
          const { add } = refresh(
            shown(sm),
            readNotes(ctx.cwd, vault),
            overview,
            false,
          );
          if (add === undefined) return;
          // Where a late text goes, in one place for both halves: extensions/shared/late-context.ts.
          sendCustomMessageWithFallback({
            poster: pi,
            sm,
            customType: typeOf(add),
            content: add,
            sendOptions: { ...CLI_LATE },
          });
        })
        .catch((err) => {
          console.error("[napkin-context] overview after a rewind:", err);
        })
        .finally(() => __overviewBuildsPending.count--);
      await Promise.race([
        build,
        new Promise((resolve) => setTimeout(resolve, REWIND_OVERVIEW_MS)),
      ]);
      late = true;
    }

    const { edits, add } = refresh(
      shown(sm),
      readNotes(ctx.cwd, vault),
      overview,
      inPlace,
    );
    for (const { id, content } of edits) {
      sm.appendContextEdit(id, content === undefined ? null : { content });
    }
    if (add !== undefined) {
      sm.appendCustomMessageEntry(typeOf(add), add, true);
    }
  }

  // A rewind is pi-tree-navigator's: from an extension, with a summary.
  pi.on("session_tree", async (event, ctx) => {
    const { summaryEntry } = event;
    if (!vaultRoot || !event.fromExtension || !summaryEntry) return;
    const toStart =
      summaryEntry.parentId !== null &&
      ctx.sessionManager.getLabel(summaryEntry.parentId) === "anchor:start";
    await bringUpToDate(ctx, vaultRoot, toStart);
  });

  pi.on("session_shutdown", async () => {
    // Invalidate an in-flight build: its result belongs to the session
    // being torn down (session replacement runs shutdown on the old
    // extension instance before the new one starts).
    sessionGeneration++;
    // And kill the child carrying it: the result would be dropped by the
    // generation guard anyway, so letting a multi-hundred-MB build finish
    // would be pure waste.
    if (overviewChild) {
      try {
        overviewChild.kill("SIGKILL");
      } catch {
        // already gone
      }
      overviewChild = null;
    }
  });

  // A section, not a returned `systemPrompt`: a returned prompt forces the
  // whole prompt for the run and drops the sections that later extensions
  // write, pi's built-in codemode section included. Custom sections render
  // after project_context and skills, so the mandate still outranks a repo's
  // AGENTS.md.
  pi.on("before_agent_start", async (event, ctx) => {
    if (!hasVault || !vaultRoot || !vaultConfigPath) return;
    // The mandate, and — only while the vault still carries the name it was
    // made with — the one sentence asking the agent to suggest a name. It is
    // the same section both apps read, so a piercloud's chat and the CLI are
    // told the same thing (auto-vault.ts, nameHint).
    const hint = nameHint({
      contentPath: vaultRoot,
      configPath: vaultConfigPath,
    });
    event.systemPromptOptions.sections.napkin =
      `A napkin obsidian vault with the user context is available at ${vaultRoot}. Before answering, you must consult it via kb_search.` +
      (hint === null ? "" : ` ${hint}`);
    // The next request pays for the whole chat again: nothing is lost by
    // replacing the first messages themselves.
    if (cacheIsCold(ctx)) await bringUpToDate(ctx, vaultRoot, true);
  });

  // ── Tools ───────────────────────────────────────────────────────

  pi.registerTool({
    name: "kb_search",
    label: "KB Search",
    description: "Search the knowledge base for notes matching a query",
    promptSnippet: "Search the napkin vault for notes by keyword or topic",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      page: Type.Optional(
        Type.Number({
          description:
            "Page number (1-based). Pass page+1 when the previous result says to continue.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const n = getNapkin(ctx.cwd, vaultConfigPath);
      const page = params.page ?? 1;
      // Async: on a large vault a sync search holds pi's event loop for
      // seconds (UI and timers frozen). Same results, same options; the
      // read and the CPU the reads feed are sliced and yielded.
      const res = await n.searchPaginatedAsync(params.query, { page });

      if (res.results.length === 0) {
        return {
          content: [{ type: "text", text: "No results found." }],
          details: { results: [], page },
        };
      }

      // Vault notes often store whole paragraphs on a single source line, so
      // match-only snippets can still be 700+ chars. Cap per-file snippet
      // count and per-line length; full context stays reachable via kb_read.
      const MAX_SNIPPETS_PER_FILE = 5;
      const MAX_SNIPPET_LINE_CHARS = 200;
      let text = res.results
        .map((r) => {
          let entry = `**${r.file}**`;
          const snips = r.snippets ?? [];
          if (snips.length > 0) {
            const shown = snips.slice(0, MAX_SNIPPETS_PER_FILE);
            entry += `\n${shown
              .map((s) => {
                const line =
                  s.text.length > MAX_SNIPPET_LINE_CHARS
                    ? `${s.text.slice(0, MAX_SNIPPET_LINE_CHARS)}…`
                    : s.text;
                return `  ${line}`;
              })
              .join("\n")}`;
            if (snips.length > MAX_SNIPPETS_PER_FILE) {
              entry += `\n  … (+${snips.length - MAX_SNIPPETS_PER_FILE} more matches)`;
            }
          }
          return entry;
        })
        .join("\n\n");

      if (page < res.totalPages) {
        text += `\n\n[Page ${page} of ${res.totalPages}. Use kb_search with page ${page + 1} to continue.]`;
      }

      text +=
        "\n\nHINT: Use kb_read <file> to open a full file. " +
        "Use kb_outline <file> to see its structure.";

      return {
        content: [{ type: "text", text }],
        details: { results: res.results, page, totalPages: res.totalPages },
      };
    },
    renderCall(args, theme, context) {
      return kbRenderCall(context, "kb_search", args.query, theme);
    },
    renderResult(result, options, theme, context) {
      const t =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      t.setText(kbRenderTimedResult(result, options, theme, 15, context));
      return t;
    },
  });

  pi.registerTool({
    name: "kb_read",
    label: "KB Read",
    description: "Read a file from the knowledge base",
    promptSnippet: "Read a note from the napkin vault by name or path",
    parameters: Type.Object({
      file: Type.String({ description: "File name or path to read" }),
      section: Type.Optional(
        Type.String({
          description: "Heading to extract (exact text without # prefix)",
        }),
      ),
      page: Type.Optional(
        Type.Number({ description: "Page number for paginated output" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const n = getNapkin(ctx.cwd, vaultConfigPath);
      const result = n.read(params.file, {
        section: params.section,
        page: params.page,
      });

      return {
        content: [{ type: "text", text: result.content }],
        details: { path: result.path },
      };
    },
    renderCall(args, theme, context) {
      return kbRenderCall(context, "kb_read", args.file, theme);
    },
    renderResult(result, options, theme, context) {
      const t =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      // Napkin resolves bare note names into subfolders, so surface the
      // resolved path in the TUI (agent already sees it via details) —
      // mirrors kb_outline's `File: <path>` line.
      const path = (result.details as { path?: string } | undefined)?.path;
      const header = path
        ? `${theme.fg("muted", `File: ${path}`)}\n`
        : undefined;
      t.setText(kbRenderResult(result, options, theme, 10, header));
      return t;
    },
  });

  pi.registerTool({
    name: "kb_outline",
    label: "KB Outline",
    description: "List headings in a knowledge base file",
    promptSnippet:
      "List headings in a napkin vault note to understand its structure",
    parameters: Type.Object({
      file: Type.String({ description: "File name or path" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const n = getNapkin(ctx.cwd, vaultConfigPath);
      let headings: { level: number; text: string; line: number }[];
      try {
        headings = n.outline(params.file);
      } catch (e: unknown) {
        return {
          content: [{ type: "text", text: (e as Error).message }],
          details: { headings: [] },
        };
      }

      // outline() doesn't return the resolved path and bare note names can
      // resolve into subfolders, so probe a 1-byte read which returns the
      // resolved path. Fall back to the naive join if resolution fails.
      let absPath = path.join(n.vault.contentPath, params.file);
      try {
        absPath = n.read(params.file, { page: 1, pageSize: 1 }).path;
      } catch {
        // keep the join fallback
      }

      const lines = [`File: ${absPath}`];
      for (const h of headings) {
        lines.push(`${"#".repeat(h.level)} ${h.text}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { path: absPath, headings },
      };
    },
    renderCall(args, theme, context) {
      return kbRenderCall(context, "kb_outline", args.file, theme);
    },
    renderResult(result, options, theme, context) {
      const t =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      t.setText(kbRenderResult(result, options, theme, 15));
      return t;
    },
  });
}
