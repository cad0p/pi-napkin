/**
 * When a session is distilled by itself, in every host. Two moments, whichever comes first:
 *
 * - It has been quiet for almost as long as its provider keeps the prompt cache, so that the fork still reads the
 *   conversation from there; not more often than an idle session would do anything else by itself. Both numbers are
 *   @cad0p/pi-background-work's, which other extensions wait by too.
 * - What was said has waited for the vault's `distill.intervalMinutes`: a session that is never quiet is saved while it
 *   works, also inside a tool call.
 */
import {
  backgroundWaitForLifetime,
  type PromptCacheModel,
  promptCacheLifetime,
  readBackgroundWorkPolicy,
} from "@cad0p/pi-background-work/policy";

const MINUTE = 60_000;
/** Minutes a provider that names no lifetime is taken to keep a prompt: Anthropic's and OpenAI's shortest. */
const UNKNOWN_LIFETIME = 5;
/** `distill.intervalMinutes` where a vault sets none, or no number of minutes. */
export const INTERVAL_MINUTES = 60;

export type DistillWait = {
  /** How long the session must be quiet: until just before its prompt leaves the cache. */
  readonly quietMs: number;
  /** The least time between two runs of a quiet session: `maxBackgroundWait`. */
  readonly everyMs: number;
  /** The longest that words wait for a run while the session is never quiet: `distill.intervalMinutes`. */
  readonly latestMs: number;
};

export function distillWait(options: {
  readonly cwd: string;
  readonly agentDir?: string;
  /** The session's model, as pi has it (`ctx.model`). */
  readonly model?: PromptCacheModel;
  /** The vault's `distill.intervalMinutes`, as its config has it. */
  readonly intervalMinutes?: unknown;
}): DistillWait {
  const lifetime = promptCacheLifetime(options.model) ?? UNKNOWN_LIFETIME;
  const minutes = Number(options.intervalMinutes);
  return {
    // "off": the moment pi would refresh the cache at the latest, whether or not it does.
    quietMs: backgroundWaitForLifetime(lifetime, "off") * MINUTE,
    everyMs:
      readBackgroundWorkPolicy(options).policy.maxBackgroundWait * MINUTE,
    latestMs:
      (Number.isFinite(minutes) && minutes > 0 ? minutes : INTERVAL_MINUTES) *
      MINUTE,
  };
}

/** What a session has done, as times; 0 for never. */
export type DistillTimes = {
  /** Its last request to the model: the prompt cache lives from there. */
  readonly activeAt: number;
  /** When its last run began. */
  readonly ranAt: number;
  /** When a run was last tried: it may have found nothing new, or no place. */
  readonly triedAt: number;
  /** The first request that no run has seen, or that a failed one saw: since then something is unsaved. */
  readonly unsavedAt: number;
};

/** When a run starts at the latest, whatever the session is doing. */
export function latestAt(times: DistillTimes, wait: DistillWait): number {
  return times.unsavedAt === 0
    ? Number.POSITIVE_INFINITY
    : Math.max(times.unsavedAt, times.triedAt) + wait.latestMs;
}

/** When the next run may start in a session that does nothing. */
export function dueAt(times: DistillTimes, wait: DistillWait): number {
  // A try is repeated once per wait; sooner only if something was asked since.
  const ranAt = times.activeAt > times.triedAt ? times.ranAt : times.triedAt;
  return Math.min(
    Math.max(times.activeAt + wait.quietMs, ranAt + wait.everyMs),
    latestAt(times, wait),
  );
}
