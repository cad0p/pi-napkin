/**
 * A vault a machine makes for itself, and the one sentence it says about its name.
 *
 * WHY. napkin never creates a vault implicitly (`findVault` throws `VaultNotFoundError`; a silent
 * `.napkin` in an arbitrary folder was reported as surprising more than once). That is right for a
 * library, and it leaves a person with no vault with three dead notes tools and a message telling them
 * to run `napkin init`. A piercloud's person cannot run that — their Docs folder is not a place a vault
 * may be put — and on a laptop it is a chore before the first note. So it is ON BY DEFAULT (Pier,
 * 2026-12-29): the first interactive session that finds no vault makes one.
 *
 * WHERE. `~/kb`, one vault for the machine and set as its default — not one per folder. pi's own
 * settings can say another place or name (`napkin.autoVault` = {name, place}); that is how a piercloud
 * puts its notes where its Docs links them, and it is NOT the switch that turns this on.
 *
 * WHEN THE NOTES ARE SOMEWHERE ELSE. A machine whose napkin config names a vault (`vault` in
 * `$XDG_CONFIG_HOME/napkin/config.json`) has notes even when that folder is away right now (a disk
 * that is not mounted, a folder somebody moved): finding nothing there is not the same as having
 * none, and napkin reads a stale path as unset, so a maker that ran anyway would put `~/kb` beside
 * the person's notes and REPLACE the line that names them. So nothing is made and nothing is
 * written, and one line says the notes at that path are not there right now. A link sitting at the
 * vault's own name and pointing at a folder that is away is left exactly as it is: `lstat` asks
 * rather than `exists`, and only a folder this run made itself is ever removed again.
 *
 * WHAT IT NEVER DOES. Nothing runs when napkin's own search answers: the folder's walk upward, or the
 * global default (`findVault`). His Goldmine, a vault cloned in a project, a vault a person made by
 * hand — the session uses that vault and this file is never reached. And it makes nothing inside an
 * existing vault (findAncestorVault), beside two vaults already in the place (a third would make every
 * reader's "which folder is the vault" answer ambiguous), or into a folder that already holds
 * something. It uses napkin's own scaffolder (`Napkin.scaffold`, the function behind `napkin init`),
 * never a copy of its rules.
 *
 * WHEN NOT. Only an interactive session makes one (index.ts asks `ctx.mode === "tui"`): a one-off
 * `pi -p` run, an agent's child session and an app's one call per process (`one-call.ts`) make
 * nothing. A print run leaves no vault behind, and two sessions opening at once still find one vault —
 * the scaffolder writes a vault only where there is none.
 *
 * THE NAME. The vault is called `kb` (Pier, 2026-12-29) until its person gives it another. While the
 * vault's own folder is still named `kb`, {@link nameHint} gives the one sentence an agent acts on. A
 * vault is named by its folder — napkin has no rename of its own (`napkin rename` renames a note) — so
 * the sentence says what renaming takes: the person moves the folder, and the machine's default
 * (`vault` in the napkin config) is pointed at the new path. A person who says "not now" leaves
 * `<vault>/.napkin/keep-name` behind and the sentence stops for good.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findAncestorVault,
  findVault,
  globalConfigPath,
  setGlobalVaultIfUnset,
  type VaultInfo,
} from "@cad0p/napkin/vault";
import { loadNapkinSdk } from "../shared/napkin-sdk";

/** The name a vault carries until its person gives it one (Pier, 2026-12-29). */
export const DEFAULT_VAULT_NAME = "kb";

/** Where a machine with no settings keeps its notes: one vault in the person's home. */
export const DEFAULT_PLACE = "~";

/**
 * In `<vault>/.napkin/`: the person would rather keep this vault's name. It is the remembered no —
 * written by whoever the person tells, read here, and nothing else.
 */
export const KEEP_NAME_MARKER = "keep-name";

/** Where a machine's own settings may put the vault instead of `~/kb`. */
export interface AutoVaultSetting {
  name: string;
  place: string;
}

