// The vault in Pi Roam: what durable/context.ts asks of an app, spelled for this one.
import {
  type Context,
  contribute,
  defineFacet,
} from "@earendil-works/pi-roam/v1";
import {
  type ConversationKey,
  conversationId,
  conversationKey,
} from "@earendil-works/pi-roam/v1/harness";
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

/** Where pi-tree-navigator asks, by name, what the model is told after a rewind. */
const REWOUND = Symbol.for("pi-tree-navigator.rewound");
type Rewound = (
  conversation: ConversationKey,
  shown: readonly string[],
  context: Context,
) => Promise<string | undefined>;
/** The name of the overview's message in the pi CLI. */
const NAME = "napkin-context";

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
      chat: async (id, context) => {
        const open = harness.value;
        if (open === undefined) return undefined;
        const at = await open.location(conversationKey(id as never), context);
        const env = at && (await open.env(at, context));
        const conversation = await open.durable.conversation(
          id as never,
          context,
        );
        return env && conversation ? { env, conversation } : undefined;
      },
      log: (message: string) => console.log("pc.napkin: " + message),
    });
    const door = globalThis as { [REWOUND]?: Map<string, Rewound> };
    door[REWOUND] ??= new Map();
    const asked = door[REWOUND];
    const rewound: Rewound = (conversation, shown, context) =>
      extension.rewound(conversationId(conversation), shown, context);
    self.open(
      async () => {
        asked.set(NAME, rewound);
      },
      () => {
        // After an update the new one may stand there already.
        if (asked.get(NAME) === rewound) asked.delete(NAME);
      },
    );
    self.contribute(HarnessPlugins, [
      {
        ...extension,
        // Offered to the model itself, as in the CLI; else Pi Roam gives them to code mode's scripts alone.
        tools: extension.tools.map((tool) => ({ ...tool, direct: true })),
      } as never,
    ]);
  });
});
