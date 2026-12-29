// The vault of a chat in a plain Pi Roam, by the pi CLI's rule, and why there is none in words a person can act on.
import { findVault, type VaultInfo } from "@cad0p/napkin/vault";

export function vaultOf(cwd: string): VaultInfo | { why: string } {
  try {
    return findVault(cwd);
  } catch (error) {
    // napkin's own error for a folder it found and can't use names the folder, and the way from .napkin to it.
    const said = error instanceof Error ? error.message : "";
    const at = /^Vault at (.+) uses the legacy embedded layout/.exec(said)?.[1];
    const up = /"root": "([./]+)"/.exec(said)?.[1] ?? "..";
    return {
      why:
        at === undefined
          ? 'there is no notes folder for this chat. Make one with "npx @cad0p/napkin init" in the folder for your notes, or name one in ~/.config/napkin/config.json as {"vault": "/path/to/notes"}'
          : "the notes folder " +
            at +
            ' can\'t be used: its .napkin/config.json is missing, can\'t be read, or doesn\'t say where the notes are. For notes in that folder it needs {"vault": {"root": "' +
            up +
            '"}}',
    };
  }
}
