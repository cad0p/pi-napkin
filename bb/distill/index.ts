// Distill in bb: what durable/distill.ts asks of an app, spelled for pc-agentd, bb's agent service on a slice.
// Laid as durable/index.ts of the folder scripts/build-durable.mjs builds, beside the same distill.js Pi Roam loads.
// The fork is pc-agentd's own copy of the subagent engine's task (src/chatfork.ts there).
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
};

/** The entries bb writes for what somebody typed (pc-agentd src/inputs.ts): a turn, one in a shared space, a steer. */
const TYPED = ["pi.user", "pc.memberframe.input", "pc.steer"];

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
