// What scripts/build-roam.mjs bundles for a plain Pi Roam in place of durable/context-bundle.ts: the notes are read by a
// file of this plugin's own, on the machine Pi Roam runs on.
import { pluginFile } from "@earendil-works/chord/plugins";
import type { App } from "../../durable/context.ts";
import { napkinContext as shared } from "../../durable/context-bundle.ts";

export const napkinContext = (app: Omit<App, "tools" | "elsewhere">) =>
  shared({
    ...app,
    command: () => [process.execPath, pluginFile("notes-tool.mjs")],
    elsewhere:
      "Your notes are on the machine Pi Roam runs on. This chat runs on another one, so its agent can't read them.",
  });
