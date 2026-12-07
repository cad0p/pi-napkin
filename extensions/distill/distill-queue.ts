/**
 * The per-vault distill queue (r3 §9 Q5 (b)): at most `distill.maxParallel`
 * runs at a time, FIFO by `queuedAt`, and one run per session at a time.
 *
 * The queue has no daemon and no lock file. The run-state records the
 * parent already writes ARE the queue: every `<run>.request.json` in the
 * per-vault cache root is a contender, ordered by `queuedAt` then branch
 * name (both stable, so two processes sort identically). A run may start
 * when fewer than `maxParallel` runs ahead of it in that order are live
 * slot holders, and no live run of the same session is ahead of it.
 *
 * Liveness is the same token the sweep uses: `runStateHasLivePid` (wrapper
 * or build pid alive) plus the wrapper-start grace for a request whose
 * wrapper has not recorded a pid yet. A crashed holder has no live pid and
 * therefore holds no slot, so the queue drains instead of wedging.
 *
 * The wait happens here, in the detached build helper — never in pi — so
 * pi's shutdown path still returns to the shell immediately and a run can
 * queue after its parent exited.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  type DistillRunState,
  readRunState,
  runStateHasLivePid,
  WRAPPER_START_GRACE_MS,
} from "./distill-workspace";

/** Default cap on concurrent runs per vault (`distill.maxParallel`). */
export const DEFAULT_MAX_PARALLEL = 4;

/** Upper bound accepted from config, matching the run-state validator. */
export const MAX_MAX_PARALLEL = 64;

/**
 * How long a `waiting` / `building` record with no recorded owner pid may
 * count as live. Only covers the transition write itself (atomic, so this
 * is microscopic); a real owner records a pid in the same write.
 */
const QUEUE_TRANSITION_GRACE_MS = 15_000;

/** Poll cadence while waiting for a slot. */
export const QUEUE_POLL_MS = 500;

/**
 * Extra wall clock beyond the agent budget a run may spend waiting. A
 * legitimate predecessor is bounded by its own `maxDurationSecs`; this
 * margin covers its build, land and cleanup.
 */
export const QUEUE_TIMEOUT_MARGIN_SECS = 180;

/** Test hooks (documented in the README's "Testing hooks" table). */
export const QUEUE_TIMEOUT_ENV = "NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS";
export const QUEUE_POLL_ENV = "NAPKIN_DISTILL_QUEUE_POLL_MS";

/** Clamp a config value into the accepted range. */
export function resolveMaxParallel(value: unknown): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_MAX_PARALLEL;
  const rounded = Math.round(n);
  if (rounded < 1) return 1;
  if (rounded > MAX_MAX_PARALLEL) return MAX_MAX_PARALLEL;
  return rounded;
}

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

/** One contender as read from the cache root. */
export interface QueueContender {
  /** Absolute path of the run-state file. */
  statePath: string;
  state: DistillRunState;
  /** `Date.parse(queuedAt)`, or 0 when unparseable (sorted first). */
  queuedAtMs: number;
}

/** Every readable run-state record under the cache root. */
export function listQueue(cacheRoot: string): QueueContender[] {
  let names: string[];
  try {
    names = fs.readdirSync(cacheRoot);
  } catch {
    return [];
  }
  const out: QueueContender[] = [];
  for (const name of names) {
    if (!name.endsWith(".request.json")) continue;
    const statePath = path.join(cacheRoot, name);
    const state = readRunState(statePath);
    if (!state) continue;
    const ms = Date.parse(state.queuedAt);
    out.push({ statePath, state, queuedAtMs: Number.isNaN(ms) ? 0 : ms });
  }
  return out;
}

/** True when a record is terminal (finished or failed). */
export function isTerminal(state: DistillRunState): boolean {
  return state.state === "finished" || state.state === "failed";
}

/**
 * True when the record's run is still live. Deliberately conservative in
 * the safe direction: an unjudgeable fresh transition counts as live
 * (wait one poll) while a crashed holder never does, so a dead pid can
 * neither wedge the queue nor free a slot that is in use.
 */
export function contenderIsLive(
  contender: QueueContender,
  now: number,
): boolean {
  const { state } = contender;
  if (isTerminal(state)) return false;
  if (runStateHasLivePid(state)) return true;
  let ageMs = Number.POSITIVE_INFINITY;
  try {
    ageMs = now - fs.statSync(contender.statePath).mtimeMs;
  } catch {
    ageMs = Number.POSITIVE_INFINITY;
  }
  if (state.state === "queued") {
    // The wrapper may still be starting; no pid is recorded yet.
    return ageMs < WRAPPER_START_GRACE_MS;
  }
  if (state.state === "waiting" || state.state === "building") {
    // A pid is recorded in the same atomic write as the state, so this is
    // only the microscopic window of a foreign reader.
    return ageMs < QUEUE_TRANSITION_GRACE_MS;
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
  /** Live runs ahead of this one in FIFO order (a running subset holds slots). */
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
 * older live run of its own session exists. A crashed holder fails
 * `contenderIsLive`, so it reserves nothing and cannot wedge the queue.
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
export function describeBlockers(verdict: QueueVerdict): string {
  const blocked = [
    ...new Set([...verdict.slotHolders, ...verdict.sessionBlockers]),
  ];
  if (blocked.length === 0) return "no live run in the way";
  return blocked
    .map(
      (c) =>
        `${c.state.branchName} (state ${c.state.state}, queued ${c.state.queuedAt})`,
    )
    .join(", ");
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
  list?: (cacheRoot: string) => QueueContender[];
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
  const pollMs = Math.max(10, options.pollMs ?? queuePollMs());
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (;;) {
    const contenders = list(options.cacheRoot);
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
