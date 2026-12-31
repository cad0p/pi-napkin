import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MAX_CHARS, noteSize } from "@cad0p/napkin/validate";
import { isAgentFile, MAIN_NOTE } from "../steering/note-rules";
import type { FolderNote } from "./folder-note";

function real(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** `dir` relative to `base`, or undefined when it is not inside it. */
function inside(base: string, dir: string): string | undefined {
  const rel = path.relative(base, dir);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
    ? undefined
    : rel;
}

/** The same folder in the main checkout, when `dir` is in a git worktree. */
function mainCheckout(dir: string): string {
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      // A worktree's .git is a file: "gitdir: <main>/.git/worktrees/<name>".
      const link = fs.readFileSync(path.join(at, ".git"), "utf-8");
      // Another one is a submodule's: its repository is further up.
      const main = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(
        link.trim(),
      )?.[1];
      if (main !== undefined) {
        return path.join(real(path.resolve(at, main)), path.relative(at, dir));
      }
    } catch (err) {
      // A directory: this is the main checkout.
      if ((err as NodeJS.ErrnoException).code === "EISDIR") return dir;
    }
    if (path.dirname(at) === at) return dir;
  }
}

/**
 * The home the chat's folders are in. An app may run its agents as a user of
 * their own, whose home holds none of the person's folders: it names the
 * person's home in `NAPKIN_PERSON_HOME`.
 */
const personHome = (): string => process.env.NAPKIN_PERSON_HOME || os.homedir();

/** Where the notes for a chat in `cwd` would be, from the root down. */
export function notePaths(
  cwd: string,
  vaultRoot: string,
  home: string = personHome(),
): string[] {
  const vault = real(vaultRoot);
  const dir = mainCheckout(real(cwd));
  const rel = inside(vault, dir) ?? inside(real(home), dir) ?? "";
  const parts = rel.split(path.sep).filter((part) => part !== "");
  return [
    MAIN_NOTE,
    ...parts.map((_, at) => `${parts.slice(0, at + 1).join("/")}.md`),
  ];
}

/** An op's path as napkin land reads it. */
const notePath = (spelled: unknown): string =>
  `${path.posix
    .normalize(String(spelled ?? ""))
    .replace(/^(?:\.?\/)+/, "")
    .replace(/\.md$/i, "")}.md`;

/** Whether chats in some folder of the person's start with `file`: a note beside a folder that is only in the vault is an ordinary one. */
function startsAChat(file: string, vaultRoot: string): boolean {
  const dir = path.join(real(personHome()), file.slice(0, -".md".length));
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  return notePaths(dir, vaultRoot).at(-1) === file;
}

/** The notes a distill keeps, of those a chat starts with. */
export interface KeptNotes {
  /** The vault they are in: its real path. */
  vault: string;
  /** NAPKIN.md, and the note of the chat's own folder when it has one; vault-relative, with "/". */
  notes: { path: string; exists: boolean }[];
  /** Whose change the person is asked about, where an app can ask: all the chat starts with, there or not, and those of `also` that chats in another folder start with. */
  asked: string[];
  /** Which of all these are longer than such a note may be: where nobody can be asked, a distill leaves them alone. */
  long: string[];
  /** What those that exist say now, whole files by path: a name in one is no news from a tool. */
  texts: Record<string, string>;
}

/**
 * The vault's NAPKIN.md and the note of the chat's own folder, not of those on
 * the way to it. No folder's note in the home folder itself or outside it, in
 * a hidden folder, where a name would not fit into the sentence that tells a
 * distill about it, or where the note would be a file a distill may not write
 * (a folder called "agents"). `also`: the paths of the ops it made, as it spelled them.
 */
export function keptNotes(
  cwd: string,
  vaultRoot: string,
  also: readonly unknown[] = [],
): KeptNotes {
  const files = notePaths(cwd, vaultRoot);
  const own = files
    .slice(1)
    .slice(-1)
    .filter(
      (file) =>
        !isAgentFile(file) &&
        !/(?:^|\/)\.|[`{}\\\p{Cc}\p{Zl}\p{Zp}]/u.test(file),
    );
  const kept = [MAIN_NOTE, ...own];
  const asked = [...files];
  for (const spelled of also) {
    const file = notePath(spelled);
    if (
      !asked.some((one) => one.toLowerCase() === file.toLowerCase()) &&
      startsAChat(file, vaultRoot)
    )
      asked.push(file);
  }
  const texts: Record<string, string> = {};
  const long: string[] = [];
  for (const file of asked) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(vaultRoot, file), "utf-8");
    } catch {
      continue;
    }
    const { length, limit = NAPKIN_MAX_CHARS } = noteSize(file, text);
    if (length > limit) long.push(file);
    texts[file] = text;
  }
  return {
    vault: real(vaultRoot),
    notes: kept.map((file) => ({
      path: file,
      exists: fs.existsSync(path.join(vaultRoot, file)),
    })),
    asked,
    long,
    texts,
  };
}

/** Those that exist and say something, each cut at its limit. */
export function readNotes(cwd: string, vaultRoot: string): FolderNote[] {
  return notePaths(cwd, vaultRoot).flatMap((file) => {
    let content: string;
    try {
      content = fs.readFileSync(path.join(vaultRoot, file), "utf-8");
    } catch {
      return [];
    }
    const { text, length, limit = NAPKIN_MAX_CHARS } = noteSize(file, content);
    if (length === 0) return [];
    const cut = `${[...text].slice(0, limit).join("")}\n(cut here: a note like this may have ${limit} characters)`;
    return [{ path: file, text: length > limit ? cut : text }];
  });
}
