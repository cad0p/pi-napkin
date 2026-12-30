/**
 * Which accounts a distill child asked in vain, from its own session file:
 * "fake reached its usage limit (resets 17:00 UTC); fake-2 is out of credit".
 *
 * The words are pi-fallback-provider's, which the chat's own "Switched from …"
 * line uses. It is bundled into create-workspace.mjs, so nobody has to install it.
 */
import {
  accountReason,
  classifyAccountError,
} from "@cad0p/pi-fallback-provider/classify";
import { forEachSessionLine } from "./session-fork";

/** The accounts that failed since the last answer or message, in order; "" when none did. */
export function failedAccounts(sessionFile: string, now = Date.now()): string {
  const failed = new Map<string, string>();
  forEachSessionLine(sessionFile, (line) => {
    let message: {
      role?: string;
      provider?: string;
      stopReason?: string;
      errorMessage?: string;
    };
    try {
      message = JSON.parse(line)?.message ?? {};
    } catch {
      return;
    }
    if (message.role !== "assistant" && message.role !== "user") return;
    if (message.role === "user" || message.stopReason !== "error") {
      failed.clear();
      return;
    }
    const { provider = "the model", errorMessage } = message;
    failed.set(
      provider,
      `${provider} ${accountReason(classifyAccountError(errorMessage), errorMessage, now)}`,
    );
  });
  return [...failed.values()].join("; ");
}
