// Which notes of the chat's a distill keeps, for the one of a plain Pi Roam: its plugin has no context-tool.mjs beside it.
import {
  type KeptNotes,
  keptNotes,
} from "../../extensions/shared/folder-notes.ts";
import { vaultOf } from "./vault.ts";

/** As context-tool.mjs answers {"op":"notes"}, that one field. */
export function ownNoteHere(cwd: string): { kept?: KeptNotes } {
  const vault = vaultOf(cwd);
  return "why" in vault ? {} : { kept: keptNotes(cwd, vault.contentPath) };
}