/**
 * The place and name to use: the defaults, with whatever pi's settings say that is usable.
 *
 * A field that is absent or malformed keeps its default rather than turning the step off: a typo in a
 * setting must not leave a machine with no notes and three dead tools. A name is one path segment a
 * filesystem, a shell and an address can all hold; a place is a path, with `~` alone or `~/` for the
 * person's home (`~bob/notes` is somebody else's home, not ours, and is refused).
 */
export function autoVaultSetting(raw: unknown): AutoVaultSetting {
  const setting: AutoVaultSetting = {
    name: DEFAULT_VAULT_NAME,
    place: DEFAULT_PLACE,
  };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return setting;
  const { name, place } = raw as Record<string, unknown>;
  if (typeof name === "string" && usableName(name)) setting.name = name;
  if (typeof place === "string" && usablePlace(place)) setting.place = place;
  return setting;
}

/**
 * The same setting, read from pi's own settings FILE — for an app that has no pi to ask.
 *
 * Pi Roam runs the same extension with no `getSettings`, and the two apps must not disagree about the place: a
 * piercloud's terminal pi and its chats share one home, and `napkin.autoVault` there is the machine's answer
 * (pc-pi-tree writes it).
 *
 * TWO THINGS IT DOES NOT READ, on purpose. A `.pi/settings.json` IN THE CHAT'S FOLDER: pi does not read that file
 * either until the person trusts the folder, and an app cannot ask — a cloned repository that could steer where the
 * machine's notes default points is a repository that can send a person's notes somewhere they never chose. And
 * `~/.pi/settings.json`: that is pi's project file FOR the home folder, not a machine-wide setting, and reading it
 * from every folder would let one place change what the CLI does in all of them.
 */
export function autoVaultFromSettingsFiles(
  homeDir: string = os.homedir(),
): unknown {
  // `~` is expanded as pi expands it: a setting that starts with it is a path in the person's home.
  const expand = (given: string) =>
    given === "~" || given.startsWith("~/")
      ? path.join(homeDir, given.slice(1))
      : given;
  const agentDir =
    process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR !== ""
      ? expand(process.env.PI_CODING_AGENT_DIR)
      : path.join(homeDir, ".pi", "agent");
  const file = path.join(agentDir, "settings.json");
  try {
    const raw = JSON.parse(
      fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, ""),
    );
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      return undefined;
    return (raw as { napkin?: { autoVault?: unknown } }).napkin?.autoVault;
  } catch {
    // not there, or not something this can read: the defaults are the answer
  }
  return undefined;
}

/** One word, printed back, typed again and put in an address without surprise. */
function usableName(name: string): boolean {
  if (name.trim() !== name || name === "" || name === "." || name === "..")
    return false;
  if (name.includes("/") || name.includes("\\")) return false;
  // A name is what the person is asked for — one word, no spaces — and a leading
  // `-` reads as a switch to every shell that is handed the path.
  if (/\s/.test(name) || name.startsWith("-")) return false;
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function usablePlace(place: string): boolean {
  if (place.trim() !== place || place === "") return false;
  if (place.startsWith("~") && place !== "~" && !place.startsWith("~/"))
    return false;
  // A relative place (`notes`, `.`) would put a vault in whatever folder a
  // session happens to run in — one per folder, which is what this never does.
  return place === "~" || place.startsWith("~/") || path.isAbsolute(place);
}

/** A path with a leading `~` (alone or before `/`) in the person's home. */
function expandHome(given: string, home: string): string {
  if (given === "~") return home;
  if (given.startsWith("~/")) return path.join(home, given.slice(2));
  return path.resolve(given);
}

/**
 * Whether `dir` is a vault's content root, in either layout napkin resolves: `.napkin/config.json`
 * (the ordinary one) or `.obsidian/.napkin/config.json` (the nested one). Reads files only, no git.
 */
function isVaultRoot(dir: string): boolean {
  for (const marker of [".napkin", path.join(".obsidian", ".napkin")]) {
    try {
      if (fs.statSync(path.join(dir, marker, "config.json")).isFile())
        return true;
    } catch {
      // not there, or not readable: not a vault this can see
    }
  }
  return false;
}

/**
 * The vaults directly under `place`: the one there, when there is exactly one, and whether two or
 * more make the answer ambiguous. Symlinked folders count (a person's vault is often a link).
 */
function vaultUnder(place: string): { one: string | null; many: boolean } {
  let entries: string[];
  try {
    entries = fs.readdirSync(place);
  } catch {
    return { one: null, many: false };
  }
  const found = entries
    .filter((name) => !name.startsWith("."))
    .map((name) => path.join(place, name))
    .filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory() && isVaultRoot(dir);
      } catch {
        return false;
      }
    });
  return { one: found.length === 1 ? found[0] : null, many: found.length > 1 };
}

