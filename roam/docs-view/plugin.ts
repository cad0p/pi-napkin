// The maker of this plugin's names (each is "pc.docs-view.<short>"), and what people read.
import { plugin } from "@earendil-works/pi-roam/v1";

export const docsViewPlugin = plugin("pc.docs-view");

/** Where the server half leaves the facts for the page: an attribute of <html>. */
export const PLACES = "data-pc-docs";

/** The picture of Docs that says whether this browser is signed in there (web.tsx): all the page may load of it. */
export const PICTURE = "/.client/logo.png";

export const messages = docsViewPlugin.messages({
  en: {
    docs: "Docs",
    fullScreen: "Open in full screen",
    signedOut:
      "You're not signed in to Docs in this browser. Sign in once in a new tab, then come back: the note shows here.",
    signIn: "Sign in to Docs",
  },
});
