/**
 * When a session is distilled by itself, in every host: once it has been quiet for almost as long as its provider keeps
 * the prompt cache, so that the fork still reads the conversation from there, and not more often than an idle session
 * would do anything else by itself. Both numbers are @cad0p/pi-background-work's, which other extensions wait by too.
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

export type DistillWait = {
  /** How long the session must be quiet: until just before its prompt leaves the cache. */
  readonly quietMs: number;
  /** The least time between two runs: `maxBackgroundWait`. */
  readonly everyMs: number;
};

export function distillWait(options: {
  readonly cwd: string;
  readonly agentDir?: string;
  /** The session's model, as pi has it (`ctx.model`). */
  readonly model?: PromptCacheModel;
}): DistillWait {
  const lifetime = promptCacheLifetime(options.model) ?? UNKNOWN_LIFETIME;
  return {
    // "off": the moment pi would refresh the cache at the latest, whether or not it does.
    quietMs: backgroundWaitForLifetime(lifetime, "off") * MINUTE,
    everyMs:
      readBackgroundWorkPolicy(options).policy.maxBackgroundWait * MINUTE,
  };
}

/** When the next run may start. */
export function dueAt(
  session: { readonly activeAt: number; readonly ranAt: number },
  wait: DistillWait,
): number {
  return Math.max(
    session.activeAt + wait.quietMs,
    session.ranAt + wait.everyMs,
  );
}