/**
 * What napkin's own config says about a vault: one is named (`at`), none is (`none`), or the file
 * cannot be told from (`unreadable` — and then nothing here may write, because napkin's own writer
 * starts from an empty object on a parse error and would replace what it could not read).
 */
export type ConfigVault =
  | { kind: "none" }
  | { kind: "named"; at: string }
  | { kind: "unreadable"; configPath: string; why: string };

/**
 * The vault napkin's own config already names — `vault` in `$XDG_CONFIG_HOME/napkin/config.json` —
 * whether or not that folder is there right now.
 *
 * napkin's resolver counts a stale path (a disk that is not mounted, a folder that moved) as unset,
 * so `findVault` says "no vault" and `setGlobalVaultIfUnset` would write over it. That is the one
 * case where making a vault here would not fill a gap but destroy a choice: a machine whose notes are
 * away has notes. This reads the line as it is written, in napkin's own resolution (`~` and `~/` in
 * the person's home, anything else beside the config file), and says nothing about whether it exists.
 *
 * ONLY A CONFIG THAT IS NOT THERE SAYS "nothing is written down". One that is there and cannot be read
 * or parsed is not empty — napkin's own writer starts from `{}` on a parse error and would write over
 * it, losing every other key — so that is `unreadable`, and the caller refuses.
 */
