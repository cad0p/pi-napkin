// The CLI's /distill and /distill-auto-this-session in a chat: typed there as in the CLI, and in the command menu
// (Cmd+K). Pi Roam has no registry for typed commands: pc-tenant's patch page-commands reads one at the send, and says
// which chat it was typed in. Without the patch the command menu is what is left.
//
// A side part is what gives a plugin commands in a chat's own scope. This one shows nothing, and no menu offers it.
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import {
  type Command,
  command,
  plugin,
  TerminalIcon,
  useAction,
  useCommand,
  useHeld,
} from "@earendil-works/pi-roam/v1/web";
import {
  SessionParts,
  type SideCommandsProps,
  sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect } from "react";
import { DistillControl } from "./contract.ts";
import { distillPlugin, messages } from "./plugin.ts";

const RunNow: Command = {
  id: distillPlugin.id("run"),
  title: messages.message("run"),
};
const Toggle: Command = {
  id: distillPlugin.id("toggle"),
  title: messages.message("toggle"),
};
const Part = plugin("pc.distill").sidePart<undefined>("commands");
const NO_READ = [] as const;

const TYPED = Symbol.for("pi.composer-commands");
type Typed = (
  args: string,
  chat?: { readonly conversation: unknown },
) => Promise<void>;
type Act = (what: "run" | "auto", to: string) => Promise<void>;
/** The chats this page shows, by conversation: a command typed in one must not act on another. */
const shown = new Map<string, Act>();

const typed =
  (what: "run" | "auto"): Typed =>
  async (args, chat) => {
    const only = shown.size === 1 ? [...shown.values()][0] : undefined;
    const act =
      chat === undefined ? only : shown.get(String(chat.conversation));
    if (act === undefined)
      throw new Error("This chat can't be saved from here.");
    await act(what, args);
  };
const NAMES: readonly (readonly [string, Typed])[] = [
  ["distill", typed("run")],
  ["distill-auto-this-session", typed("auto")],
];
function takeNames(): void {
  const page = globalThis as { [TYPED]?: Map<string, Typed> };
  page[TYPED] ??= new Map();
  for (const [name, run] of NAMES) page[TYPED].set(name, run);
}

/** What came of it is said by a line in the chat, so nothing is shown here. */
function Commands({ session, conversation }: SideCommandsProps<undefined>) {
  const hold = useHeld(DistillControl, { session, conversation }, NO_READ);
  const chat = hold.kind === "ready" ? hold.held.can.send : undefined;
  const action = useAction(chat);
  const { run } = action;
  useCommand(RunNow, chat && (() => run((ctx) => chat.run({}, ctx))));
  useCommand(Toggle, chat && (() => run((ctx) => chat.auto({ to: "" }, ctx))));
  const id = String(conversation);
  useEffect(() => {
    if (chat === undefined) return;
    const act: Act = async (what, to) => {
      const result = await run((ctx) =>
        what === "run" ? chat.run({}, ctx) : chat.auto({ to }, ctx),
      );
      if (result.kind === "failed") throw new Error(result.error);
    };
    shown.set(id, act);
    takeNames();
    return () => {
      if (shown.get(id) === act) shown.delete(id);
    };
  }, [id, chat, run]);
  return null;
}

export function distillCommands(self: FacetSelf): void {
  command(self, RunNow);
  command(self, Toggle);
  self.contribute(SessionParts, [
    sidePart({
      token: Part,
      title: messages.message("run"),
      icon: TerminalIcon,
      component: () => null,
      opens: "open",
      commands: Commands,
    }),
  ]);
}
