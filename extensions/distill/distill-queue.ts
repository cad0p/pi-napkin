/**
 * The per-vault distill queue (r3 §9 Q5 (b)): at most `distill.maxParallel`
 * runs at a time, FIFO by `queuedAt`, and one run per session at a time.
 *
 * The queue has no daemon and no lock file. The run-state records the
 * parent already writes ARE the queue: every `<run>.request.json` in the
 * per-vault cache root is a contender, ordered by `queuedAt` then branch
 * name. `queuedAt` has millisecond resolution and two runs can share it, so
 * the tie-break is the branch name — random hex, arbitrary but TOTAL, which
 * is what matters: two schedulers must sort identically or two runs can
 * admit each other (adversarial review F7).
 *
 * Liveness is age-bounded, not pid-only (adversarial F1/F2): a record is a
 * contender only while it passes the structural check, is younger than its
 * own lifetime bound (queue wait + agent budget + land + grace) and younger
 * than the sweep's 24 h pid-evidence decay. A recycled pid or a crafted record
 * naming a long-lived process therefore holds a slot for at most one run's
 * lifetime, never forever. Invalid records hold nothing: the queue orders
 * runs, it never trusts a record enough to act on it (the helper still runs
 * the strict `validateRunState` before it builds).
 *
 * The wait happens here, in the detached build helper — never in pi — so
 * pi's shutdown path still returns to the shell immediately and a run can
 * queue after its parent exited.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  DEFAULT_MAX_PARALLEL,
  MAX_MAX_PARALLEL,
  resolveMaxParallel,
} from "./distill-limits";
import {
  type DistillRunState,
  RUNSTATE_LIVE_PID_MAX_AGE_MS,
  readRunState,
  runStateHasLivePid,
  WRAPPER_START_GRACE_MS,
} from "./distill-workspace";

export { DEFAULT_MAX_PARALLEL, MAX_MAX_PARALLEL, resolveMaxParallel };

/**
 * How long a `running` record with no live owner pid stays possibly-live:
 * only the atomic-write race window, since the wrapper pid is recorded in
 * the same write as the state.
 */
const QUEUE_TRANSITION_GRACE_MS = 15_000;

/**
 * How long a run may spend after its agent returns before its record stops
 * contending: the helper's build, the full health check, `napkin land` and
 * the push. A run that waited to its last legal second still has to land,
 * so the lifetime bound must cover this — without it the bound was
 * 2·budget + 300 s at a 600 s budget, i.e. 1500 s against a worst legal
 * 780 s wait + 600 s agent, and the slot freed while four runs were still
 * landing, admitting a fifth (review round 2, R2-F3).
 */
export const QUEUE_LAND_BUDGET_SECS = 600;

/** Slack on top of the land budget before a record stops contending. */
const QUEUE_DEAD_GRACE_SECS = 120;

/** Poll cadence while waiting for a slot. */
export const QUEUE_POLL_MS = 500;

/**
 * Extra wall clock beyond the agent budget a run may spend waiting. A
 * legitimate predecessor is bounded by its own `maxDurationSecs`; this
 * margin covers its build, land and cleanup. The parent's watchdog derives
 * from the same constant, so it can never fire inside the helper's legal
 * window (adversarial F4).
 */
export const QUEUE_TIMEOUT_MARGIN_SECS = 180;

/** Test hooks (documented in the README's "Testing hooks" table). */
export const QUEUE_TIMEOUT_ENV = "NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS";
export const QUEUE_POLL_ENV = "NAPKIN_DISTILL_QUEUE_POLL_MS";

/**
 * How long a run may wait before it fails as `failed:queue-timeout`. The
 * bound is derived from the run's own agent budget: the longest
 * legitimate predecessor is one run's budget plus its build and land
 * overhead.
 */
export function queueTimeoutMs(maxDurationSecs: number): number {
  const budget = Number.isFinite(maxDurationSecs)
    ? Math.max(1, Math.round(maxDurationSecs))
    : 600;
  return (budget + QUEUE_TIMEOUT_MARGIN_SECS) * 1000;
}

/**
 * How long a record may contend at all: a run can wait for its predecessor
 * (queue bound), then run its agent (budget), then build, land and clean up
 * (land budget), plus a grace.
 */
