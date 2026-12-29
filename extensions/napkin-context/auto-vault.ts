/**
 * A vault a machine makes for itself, and the one sentence it says about its name.
 *
 * WHY. napkin never creates a vault implicitly (`findVault` throws
 * `VaultNotFoundError`; a silent `.napkin` in an arbitrary folder was reported
 * as surprising more than once). That is right for the library, and it leaves a
 * person with no vault with three dead tools and a message telling them to run
 * `napkin init`. A piercloud's person cannot run that — their Docs folder is not
 * a place a vault may be put — so the case "this machine has no vault" must not
 * last past the first session. This module is the one way it is made:
 *
 *   - only when the caller asks for it. The setting lives in pi's own
 *     settings.json as `napkin.autoVault` = {name, place}. Absent is OFF, so
 *     the package behaves exactly as it did before this file existed; a
 *     piercloud (or a person) turns it on where a vault is wanted.
 *   - through napkin's own scaffolder (Napkin.scaffold, the function behind
 *     `napkin init`), never a copy of it: one rule for what a vault is.
 *   - WHERE THE PERSON ALREADY HAS ONE, IT IS NOT MADE. `place` is looked in
 *     first (its immediate children, the same shape pc-distill-vault looks for
 *     in a piercloud's docs): exactly one vault there is used as it is, more
 *     than one is left alone — a second vault beside a real one would make
 *     every reader's "which folder is the vault" answer ambiguous.
 *   - a folder that is already there and is not a vault is never written into.
 *
 * The name. Until the person gives their own, the vault is called `kb`
 * (Pier, 2026-12-29). Whoever MAKES such a vault — this module, and a
 * piercloud's own release step — leaves `<vault>/.napkin/name-suggested-by-machine`
 * in it, and only a vault carrying that file is asked for a name
 * ({@link nameHint}). The marker is what keeps every vault that exists today
 * out of it, his own included: a person who called their vault `kb` on purpose
 * carries no marker and is never asked. Renaming the vault deletes the marker,
 * and so does a person who would rather keep `kb` — one file, three meanings,
 * no second rule (main, 2026-12-29).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findVault,
  setGlobalVaultIfUnset,
  type VaultInfo,
} from "@cad0p/napkin/vault";
import { loadNapkinSdk } from "../shared/napkin-sdk";

/** The name a vault carries until its person chooses one (Pier, 2026-12-29). */
export const DEFAULT_VAULT_NAME = "kb";

/**
 * In `<vault>/.napkin/`: a machine made this vault and nobody has named it
 * yet. Written by whoever makes one ({@link makeVault} here, and a piercloud's
 * own release step); deleted when the vault is renamed and when its person says
 * they would rather keep the name — after that, no agent suggests another.
 */
export const MACHINE_MADE_MARKER = "name-suggested-by-machine";

/** What the setting in pi's settings.json names. */
export interface AutoVaultSetting {
  name: string;
  place: string;
}

/**
 * The setting, or null when it is absent or malformed.
 *
 * Malformed means: not an object, a name that is not one path segment the
 * filesystem and a docs address can both hold (no `/`, no control character,
 * no blank at either end, not `.` or `..`), or a place that is empty. A
 * malformed setting makes nothing — the same as OFF — because guessing which
 * folder to create in somebody's home is worse than not creating one.
 */
export function autoVaultSetting(raw: unknown): AutoVaultSetting | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const { name, place } = raw as Record<string, unknown>;
  if (typeof name !== "string" || typeof place !== "string") return null;
  const trimmed = name.trim();
  if (trimmed !== name || name === "" || name === "." || name === "..")
    return null;
  if (name.includes("/") || name.includes("\\")) return null;
  // A name is printed back, typed again and put in an address: a control
  // character is none of those three. Written as codes so that no control
  // character sits in this file.
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (place.trim() === "") return null;
  return { name, place };
}

/** A path with a leading `~` (alone or before `/`) in the person's home. */
function expandHome(given: string, home: string): string {
  if (given === "~") return home;
  if (given.startsWith("~/")) return path.join(home, given.slice(2));
  return path.resolve(given);
}

