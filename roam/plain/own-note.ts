// Which note is the chat's own folder's, for the distill of a plain Pi Roam: its plugin has no context-tool.mjs beside it.
import { type OwnNote, ownNote } from "../../extensions/shared/folder-notes.ts";
import { vaultOf } from "./vault.ts";

/** As context-tool.mjs answers {"op":"notes"}, that one field. */
export function ownNoteHere(cwd: string): { own?: OwnNote } {
  const vault = vaultOf(cwd);
  return "why" in vault ? {} : { own: ownNote(cwd, vault.contentPath) };
}
