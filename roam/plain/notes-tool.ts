// The napkin-context extension for one call in a plain Pi Roam. The same answers as in the pi CLI, but for a chat whose
// folder is in no vault: there a tool's call is told in one sentence.
import { answer } from "../../extensions/napkin-context/one-call.ts";
import { vaultOf } from "./vault.ts";

export async function answerHere(
  request: { op?: string; tool?: string; params?: unknown },
  cwd: string,
): Promise<Record<string, unknown>> {
  // "message" knows by itself: nothing for the model, and a line for the person whose notes folder is gone.
  if (request.op !== "tools" && request.op !== "message") {
    const vault = vaultOf(cwd);
    if ("why" in vault) {
      const text = "The notes can't be read: " + vault.why + ".";
      if (request.op === "call") return { content: [{ type: "text", text }] };
      return request.op === "prompt" ? {} : { messages: [] };
    }
  }
  return answer(request, cwd);
}