export function contenderLifetimeMs(maxDurationSecs: number): number {
  const budget = Number.isFinite(maxDurationSecs)
    ? Math.max(1, Math.round(maxDurationSecs))
    : 600;
  return (
    (queueTimeoutMs(budget) / 1000 +
      budget +
      QUEUE_LAND_BUDGET_SECS +
      QUEUE_DEAD_GRACE_SECS) *
    1000
  );
}

/** One contender as read from the cache root. */
export interface QueueContender {
  /** Absolute path of the run-state file. */
  statePath: string;
  state: DistillRunState;
  /** `Date.parse(queuedAt)`, or 0 when unparseable (sorted first). */
  queuedAtMs: number;
}

const RUN_STATE_STATES: ReadonlySet<string> = new Set([
  "queued",
  "waiting",
  "building",
  "running",
  "finished",
  "failed",
]);

/**
 * The structural check a contender must pass before it can reserve a slot.
 * Pure and cheap (no filesystem): every field the queue reads is validated,
 * including the two recomputed paths, so a truncated or foreign file cannot
 * contend. Deliberately NOT the full `validateRunState`: that one resolves
 * the vault through napkin (a directory walk) per record, and this runs on
 * every poll over every record — the helper still applies the strict check
 * before it touches anything.
 */
export function isQueueContender(state: DistillRunState): boolean {
  if (!state || typeof state !== "object") return false;
  if (!RUN_STATE_STATES.has(state.state)) return false;
  if (
    typeof state.branchName !== "string" ||
    !/^distill\/[0-9a-f]{6,32}-\d{6,}$/.test(state.branchName)
  ) {
    return false;
  }
  if (
    typeof state.queuedAt !== "string" ||
    Number.isNaN(Date.parse(state.queuedAt))
  ) {
    return false;
  }
  if (
    !Number.isSafeInteger(state.maxDurationSecs) ||
    state.maxDurationSecs <= 0 ||
    state.maxDurationSecs > 24 * 3600
  ) {
    return false;
  }
  if (
    typeof state.cacheRoot !== "string" ||
    typeof state.worktreePath !== "string" ||
    !path.isAbsolute(state.cacheRoot) ||
    !path.isAbsolute(state.worktreePath)
  ) {
    return false;
  }
  const suffix = state.branchName.slice("distill/".length);
  return state.worktreePath === path.join(state.cacheRoot, suffix);
}

/** One stat-cached record of a previous scan. */
export interface CachedContender {
  mtimeMs: number;
  size: number;
  /** Null when the file is not a contender (junk, expired, invalid). */
  contender: QueueContender | null;
}

/**
 * Every contender under the cache root. A waiter re-lists every 500 ms and
 * a long-lived vault accumulates records, so the scan is bounded on three
 * levels (adversarial F3):
 *
 *   1. one stat per entry, and a file past the pid-evidence decay is never
 *      parsed;
 *   2. a scan cache keyed by (path, mtime, size): only files that changed
 *      since the previous poll of THIS waiter are parsed again;
 *   3. nothing else is ever read — the queue never opens, writes or deletes
 *      a record.
 *
 * Measured on this branch: 4000 fresh records, 32 ms first pass, 4 ms per
 * subsequent pass with the cache.
 */
export function listQueue(
  cacheRoot: string,
  now = Date.now(),
  cache?: Map<string, CachedContender>,
): QueueContender[] {
  let names: string[];
  try {
    names = fs.readdirSync(cacheRoot);
  } catch {
    return [];
  }
  const out: QueueContender[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!name.endsWith(".request.json")) continue;
    const statePath = path.join(cacheRoot, name);
    seen.add(statePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(statePath);
    } catch {
      cache?.delete(statePath);
      continue;
    }
    const cached = cache?.get(statePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      if (cached.contender) out.push(cached.contender);
      continue;
    }
    let contender: QueueContender | null = null;
    if (now - stat.mtimeMs <= RUNSTATE_LIVE_PID_MAX_AGE_MS) {
      const state = readRunState(statePath);
      if (state && isQueueContender(state)) {
        const ms = Date.parse(state.queuedAt);
        contender = {
          statePath,
          state,
          queuedAtMs: Number.isNaN(ms) ? 0 : ms,
        };
        out.push(contender);
      }
    }
    cache?.set(statePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      contender,
    });
  }
  if (cache) {
    for (const key of cache.keys()) {
      if (!seen.has(key)) cache.delete(key);
    }
  }
  return out;
}

