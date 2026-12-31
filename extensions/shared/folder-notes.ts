import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MAX_CHARS, noteSize } from "@cad0p/napkin/validate";
import { isAgentFile } from "../steering/note-rules";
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
    "NAPKIN.md",
    ...parts.map((_, at) => `${parts.slice(0, at + 1).join("/")}.md`),
  ];
}

/** The note of the folder a chat works in, for the distill that keeps it. */
export interface OwnNote {
  /** The vault it is in: its real path. */
  vault: string;
  /** Vault-relative, with "/". */
  path: string;
  exists: boolean;
  /** Which of it and the notes on the way are longer than such a note may be: a distill leaves their length alone. */
  long: string[];
}

/**
 * The note of the chat's own folder, not of those on the way to it. None in
 * the home folder itself or outside it, in a hidden folder, where a name
 * would not fit into the sentence that tells a distill about it, or where the
 * note would be a file a distill may not write (a folder called "agents").
 */
export function ownNote(cwd: string, vaultRoot: string): OwnNote | undefined {
  const files = notePaths(cwd, vaultRoot).slice(1);
  const file = files.at(-1);
  if (
    file === undefined ||
    isAgentFile(file) ||
    /(?:^|\/)\.|[`{}\\\p{Cc}\p{Zl}\p{Zp}]/u.test(file)
  )
    return undefined;
  return {
    vault: real(vaultRoot),
    path: file,
    exists: fs.existsSync(path.join(vaultRoot, file)),
    long: files.filter((one) => isLong(vaultRoot, one)),
  };
}

function isLong(vaultRoot: string, file: string): boolean {
  try {
    const { length, limit = NAPKIN_MAX_CHARS } = noteSize(
      file,
      fs.readFileSync(path.join(vaultRoot, file), "utf-8"),
    );
    return length > limit;
  } catch {
    return false;
  }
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
