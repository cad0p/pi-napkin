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
    // The moment itself stays in the state (web.tsx reads said.at); a clock on this screen would be a second way to
    // say a past moment beside the one Pi Roam uses everywhere.
    stateSaved: "Notes saved",
    stateFailed: "Notes couldn't be saved",
    // The owner's line under an answer, when the words or the names it needs live in the chat's document and this page
    // could not read them. It is never drawn as nothing: a line that is there says something (2027-01-02,
    // cad0p/pc-tenant#11833: a typed command answered into the document and the page drew nothing at all).
    saidUnreadable: "Distill answered here. This page can't read its words.",
    savedUnnamed: "Saved to your notes. This page can't read their names.",
  },
});