/** True when a record is terminal (finished or failed). */
export function isTerminal(state: DistillRunState): boolean {
  return state.state === "finished" || state.state === "failed";
}

/** Age of the record's current phase (falls back to `queuedAt`). */
function phaseAgeMs(state: DistillRunState, now: number): number {
  const iso =
    state.runningAt ?? state.buildingAt ?? state.waitingAt ?? state.queuedAt;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : now - parsed;
}

/**
 * True when the record's run may still hold a slot.
 *
 * Conservative in the safe direction: an unjudgeable fresh transition counts
 * as live (wait one poll) while a crashed holder never does. Two independent
 * bounds stop a recycled or crafted pid from wedging the queue forever: the
 * sweep's 24 h pid-evidence decay and the run's own lifetime (queue wait +
 * agent budget + land + grace).
 */
export function contenderIsLive(
  contender: QueueContender,
  now: number,
): boolean {
  const { state } = contender;
  if (isTerminal(state)) return false;
  if (!isQueueContender(state)) return false;
  const ageMs = now - contender.queuedAtMs;
  if (!Number.isFinite(ageMs)) return false;
  if (ageMs > RUNSTATE_LIVE_PID_MAX_AGE_MS) return false;
  if (ageMs > contenderLifetimeMs(state.maxDurationSecs)) return false;
  if (runStateHasLivePid(state)) return true;
  if (state.state === "queued") {
    // The wrapper may still be starting; no pid is recorded yet. Bounded by
    // the record's OWN queuedAt, never its mtime: a refresh loop on a
    // fresh-mtime/old-record file must not reserve a slot (adversarial F3).
    return ageMs < WRAPPER_START_GRACE_MS;
  }
  if (state.state === "waiting" || state.state === "building") {
    return phaseAgeMs(state, now) < QUEUE_TRANSITION_GRACE_MS;
  }
  // running with no live pid: the wrapper and helper are gone.
  return false;
}

/** The session key single-flight compares: the session, not the run. */
export function sessionKey(state: DistillRunState): string {
  if (state.parentSessionId && state.parentSessionId.length > 0) {
    return `session:${state.parentSessionId}`;
  }
  return `file:${state.sessionFile}`;
}

/** FIFO order: queuedAt, then the run id (unique) for a total order. */
function compareContenders(a: QueueContender, b: QueueContender): number {
  if (a.queuedAtMs !== b.queuedAtMs) return a.queuedAtMs - b.queuedAtMs;
  return a.state.branchName.localeCompare(b.state.branchName);
}

export interface QueueVerdict {
  ready: boolean;
  /** Live runs ahead of this one in FIFO order. */
  ahead: QueueContender[];
  /** Slot holders ahead of this one (state building or running). */
  slotHolders: QueueContender[];
  /** Live same-session runs ahead of this one. */
  sessionBlockers: QueueContender[];
}

/**
 * Pure decision: may `mine` start now?
 *
 * Admission is a single FIFO pass over the live runs ahead of `mine`:
 *
 *   - a run already `building`/`running` holds a slot;
 *   - a `queued`/`waiting` predecessor that is not blocked by an older run
 *     of its own session will take the next free slot, so it reserves one;
 *   - a predecessor blocked by an older run of its own session will not
 *     start yet, so it reserves nothing (that is what lets a second session
 *     in a logout storm proceed while a same-session pair waits).
 *
 * `mine` starts when fewer than `maxParallel` slots are reserved and no
 * older live run of its own session exists. A crashed or expired holder
 * fails `contenderIsLive`, so it reserves nothing and cannot wedge the
 * queue.
 */
