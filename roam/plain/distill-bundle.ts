// What scripts/build-roam.mjs bundles for a plain Pi Roam in place of durable/distill-bundle.ts: the notes are saved by a
// file of this plugin's own (land.ts), the note of the chat's folder is named by another (own-note.ts), and the copy of the chat that writes them is made here (fork.ts).
import { pluginFile } from "@earendil-works/chord/plugins";
import { distill as shared } from "../../durable/distill-bundle.ts";
import { plainFork, type SessionNow } from "./fork.ts";

type SharedApp = Parameters<typeof shared>[0];

export const distill = (app: SharedApp & { session: SessionNow }) => {
  const { task, guard } = plainFork(app.name, app.session);
  const extension = shared({
    ...app,
    land: () => [process.execPath, pluginFile("land.mjs")],
    notes: () => [process.execPath, pluginFile("own-note.mjs")],
    elsewhere:
      "this chat runs on another machine, and your notes are on the one Pi Roam runs on",
    fork: task,
  });
  return {
    ...extension,
    tasks: [...extension.tasks, task],
    // What the copy may call must hold in every chat, also in one that lost the notes.
    also: [guard],
  };
};
