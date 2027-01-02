// The maker of this plugin's names (each is "pc.distill.<short>"), and its texts for the page.
import { plugin } from "@earendil-works/pi-roam/v1";

export const distillPlugin = plugin("pc.distill");

/** Whether this Pi Roam shows one commit beside a chat, by a patch of its own. scripts/build-roam.mjs writes false. */
export const PATCHED = true;

/** For a box that belongs to no chat Distill knows: the start page's, above all. */
export const NOT_HERE =
  "Nothing changed. Distill can't be reached from this box. Open the chat, or send its first message, then type the command again.";

export const messages = distillPlugin.messages({
  en: {
    notHere: NOT_HERE,
    run: "Distill: save to your notes now",
    tickUse: "Save to your notes",
    toggle: "Distill: turn saving by itself off or on in this chat",
    // The line a guest of a shared chat reads: the STATE of the notes being kept, never a note's name (web.tsx, State).
    stateSaving: "Saving notes ...",
    stateSaved: (time: string) => `Notes saved ${time}`,
    stateFailed: "Notes couldn't be saved",
  },
});
