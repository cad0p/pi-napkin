// The napkin-context extension for one call in a plain Pi Roam. The same answers as in the pi CLI, but for a chat whose
// folder is in no vault: there the CLI says nothing at the start, and so does this; a tool's call is told in one sentence.
import { findVault } from "@cad0p/napkin/vault";
import { answer } from "../../extensions/napkin-context/one-call.ts";

export const NO_NOTES =
  'There is no notes folder for this chat. The person can make one with "npx @cad0p/napkin init" in the folder for their notes, or name one in ~/.config/napkin/config.json as {"vault": "/path/to/notes"}.';

export async function answerHere(
  request: { op?: string; tool?: string; params?: unknown },
  cwd: string,
): Promise<Record<string, unknown>> {
  if (request.op !== "tools")
    try {
      findVault(cwd);
    } catch {
      if (request.op === "call")
        return { content: [{ type: "text", text: NO_NOTES }] };
      return request.op === "prompt" ? {} : { messages: [] };
    }
  return answer(request, cwd);
}
