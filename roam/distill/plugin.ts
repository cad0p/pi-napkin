// The maker of this plugin's names (each is "pc.distill.<short>"), and its texts for the page.
import { plugin } from "@earendil-works/pi-roam/v1";

export const distillPlugin = plugin("pc.distill");

export const messages = distillPlugin.messages({
  en: {
    run: "Distill: save to your notes now",
    tickUse: "Save to your notes",
    toggle: "Distill: turn saving by itself off or on in this chat",
  },
});