/** Whether `dir` is a vault's content root. Reads files only, no git. */
function isVaultRoot(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, ".napkin", "config.json")).isFile();
  } catch {
    return false;
  }
}

/**
 * The vaults directly under `place`: the one there, when there is exactly
 * one, and whether two or more make the answer ambiguous.
 */
function vaultUnder(place: string): { one: string | null; many: boolean } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(place, { withFileTypes: true });
  } catch {
    return { one: null, many: false };
  }
  const found = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => path.join(place, entry.name))
    .filter(isVaultRoot);
  return { one: found.length === 1 ? found[0] : null, many: found.length > 1 };
}

/**
 * Make the vault the setting names, or find the one that is already there.
 *
 * Returns the resolved vault, or null when nothing was made: the setting is
 * off, the place cannot be made, a folder already holds something else, or
 * napkin refused (its own refusals — $HOME, a nested vault — are left to it).
 * Never throws: a session that cannot make a vault goes on as before, and
 * napkin's own message is what the person then reads.
 */
export function makeVault(
  setting: AutoVaultSetting,
  homeDir: string = os.homedir(),
): VaultInfo | null {
  try {
    const place = expandHome(setting.place, homeDir);
    const existing = vaultUnder(place);
    if (existing.one) return findVault(existing.one);
    const target = path.join(place, setting.name);
    if (fs.existsSync(target)) {
      if (isVaultRoot(target)) return findVault(target);
      // Somebody's folder, not a vault: never written into.
      try {
        if (fs.readdirSync(target).length > 0) return null;
      } catch {
        return null;
      }
    }
    // Two vaults beside each other make every reader's "which one" answer
    // ambiguous; a third made here would be one more of them.
    if (existing.many) return null;
    const { Napkin } = loadNapkinSdk();
    fs.mkdirSync(place, { recursive: true });
    Napkin.scaffold(target);
    const page = path.join(target, "NAPKIN.md");
    if (!fs.existsSync(page)) {
      fs.writeFileSync(
        page,
        `# ${setting.name}\n\nThe notes of this machine. What stands on this page is read at the start of every chat.\n`,
      );
    }
    // The one thing that makes this vault ask for a name (nameHint): a vault
    // this machine made, under the name it made it with.
    fs.writeFileSync(path.join(target, ".napkin", MACHINE_MADE_MARKER), "");
    // The same thing `napkin init` does: the first vault on a machine answers
    // from any folder. An existing choice is never overwritten.
    setGlobalVaultIfUnset(target, homeDir);
    return findVault(target);
  } catch {
    return null;
  }
}

/**
 * The one sentence an agent is told about a vault this machine made and nobody
 * has named yet: suggest a name of the person's own, once, at a fitting moment.
 *
 * Null for every vault that carries no {@link MACHINE_MADE_MARKER} — every
 * vault that exists before this file did, his included, and a person who
 * simply called theirs `kb`. Null too once the vault has another name, so a
 * rename that kept the file by accident still ends the question.
 */
export function nameHint(
  vault: Pick<VaultInfo, "contentPath" | "configPath">,
): string | null {
  if (!fs.existsSync(path.join(vault.configPath, MACHINE_MADE_MARKER)))
    return null;
  if (path.basename(vault.contentPath) !== DEFAULT_VAULT_NAME) return null;
  const marker = path.join(vault.configPath, MACHINE_MADE_MARKER);
  return (
    `This notes vault was made by this machine and nobody has named it yet: it is still called "${DEFAULT_VAULT_NAME}". ` +
    "At a fitting moment — not in the middle of a task — suggest that the person give it a name of their own: one word, no spaces. " +
    "Rename it only with this machine's own rename step: a bare `mv` leaves this machine's default vault pointing at nothing, and where the vault is published, its address dead. " +
    "If this machine has no such step, say so and change nothing. " +
    `If the person would rather keep "${DEFAULT_VAULT_NAME}", delete ${marker} and never ask again.`
  );
}
