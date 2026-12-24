// Distill in Pi Roam: what durable/distill.ts asks of an app, spelled for this one. The fork is the
// subagent engine's (@cad0p/pi-subagents-tintinweb, pc.subagents), so a chat lists it with its helpers.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
  admitBySessionAccess,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  HarnessPlugins,
  SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { DistillControl } from "./contract.ts";
import { distill } from "./distill.js";
import { distillPlugin } from "./plugin.ts";

const env = (name: string): string => process.env[name] ?? "";

export default defineFacet((host) => {
  /** The commands by hand, over the extension the harness was given. */
  let byHand:
    | Record<"run" | "toggle", (tx: unknown, chat: unknown) => Promise<boolean>>
    | undefined;
  contribute(host, distillPlugin.id("task"), (self) => {
    const harness = self.registry(SessionHarness);
    const session = String(self.registry(WorkerRuntime).value.session);
    const docs =
      env("PC_VAULT_DIR") || (env("PC_PERSON_HOME") || env("HOME")) + "/docs";
    const extension = distill({
      name: "pc.distill",
      vaultPath: docs,
      land: () => [
        env("PC_DISTILL_LAND") || "/usr/local/lib/pc-distill/pc-distill-land",
        "--docs",
        docs,
      ],
      quietMs: Number(env("PC_NOTES_QUIET_MS")) || undefined,
      tools:
        "Read with kb_search, kb_read, kb_outline, read, grep, find and ls, in a codemode script (tools.kb_search({ query })) where they are not offered as tools of their own. Every other tool is refused here, so don't try them.",
      // A script's own calls are asked for one by one, so code mode opens nothing else.
      allow: [
        "codemode",
        "kb_search",
        "kb_read",
        "kb_outline",
        "read",
        "grep",
        "find",
        "ls",
      ],
      person: (entry: any) => entry?.data?.author?.kind === "person",
      chat: () => {
        const here = harness.value?.objects?.here as
          | { info?: { value?: { name?: string } } }
          | undefined;
        return { name: String(here?.info?.value?.name ?? ""), id: session };
      },
      log: (message: string) => console.log("pc.distill: " + message),
    });
    byHand = extension.byHand;
    self.contribute(HarnessPlugins, [extension as never]);
  });
  host.serve(
    DistillControl,
    ({ conversation }, _principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const ask = async (what: "run" | "toggle", ctx: any) => {
        const open = harness.value;
        if (open === undefined || byHand === undefined)
          throw new Error("The chat is still starting. Try again in a moment.");
        const chat = await open.durable.conversation(
          conversationId(conversation),
          ctx,
        );
        if (chat === undefined) throw new Error("This chat is gone.");
        const act = byHand[what];
        return open.durable.commit((tx) => act(tx, chat), ctx);
      };
      return {
        run: async (_args, ctx) => ({ started: await ask("run", ctx) }),
        toggle: async (_args, ctx) => ({ on: await ask("toggle", ctx) }),
      };
    },
    { admit: admitBySessionAccess(DistillControl) },
  );
});