export function namedVault(homeDir: string = os.homedir()): ConfigVault {
  const configPath = globalConfigPath(homeDir);
  let raw: unknown;
  try {
    raw = JSON.parse(
      fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, ""),
    );
  } catch (error) {
    // A config that is itself a LINK to a file on a disk that is not mounted answers ENOENT too — and that
    // is somebody's config, not an absent one: `lstat` tells them apart.
    if (
      (error as { code?: unknown }).code === "ENOENT" &&
      !nameTaken(configPath)
    )
      return { kind: "none" };
    return {
      kind: "unreadable",
      configPath,
      why: error instanceof Error ? error.message : String(error),
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return { kind: "unreadable", configPath, why: "it is not a JSON object" };
  const named = (raw as Record<string, unknown>).vault;
  // napkin's own test for "no vault named": missing, null, or the empty string.
  if (named === undefined || named === null || named === "")
    return { kind: "none" };
  if (typeof named !== "string" || named.trim() === "")
    return {
      kind: "unreadable",
      configPath,
      why: '"vault" holds something that is not a folder name',
    };
  const home = path.resolve(homeDir);
  return {
    kind: "named",
    at:
      named === "~" || named.startsWith("~/")
        ? path.join(home, named.slice(1))
        : path.resolve(path.dirname(configPath), named),
  };
}

/** The one sentence about notes that are named and not there: stderr and an agent get the same words. */
export function awaySentence(
  at: string,
  homeDir: string = os.homedir(),
): string {
  return `the notes at ${at} aren't there right now, and nothing was changed: if they are on a disk or a network folder, connect it; if that folder moved, name the new one as "vault" in ${globalConfigPath(homeDir)}`;
}

/** The one sentence about a config nothing can be told from: stderr and an agent get the same words. */
export function unreadableSentence(configPath: string, why: string): string {
  return `${configPath} can't be read (${why}), so no notes vault was made and nothing was changed: fix that file, or name the notes folder in it as "vault"`;
}

/**
 * WHERE A MACHINE'S DEFAULT POINTS, after a vault of its own was renamed or moved.
 *
 * A vault is named by its folder (napkin has no vault rename: `napkin rename` renames a note) and the machine's
 * default is the `vault` line in `$XDG_CONFIG_HOME/napkin/config.json`. So a rename is the person's `mv`, plus this
 * one thing: the line follows the folder, or every folder outside the vault stops finding the notes. Three rules,
 * and nothing else in the file is touched (napkin's own keys are preserved):
 *
 * - nothing is written down -> nothing to follow (the vault the person moves is found by the walk);
 * - the line names ANOTHER vault -> that is its person's choice, and a rename of this one changes nothing;
 * - the line names THIS vault -> it is written to `to`, and the answer says whether the write happened, so a caller
 *   that cannot write (a read-only config folder) says so instead of promising a rename.
 *
 * napkin upstream is untouched: this is the one function the two apps call, and the only writer of that line besides
 * napkin's own `setGlobalVaultIfUnset` (which never overwrites).
 */
export function pointDefaultAt(
  to: string,
  from: string,
  homeDir: string = os.homedir(),
): { moved: boolean; configPath: string; why?: string } {
  const configPath = globalConfigPath(homeDir);
  // BOTH FOLDERS ARE ABSOLUTE PATHS. A relative one resolves against whatever folder the caller's process happens to
  // run in, which is how two different folders can look like the same vault.
  if (!path.isAbsolute(to) || !path.isAbsolute(from))
    return {
      moved: false,
      configPath,
      why: "both folders must be absolute paths",
    };
  // THE NEW FOLDER IS A VAULT, NOW: a default pointing at a folder that holds no notes is worse than no default,
  // because it answers "no vault" for every folder outside it and looks like somebody else's problem.
  if (!isVaultRoot(to))
    return {
      moved: false,
      configPath,
      why: `${to} is not a notes vault (it has no .napkin/config.json)`,
    };
  const config = namedVault(homeDir);
  if (config.kind === "none")
    return { moved: false, configPath, why: "no default is written down" };
  if (config.kind === "unreadable")
    return {
      moved: false,
      configPath,
      why: `${configPath} can't be read (${config.why})`,
    };
  // The same folder under two names (a link, a trailing slash) is the same vault: asked here and at the real path.
  const same = (one: string, other: string) =>
    path.resolve(one) === path.resolve(other) || realOr(one) === realOr(other);
  if (!same(config.at, from))
    return {
      moved: false,
      configPath,
      why: `${configPath} names another folder (${config.at}), which is its person's choice`,
    };
  // WRITTEN BESIDE AND RENAMED INTO PLACE: a write that fails halfway (a full disk, a kill) must not leave the person
  // with a config of nothing. Until the rename lands, the old file is exactly as it was.
  const beside = `${configPath}.${process.pid}.tmp`;
  try {
    const raw = JSON.parse(
      fs.readFileSync(configPath, "utf-8").replace(/^\uFEFF/, ""),
    );
    const document =
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      beside,
      `${JSON.stringify({ ...document, vault: path.resolve(to) }, null, 2)}\n`,
    );
    fs.renameSync(beside, configPath);
    return { moved: true, configPath };
  } catch (error) {
    // A read-only config folder is not a lost vault: the notes are where the person put them, and the line is one
    // more step they can do by hand. Said, never silently dropped — and never after emptying the file.
    try {
      fs.rmSync(beside, { force: true });
    } catch {
      // nothing of ours to remove
    }
    return {
      moved: false,
      configPath,
      why: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Whether the name is taken — by a folder, a file, or a link whose target is away. */
function nameTaken(target: string): boolean {
  try {
    // `lstat`, never `exists`: a link to a folder that is not mounted is still somebody's link, and
    // `exists` answers "no" for it (it follows the link into the disk that is not there).
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** The folder a link at `dir` points at (whether it is there or not); null when `dir` is not a link. */
function linkTarget(dir: string): string | null {
  try {
    if (!fs.lstatSync(dir).isSymbolicLink()) return null;
    return path.resolve(path.dirname(dir), fs.readlinkSync(dir));
  } catch {
    return null;
  }
}

/** `dir`, followed through a symlink when it is one (`dir` itself when it cannot be read). */
function realOr(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Use the vault at `dir`, and let it answer from any folder when the machine has no default yet — the
 * same thing `napkin init` does, and the reason `napkin` outside the vault finds the notes.
 */
function useVault(dir: string, homeDir: string): VaultInfo {
  const vault = findVault(dir);
  // The default is read back only where `<dir>/.napkin` exists (napkin's own check), so a vault in the
  // nested `.obsidian/.napkin` layout cannot be one: writing it would leave a line nothing reads.
  if (!fs.existsSync(path.join(dir, ".napkin"))) return vault;
  // A line that is already written down is the person's, even when it points at a folder that is away
  // right now: napkin counts a stale path as unset, so writing here would replace their notes with
  // this one. Only a machine with no name at all gets one. (`makeVault` refuses in that case before
  // it gets here; this is the same rule, at the one place that writes — and a config nothing can be
  // told from is not written over either.)
  if (namedVault(homeDir).kind !== "none") return vault;
  try {
    // An existing choice is never overwritten. A read-only config folder is not a reason to lose a
    // vault that is on disk, so its failure stops here.
    setGlobalVaultIfUnset(dir, homeDir);
  } catch {
    // the vault is there; only the default could not be written down
  }
  return vault;
}

/**
 * Make the vault the setting names, or use the one already there.
 *
 * Nothing is made, and nothing at all is written, when napkin's config already names a vault that is
 * away right now (see {@link namedVault}): the person's notes are elsewhere, not missing.
 *
 * Returns the resolved vault, or null when nothing was made. Never throws: a session that cannot make
 * a vault goes on as before, with napkin's own message, and the reason is one line — a silent nothing is
 * what leaves a person with three dead tools and no idea why. `say` is where that line goes (stderr by
 * default; a caller that answers a person or an agent passes its own, so the two say the same words).
 */
export function makeVault(
  setting: AutoVaultSetting,
  homeDir: string = os.homedir(),
  say: (line: string) => void = (line) => console.error(line),
): VaultInfo | null {
  const place = expandHome(setting.place, homeDir);
  const target = path.join(place, setting.name);
  // Set only while a folder this call made is not yet a whole vault: that one is
  // this call's to remove again if the scaffolder breaks halfway.
  let halfMade = false;
  try {
    // A VAULT THIS MACHINE NAMES IS NOT ONE TO MAKE BESIDE. Named by this package, by `napkin init`, or
    // by the person by hand, the `vault` line is the one thing that says where somebody's notes are.
    const config = namedVault(homeDir);
    // A config that cannot be told from is not an empty one: making a vault here would end with napkin's
    // writer replacing the file it could not parse (it starts from {}), taking every other key with it.
    if (config.kind === "unreadable") {
      say(
        `[napkin-context] no notes vault was made: ${unreadableSentence(config.configPath, config.why)}`,
      );
      return null;
    }
    if (config.kind === "named") {
      // Named and THERE — in either layout — is the machine's vault, and nothing is made beside it.
      // (napkin's own resolver follows only the ordinary layout, so a nested one arrives here.)
      if (isVaultRoot(config.at)) return useVault(config.at, homeDir);
      // Named and AWAY is not absent: a disk that is not mounted, a folder that moved. Nothing is made,
      // nothing is written — the line that names them stays exactly as it is.
      say(
        `[napkin-context] no notes vault was made: ${awaySentence(config.at, homeDir)}`,
      );
      return null;
    }
    // Inside a vault that already exists, nothing is made: an inner vault would answer for everything
    // under it, and the outer one would keep answering for everything else. A place that is itself a
    // symlink hides that from the walk, so both the path and what it points at are asked.
    if (findAncestorVault(place) || findAncestorVault(realOr(place)))
      return null;
    // A LINK at the vault's name that does not lead to a vault is this machine's own way to its notes, and
    // its notes are not there: a disk that is not mounted, a folder that moved, a mount point standing empty.
    // Asked BEFORE the listing, because the listing cannot always see such a link (nothing under it can be
    // read) and would then take a vault beside it as the machine's instead. `lstat` and not `exists`,
    // always: `exists` answers "no" for a link into a disk that is not mounted.
    if (!isVaultRoot(target)) {
      const linked = linkTarget(target);
      if (linked !== null) {
        say(
          `[napkin-context] no notes vault was made: ${awaySentence(linked, homeDir)} (${target} is a link to that folder)`,
        );
        return null;
      }
    }
    const existing = vaultUnder(place);
    if (existing.one) return useVault(existing.one, homeDir);
    // Two vaults beside each other make every reader's "which one" answer ambiguous; a third made here
    // would be one more of them.
    if (existing.many) return null;
    // A name that is already taken is somebody's: taken names are never written into, and a vault that
    // is already one is used as it is. `lstat`, so a file, a folder and a link whose target is there all
    // count (the link whose target is away was answered above).
    if (nameTaken(target)) {
      if (isVaultRoot(target)) return useVault(target, homeDir);
      // Not a link (those are answered above), so this is a folder or a file that is not a vault: somebody's.
      say(
        `[napkin-context] no notes vault was made in ${place}: ${target} is already a folder, and it is not a vault`,
      );
      return null;
    }
    const { Napkin } = loadNapkinSdk();
    fs.mkdirSync(place, { recursive: true });
    // The folder this call makes is the only one it may remove again. `mkdir` without `recursive`
    // is the test for it: it succeeds here, or the name became another session's in the meantime —
    // and that one is never this call's to delete, nor one to write a second vault into.
    try {
      fs.mkdirSync(target);
      halfMade = true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      if (isVaultRoot(target)) return useVault(target, homeDir);
      say(
        `[napkin-context] no notes vault was made in ${place}: ${target} was taken while this was making one, and it is not a vault`,
      );
      return null;
    }
    Napkin.scaffold(target);
    // A whole vault from here on: nothing below may remove it.
    halfMade = false;
    return useVault(target, homeDir);
  } catch (error) {
    if (halfMade && !isVaultRoot(target)) {
      // Half a vault is worse than none: a folder with a `.napkin/` and no config would answer "this
      // name is taken" to every later session, for ever. A second session may have finished the same
      // vault in the meantime — a whole one is never removed.
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // not ours to remove any more; the one line below still says what happened
      }
    }
    const why = error instanceof Error ? error.message : String(error);
    say(`[napkin-context] no notes vault was made in ${place}: ${why}`);
    return null;
  }
}

/**
 * The one sentence an agent is told about a vault that is still called `kb`: suggest a name of the
 * person's own, once, at a fitting moment — and everything that has to be said with it, because a
 * rename that is done wrong leaves the vault unreachable from where the person opens it.
 *
 * What it says about renaming is what is true today: napkin has no vault rename (`napkin rename` is a
 * note), the name IS the folder, and the machine's default is the `vault` line in the napkin config. So
 * the person moves the folder and that line follows it; where the vault is published, only that
 * machine's own step can move its address, and where there is none the agent changes nothing.
 *
 * Null once the vault has any other name, and null after `keep-name` says the person declined.
 */
export function nameHint(
  vault: Pick<VaultInfo, "contentPath" | "configPath">,
): string | null {
  if (path.basename(vault.contentPath) !== DEFAULT_VAULT_NAME) return null;
  const keep = path.join(vault.configPath, KEEP_NAME_MARKER);
  if (fs.existsSync(keep)) return null;
  return (
    `This notes vault is still called "${DEFAULT_VAULT_NAME}". At a fitting moment — not in the middle of a task — suggest once that the person give it a name of their own: one word, no spaces. ` +
    "A vault is named by its folder, and nothing renames it in place: ask the person to move the folder themselves (their file manager, or `mv` — the files are theirs, not yours). Then read `~/.config/napkin/config.json` (`$XDG_CONFIG_HOME/napkin/config.json` where that is set), which is where this machine keeps its default vault: only if its `vault` line names this vault, write the new absolute path there — a bare `mv` otherwise leaves the default pointing at nothing — and if it names another vault, change nothing. " +
    "Where the vault is published (a piercloud's Docs), its address follows only through that machine's own rename step: use it, and where there is none, say so and change nothing. " +
    `If the person would rather keep "${DEFAULT_VAULT_NAME}", write the file ${keep} and never suggest a name again. ` +
    "If they want no notes in this folder at all, offer to turn this extension off for the folder — this entry in its `.pi/settings.json`, with `source` as the package is installed here, leaves the rest of it (distill and its skills) on, whether it is installed for the machine or only for this folder: " +
    '`{"packages":[{"source":"npm:@cad0p/pi-napkin","autoload":false,"extensions":["-extensions/napkin-context/index.ts","extensions/distill/*.ts"],"skills":["skills/**"]}]}` — and no vault is made there from then on.'
  );
}
