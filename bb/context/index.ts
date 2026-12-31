// The vault in bb: what durable/context.ts asks of an app, spelled for pc-agentd, bb's agent service on a slice.
// Laid as durable/index.ts of the folder scripts/build-context.mjs builds, beside the same context.js Pi Roam loads.
import { napkinContext } from "../context.js";

type Host = {
  log(message: string): void;
  readonly home: string;
  readonly conversation: (
    conversationId: string,
  ) => { notice(line: { text: string }): Promise<void> } | undefined;
  on(
    event: "session_start",
    handler: (
      event: { conversationId: string },
      api: { tx?: unknown },
    ) => unknown,
  ): () => void;
};

export default function factory(host: Host) {
  const docs =
    process.env.PC_VAULT_DIR ||
    `${process.env.PC_PERSON_HOME || host.home}/docs`;
  const {
    bring: _bring,
    start,
    rewound: _rewound,
    ...extension
  } = napkinContext({
    name: "pc.napkin",
    command: () => [
      process.env.PC_NAPKIN_CONTEXT ||
        "/usr/local/lib/pc-distill/pc-napkin-context",
      "--docs",
      docs,
    ],
    // The overview starts in the commit that makes the chat (below), as in a pi session; this host gives no other.
    commit: () => undefined,
    log: (message: string) => host.log(`pc.napkin: ${message}`),
    // bb draws no entry of a plugin: the line is said as bb's own quiet line.
    told: (conversation: unknown, line: string) => {
      host
        .conversation(String(conversation))
        ?.notice({ text: line })
        .catch((error) => host.log("pc.napkin: line: " + String(error)));
    },
  });
  // The id comes as text, and the store wants its number.
  const off = host.on("session_start", (event, api) =>
    api.tx === undefined
      ? undefined
      : start(api.tx, Number(event.conversationId)),
  );
  return { ...extension, stop: off };
}
