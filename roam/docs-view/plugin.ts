// The maker of this plugin's names (each is "pc.docs-view.<short>"), and what people read.
import { plugin } from "@earendil-works/pi-roam/v1";

export const docsViewPlugin = plugin("pc.docs-view");

/** Where the server half leaves the facts for the page: an attribute of <html>. */
export const PLACES = "data-pc-docs";

export const messages = docsViewPlugin.messages({
  en: { note: "Note", fullScreen: "Open in full screen" },
});
