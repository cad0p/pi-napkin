// The CLI's /distill and /distill-auto-this-session in a chat: typed there as in the CLI, and in the command menu
// (Cmd+K). Pi Roam has no registry for typed commands: pc-tenant's patch page-commands reads one at the send. Without the
// patch the command menu is what is left.
//
// A side part is what gives a plugin commands in a chat's own scope. This one shows nothing, and no menu offers it.
import type { FacetSelf } from "@earendil-works/pi-roam/v1";
import {
  type Command,
  command,
  pageHold,
  plugin,
  TerminalIcon,
  useAction,
  useCommand,
  useHeld,
  useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { CommandGroup } from "@earendil-works/pi-roam/v1/web/commands";
import {
  CommandMenu,
  type CommandMenuValue,
} from "@earendil-works/pi-roam/v1/web/kit";
import {
  SessionParts,
  type SideCommandsProps,
  sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect } from "react";
import { DistillControl } from "./contract.ts";
import { distillPlugin, messages, NOT_HERE } from "./plugin.ts";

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
type Typed = (args: string) => Promise<void>;
type Act = (what: "run" | "auto", to: string) => Promise<void>;
/** The chats this page shows. The patch doesn't say where a command was typed, so with two of them none is guessed. */
const shown = new Set<Act>();
/**
 * How many chats with this side part are on the page, ready or not. None: the start page, where no chat has begun, or a
 * view of a chat that shows no side parts.
 */
let boxes = 0;
let menu: CommandMenuValue | undefined;

/**
 * The start page's box is emptied by a typed command and shows nothing of its failure, so a person would believe that
 * saving is off. It is said on a page of the command menu, which stays until it is closed; the browser says it while
 * that menu isn't there.
 */
function sayNotHere(): void {
  if (menu === undefined) {
    globalThis.alert(NOT_HERE);
    return;
  }
  menu.open(
    <CommandGroup title={messages.message("notHere")}>{null}</CommandGroup>,
  );
}

/** Keeps the page's command menu at hand for a command typed where no chat is, and the names while Distill is on. */
function MenuAtHand() {
  const now = useRegistry(CommandMenu);
  useEffect(() => {
    takeNames();
    return dropNames;
  }, []);
  useEffect(() => {
    menu = now;
    return () => {
      menu = undefined;
    };
  }, [now]);
  return null;
}

const typed =
  (what: "run" | "auto"): Typed =>
  async (args) => {
    if (boxes === 0) return sayNotHere();
    const [act, another] = shown;
    if (act === undefined)
      throw new Error(
        "Distill is not ready in this chat yet. Try again in a moment.",
      );
    if (another !== undefined)
      throw new Error("Two chats are open here. Close one and send it again.");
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
/** Distill was turned off: what is typed goes to the agent again. A newer Distill's names stay. */
function dropNames(): void {
  const page = globalThis as { [TYPED]?: Map<string, Typed> };
  for (const [name, run] of NAMES)
    if (page[TYPED]?.get(name) === run) page[TYPED].delete(name);
}

/** What came of it is said by a line in the chat, so nothing is shown here. */
function Commands({ session, conversation }: SideCommandsProps<undefined>) {
  const hold = useHeld(DistillControl, { session, conversation }, NO_READ);
  const chat = hold.kind === "ready" ? hold.held.can.send : undefined;
  const action = useAction(chat);
  const { run, overlap } = action;
  useEffect(() => {
    boxes++;
    return () => {
      boxes--;
    };
  }, []);
  useCommand(RunNow, chat && (() => run((ctx) => chat.run({}, ctx))));
  useCommand(Toggle, chat && (() => run((ctx) => chat.auto({ to: "" }, ctx))));
  useEffect(() => {
    if (chat === undefined) return;
    const act: Act = async (what, to) => {
      const result = await overlap((ctx) =>
        what === "run" ? chat.run({}, ctx) : chat.auto({ to }, ctx),
      );
      if (result.kind === "failed") throw new Error(result.error);
    };
    shown.add(act);
    return () => {
      shown.delete(act);
    };
  }, [chat, overlap]);
  return null;
}

export function distillCommands(self: FacetSelf): void {
  // Before any chat is ready: a name nobody took goes to the model as a message.
  takeNames();
  command(self, RunNow);
  command(self, Toggle);
  pageHold(self, MenuAtHand);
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