export function evaluateQueue(args: {
  contenders: readonly QueueContender[];
  mine: QueueContender;
  maxParallel: number;
  now: number;
}): QueueVerdict {
  const ahead = args.contenders
    .filter(
      (c) =>
        c.statePath !== args.mine.statePath && contenderIsLive(c, args.now),
    )
    .filter((c) => compareContenders(c, args.mine) < 0)
    .sort(compareContenders);
  const slotHolders = ahead.filter(
    (c) => c.state.state === "building" || c.state.state === "running",
  );
  const mineKey = sessionKey(args.mine.state);
  const sessionBlockers = ahead.filter((c) => sessionKey(c.state) === mineKey);
  const seenSessions = new Set<string>();
  let reserved = 0;
  for (const contender of ahead) {
    const key = sessionKey(contender.state);
    const sessionBlocked = seenSessions.has(key);
    seenSessions.add(key);
    if (
      contender.state.state === "building" ||
      contender.state.state === "running"
    ) {
      reserved += 1;
      continue;
    }
    if (sessionBlocked) continue;
    reserved += 1;
  }
  return {
    ready:
      reserved < Math.max(1, args.maxParallel) && sessionBlockers.length === 0,
    ahead,
    slotHolders,
    sessionBlockers,
  };
}

/** Human-readable blocker list for the timeout hint. */
export function describeBlockers(verdict: QueueVerdict, limit = 3): string {
  const blocked = [
    ...new Set([...verdict.slotHolders, ...verdict.sessionBlockers]),
  ];
  if (blocked.length === 0) return "no live run in the way";
  const named = blocked
    .slice(0, limit)
    .map(
      (c) =>
        `${c.state.branchName} (state ${c.state.state}, queued ${c.state.queuedAt})`,
    )
    .join(", ");
  const rest = blocked.length - limit;
  return rest > 0 ? `${named}, and ${rest} more` : named;
}

export interface QueueWaitResult {
  ready: boolean;
  /** Why the wait ended, when it timed out. */
  verdict: QueueVerdict;
}

export interface QueueWaitOptions {
  cacheRoot: string;
  /** This run's state file. */
  statePath: string;
  maxParallel: number;
  timeoutMs: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => void;
  /** Override the scan (tests); the default keeps a per-wait cache. */
  list?: (
    cacheRoot: string,
    now?: number,
    cache?: Map<string, CachedContender>,
  ) => QueueContender[];
}

function sleepSync(ms: number): void {
  // The helper is a short-lived detached process with nothing else to do:
  // a blocking sleep keeps the wait loop trivial and cannot starve a
  // browser thread the way an event loop would not.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Wait until this run may start, or until the bound elapses. The caller
 * re-reads the run-state after the wait: the range (boundary/previous) must
 * be derived from the vault as it stands AFTER the predecessors landed.
 */
export function waitForQueueSlot(options: QueueWaitOptions): QueueWaitResult {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepSync;
  const list = options.list ?? listQueue;
  // Reuse parsed records across polls of this waiter: a long wait re-lists
  // every 500 ms and must not re-parse a vault's whole history each time.
  const scanCache = new Map<string, CachedContender>();
  const scan = (cacheRoot: string) => list(cacheRoot, now(), scanCache);
  const pollMs = Math.max(10, options.pollMs ?? queuePollMs());
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (;;) {
    const contenders = scan(options.cacheRoot);
    const mine = contenders.find((c) => c.statePath === options.statePath);
    if (!mine) {
      // The record vanished under us (swept or removed): treat as ready and
      // let the build fail loudly on its own next read.
      return {
        ready: true,
        verdict: {
          ready: true,
          ahead: [],
          slotHolders: [],
          sessionBlockers: [],
        },
      };
    }
    const verdict = evaluateQueue({
      contenders,
      mine,
      maxParallel: options.maxParallel,
      now: now(),
    });
    if (verdict.ready) return { ready: true, verdict };
    if (now() >= deadline) return { ready: false, verdict };
    sleep(Math.min(pollMs, Math.max(1, deadline - now())));
  }
}

/** Poll cadence, honouring the test hook. */
export function queuePollMs(): number {
  const raw = Number.parseInt(process.env[QUEUE_POLL_ENV] ?? "", 10);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return QUEUE_POLL_MS;
}

/** Wait bound, honouring the test hook. */
export function queueTimeoutFor(maxDurationSecs: number): number {
  const raw = Number.parseFloat(process.env[QUEUE_TIMEOUT_ENV] ?? "");
  if (Number.isFinite(raw) && raw >= 0) return raw * 1000;
  return queueTimeoutMs(maxDurationSecs);
}
