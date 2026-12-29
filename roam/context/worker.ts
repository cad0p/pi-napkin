// The vault in Pi Roam: what durable/context.ts asks of an app, spelled for this one.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
  HarnessPlugins,
  SessionHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { napkinContext } from "./context.js";
import { contextPlugin } from "./plugin.ts";

const env = (name: string): string => process.env[name] ?? "";
/** Where a slice looks for the vault when the chat's folder is in none, as for the distill. */
const docs =
  env("PC_VAULT_DIR") || `${env("PC_PERSON_HOME") || env("HOME")}/docs`;

export default defineFacet((host) => {
  contribute(host, contextPlugin.id("vault"), (self) => {
    const harness = self.registry(SessionHarness);
    const extension = napkinContext({
      name: "pc.napkin",
      // In the chat's zone, as its other tools: the vault's index is written by whoever may write the vault.
      command: () => [
        env("PC_NAPKIN_CONTEXT") ||
          "/usr/local/lib/pc-distill/pc-napkin-context",
        "--docs",
        docs,
      ],
      commit: (change, context) =>
        harness.value?.durable.commit(change as never, context),
      log: (message: string) => console.log("pc.napkin: " + message),
    });
    self.contribute(HarnessPlugins, [
      {
        ...extension,
        // Offered to the model itself, as in the CLI; else Pi Roam gives them to code mode's scripts alone.
        tools: extension.tools.map((tool) => ({ ...tool, direct: true })),
      } as never,
    ]);
  });
});
