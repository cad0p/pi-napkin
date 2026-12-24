// The CLI's /distill and /distill-auto-this-session as two commands of the command menu (Cmd+K) in a chat. A plugin has
// no other way to a typed "/": Roam takes one rewriter of such texts, and its prompt templates hold that place.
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

/** What came of it is said by a line in the chat, so nothing is shown here. */
function Commands({ session, conversation }: SideCommandsProps<undefined>) {
  const hold = useHeld(DistillControl, { session, conversation }, NO_READ);
  const chat = hold.kind === "ready" ? hold.held.can.send : undefined;
  const action = useAction(chat);
  useCommand(RunNow, chat && (() => action.run((ctx) => chat.run({}, ctx))));
  useCommand(Toggle, chat && (() => action.run((ctx) => chat.toggle({}, ctx))));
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
