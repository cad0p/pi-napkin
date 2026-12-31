import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NAPKIN_TYPED_CUSTOM_TYPE } from "../shared/custom-types";
import { sessionRecordsSubagentRole } from "./session-eligibility";

/**
 * What the person typed of an input, or undefined when they typed none of it. pi puts the text of skills, prompt
 * templates, files (`pi @file`) and stdin into the same message, so a message alone doesn't say it.
 */
export function typedOf(
  input: { text: string; source?: string },
  mode: string | undefined,
  args: readonly string[],
): string | undefined {
  // An extension's text, or an app's that drives pi: nobody says who wrote it.
  if (input.source !== "interactive") return undefined;
  const files =
    input.text.startsWith("<file name=") &&
    args.some((one) => one.startsWith("@"));
  if (mode === "tui" && !files) return input.text;
  // Started with its message: that is an argument of its own, and pi puts files and stdin before it.
  return args
    .filter((one) => one !== "" && input.text.endsWith(one))
    .sort((a, b) => b.length - a.length)[0];
}

/** Keeps what the person types beside each message, for the check of a distill's changes (child-guard.ts). */
export function keepTyped(pi: ExtensionAPI): void {
  if (process.env.NAPKIN_DISTILL_NO_RECURSE) return;
  pi.on("input", (event, ctx) => {
    // A subagent's task is another agent's text.
    if (sessionRecordsSubagentRole(ctx.sessionManager)) return;
    const text = typedOf(event, ctx.mode, process.argv.slice(2));
    if (text !== undefined) pi.appendEntry(NAPKIN_TYPED_CUSTOM_TYPE, { text });
  });
}
