// The vault of a chat in a plain Pi Roam, by the pi CLI's rule, and why there is none in words a person can act on.
import * as os from "node:os";
import { findVault, type VaultInfo } from "@cad0p/napkin/vault";
import { autoVaultSetting, makeVault } from "../../extensions/napkin-context/auto-vault.ts";

/** What a chat's vault is, or why it has none. `missing` tells apart the one reason that a vault may be MADE for: no vault
 *  anywhere. A vault that is there and cannot be opened is the person's to repair, and making another one beside it is the
 *  second vault this package never makes. */
export type VaultHere = VaultInfo | { why: string; missing?: true };

export function vaultOf(cwd: string): VaultHere {
  try {
    return findVault(cwd);
  } catch (error) {
    // napkin's own error for a folder it found and can't use names the folder, and the way from .napkin to it.
    const said = error instanceof Error ? error.message : "";
    const at = /^Vault at (.+) uses the legacy embedded layout/.exec(said)?.[1];
    const up = /"root": "([./]+)"/.exec(said)?.[1] ?? "..";
    if (at !== undefined)
      return {
        why:
          "the notes folder " +
          at +
          ' can\'t be used: its .napkin/config.json is missing, can\'t be read, or doesn\'t say where the notes are. For notes in that folder it needs {"vault": {"root": "' +
          up +
          '"}}',
      };
    // NO VAULT AT ALL, on a machine that may not have one yet: the chat that asks is the moment it is made (below), so this
    // sentence is the answer only when making one did not work.
    return {
      missing: true,
      why:
        'there is no notes folder this chat can use, and one was not made: either two folders here already look like notes, or making one did not work. Name the one you mean in ~/.config/napkin/config.json as {"vault": "/path/to/notes"}',
    };
  }
}

/**
 * The vault a chat reads, making one for the machine when it has none.
 *
 * WHY HERE AND NOT IN THE CLI'S EXTENSION ONLY. Since 0.8.0 the pi CLI makes a vault for a machine that has none (Pier,
 * 2026-12-29): the first interactive session in a folder with no vault makes ~/kb. A person's own Pi Roam is the OTHER way
 * they use these notes, and until now a chat there was told to run `npx @cad0p/napkin init` — the same dead end the CLI
 * lost. It is ONE maker: extensions/napkin-context/auto-vault.ts, the same file the CLI runs, with the same defaults and the
 * same refusals (nothing beside a vault, nothing beside two, nothing into a taken folder).
 *
 * ONLY A CHAT THAT ASKS MAKES ONE, and only for the one reason that has a cure here: `missing`. A save never calls this
 * (land.ts keeps vaultOf), so nothing is made while a chat merely ends.
 */
export function vaultHere(cwd: string): VaultHere {
  const found = vaultOf(cwd);
  if (!("missing" in found) || found.missing !== true) return found;
  const made = makeVault(autoVaultSetting(undefined), os.homedir());
  return made ?? found;
}
