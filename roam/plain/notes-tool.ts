// The napkin-context extension for one call in a plain Pi Roam. The same answers as in the pi CLI, but for a tool called
// where there is no vault: that is told in one sentence.
import { answer } from "../../extensions/napkin-context/one-call.ts";
import { vaultOf } from "./vault.ts";

export async function answerHere(
  request: { op?: string; tool?: string; params?: unknown },
  cwd: string,
): Promise<Record<string, unknown>> {
  if (request.op === "call") {
    const vault = vaultOf(cwd);
    if ("why" in vault) {
      const text = "The notes can't be read: " + vault.why + ".";
      return { content: [{ type: "text", text }] };
    }
  }
  return answer(request, cwd);
}
