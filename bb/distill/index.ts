// Distill in bb: what durable/distill.ts asks of an app, spelled for pc-agentd, bb's agent service on a slice.
// Laid as durable/index.ts of the folder scripts/build-durable.mjs builds, beside the same distill.js Pi Roam loads.
// The fork is pc-agentd's own copy of the subagent engine's task (src/chatfork.ts there).
//
// ONLY WHILE THE OWNER IS ALONE HERE. bb has one account for everybody and keeps no author with a message: what a member
// writes is stored like the owner's, and the name bb draws under a message comes from whichever open page saw it first.
// So a chat that ran while somebody else could write here is never saved to the owner's notes, also not after they
// left (durable/distill.ts, others). Pi Roam knows whose a chat is and goes on saving the owner's.
import { request } from "node:http";
import { distill } from "../distill.js";

type Host = {
  log(message: string): void;
  notice(message: string, level?: "info" | "warning" | "error"): void;
  readonly home: string;
  readonly conversation: {
    (
      conversationId: string,
    ): { notice(line: { text: string }): Promise<void> } | undefined;
    name(conversationId: string): string | undefined;
  };
  readonly harness: {
    open():
      | {
          snapshot(
            doc: unknown,
            id: number,
            context: unknown,
          ): Promise<unknown>;
        }
      | undefined;
    readonly context: unknown;
  };
};

/** The entries bb writes for what somebody typed (pc-agentd src/inputs.ts): a turn, one in a shared space, a steer. */
const TYPED = ["pi.user", "pc.memberframe.input", "pc.steer"];

/** What the owner reads in the log, once each time the service starts. */
const SHARED =
  "Chats here aren't saved to your notes while other people are on your piercloud. Pi Roam still saves yours.";
const UNKNOWN =
  "Chats here aren't saved to your notes, because it could not be read whether other people are on your piercloud. Pi Roam still saves yours.";

/** Whether the owner is alone on this piercloud: a yes or a no from the slice's person helper (pc-person), never the list. */
function alone(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const asked = request(
      {
        agent: false,
        socketPath:
          process.env.PC_AGENT_PERSON_SOCKET || "/run/pc-person/person.sock",
        path: "/person/alone",
        timeout: 5000,
      },
      (answer) => {
        let text = "";
        answer.setEncoding("utf8");
        answer.on("data", (more: string) => {
          text = (text + more).slice(0, 4096);
        });
        answer.on("error", reject);
        answer.on("end", () => {
          try {
            const said = JSON.parse(text).alone;
            if (answer.statusCode === 200 && typeof said === "boolean")
              resolve(said);
            else reject(new Error(`it answered ${answer.statusCode}`));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    asked.on("timeout", () => asked.destroy(new Error("it did not answer")));
    asked.on("error", reject);
    asked.end();
  });
}

/** pc-agentd's record of an agent's chat (src/agentrequest.ts there, HELPER_DOC). */
const HelperDoc = {
  definition: {
    kind: "pc.helper",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ helper: null }),
    checkpointWhen: () => true,
  },
};

/** What Pi Roam's own line says (roam/distill/web.tsx), as words. */
function words(line: { paths?: string[]; failed?: string; again?: boolean }) {
  if (line.failed !== undefined)
    return (
      "Not saved to your notes: " +
      line.failed +
      "." +
      (line.again === true ? " It is tried again by itself." : "")
    );
  const names = (line.paths ?? []).map((path) =>
    path.endsWith("/daily")
      ? "today's note"
      : path.replace(/\.md$/, "").split("/").at(-1),
  );
  return "Saved to your notes: " + names.join(", ");
}

export default function factory(host: Host) {
  const docs =
    process.env.PC_VAULT_DIR ||
    `${process.env.PC_PERSON_HOME || host.home}/docs`;
  const said = new Set<string>();
  const others = async () => {
    let why = UNKNOWN;
    // The mark is for good, so a helper that is just being restarted is asked again first.
    for (const wait of [0, 1000, 3000]) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        if (await alone()) return undefined;
        why = SHARED;
        break;
      } catch (error) {
        if (wait === 3000)
          host.log(`pc.distill: the person helper: ${String(error)}`);
      }
    }
    if (!said.has(why)) host.log(`pc.distill: ${why}`);
    said.add(why);
    return {
      why: why === SHARED ? "other people are here" : "who is here is unknown",
      lasting: true,
    };
  };
  const { byHand: _byHand, ...extension } = distill({
    name: "pc.distill",
    vaultPath: docs,
    land: () => [
      process.env.PC_DISTILL_LAND ||
        "/usr/local/lib/pc-distill/pc-distill-land",
      "--docs",
      docs,
    ],
    quietMs: Number(process.env.PC_NOTES_QUIET_MS) || undefined,
    person: (entry: { kind?: unknown }) => TYPED.includes(String(entry?.kind)),
    others,
    // An agent's first message is stored like a person's; the pi CLI writes no notes from an agent's chat either.
    helper: async (conversation: unknown) => {
      const kept = (await host.harness
        .open()
        ?.snapshot(HelperDoc, Number(conversation), host.harness.context)) as
        | { helper?: unknown }
        | undefined;
      return (kept?.helper ?? null) !== null;
    },
    // One store holds every chat of this bb, so a conversation's number is a name of its own.
    chat: (conversation: unknown) => ({
      name: host.conversation.name(String(conversation)) ?? "",
      id: "bb",
    }),
    // bb draws no entry of a plugin: the line is said once more, as bb's own quiet line.
    told: (conversation: unknown, line: Parameters<typeof words>[0]) => {
      host
        .conversation(String(conversation))
        ?.notice({ text: words(line) })
        .catch((error) => host.log("pc.distill: line: " + String(error)));
    },
    log: (message: string) => host.log(`pc.distill: ${message}`),
  });
  return extension;
}
