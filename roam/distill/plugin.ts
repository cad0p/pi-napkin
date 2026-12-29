// The maker of this plugin's names (each is "pc.distill.<short>"), and its texts for the page.
import { plugin } from "@earendil-works/pi-roam/v1";

export const distillPlugin = plugin("pc.distill");

/** Whether this Pi Roam shows one commit beside a chat, by a patch of its own. scripts/build-roam.mjs writes false. */
export const PATCHED = true;

export const messages = distillPlugin.messages({
  en: {
    notBegun:
      "Nothing changed. Send the chat's first message, then type the command again.",
    run: "Distill: save to your notes now",
    tickUse: "Save to your notes",
    toggle: "Distill: turn saving by itself off or on in this chat",
  },
});
