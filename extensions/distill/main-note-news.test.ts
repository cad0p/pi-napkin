import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mainNoteNews } from "./main-note-news";

let top: string;
let vault: string;
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=a", "-c", "user.email=a@example.invalid", ...args],
    { cwd: vault, encoding: "utf-8" },
  ).trim();
const save = (text: string, run?: string) => {
  fs.writeFileSync(path.join(vault, "NAPKIN.md"), text);
  git("add", "-A");
  git("commit", "-qm", run ? `notes\n\nDistill-Run: ${run}` : "by hand");
  return git("rev-parse", "HEAD");
};

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), "main-news-"));
  vault = path.join(top, "vault");
  fs.mkdirSync(vault);
  git("init", "-q");
});
afterEach(() => {
  fs.rmSync(top, { recursive: true, force: true });
});

/** What a session is told; one that nobody sees when `seen` is false. */
const news = (since?: string, seen = true): string[] => {
  let told: string[] = [];
  mainNoteNews(vault, since, seen ? (lines) => (told = lines) : undefined);
  return told;
};
const undo = (id: string) =>
  `To take it back, in the notes' folder: git checkout ${id.slice(0, 10)} -- NAPKIN.md`;
const mark = () => path.join(vault, ".git/napkin-main-note-told");

test("a chat is told once what distills changed, and nothing changed by hand", () => {
  const a = save("a\n");
  // The first time there is nothing to tell, only where to begin.
  expect(news()).toEqual([]);
  save("b\n", "1");
  const hand = save("by hand\n");
  save("c\n", "2");
  expect(git("status", "--short")).toBe("");
  expect(news()).toEqual([
    "- a",
    "+ b",
    undo(a),
    "- by hand",
    "+ c",
    undo(hand),
  ]);
  expect(news()).toEqual([]);
  git("checkout", "-q", a.slice(0, 10), "--", "NAPKIN.md");
  expect(fs.readFileSync(path.join(vault, "NAPKIN.md"), "utf-8")).toBe("a\n");
});

test("the first run of a vault is told from where it began", () => {
  const before = save("a\n");
  save("b\n", "1");
  expect(news(before)).toEqual(["- a", "+ b", undo(before)]);
  expect(news(before)).toEqual([]);
});

test("a session nobody looks at uses nothing up", () => {
  const a = save("a\n");
  news(undefined, false);
  save("b\n", "1");
  news(undefined, false);
  expect(news()).toEqual(["- a", "+ b", undo(a)]);
});

test("the notes' own settings hide no change", () => {
  save("a\n");
  news();
  fs.writeFileSync(path.join(vault, ".gitattributes"), "NAPKIN.md -diff\n");
  git("config", "color.ui", "always");
  save("b\n", "1");
  expect(news().slice(0, 2)).toEqual(["- a", "+ b"]);
});

test.each([
  ["of a commit that is gone", "d".repeat(40)],
  ["that is an option", "--output=out"],
])("a mark %s is said, and goes to no git command", (_, text) => {
  save("a\n");
  save("b\n", "1");
  fs.writeFileSync(mark(), text);
  expect(news()).toEqual([
    "Since when can't be told. All its changes: git log -p --text -- NAPKIN.md",
  ]);
  expect(fs.readdirSync(vault).sort()).toEqual([".git", "NAPKIN.md"]);
  expect(news()).toEqual([]);
});

test("a chat that couldn't be told is told next time", () => {
  save("a\n");
  news();
  save("b\n", "1");
  expect(() =>
    mainNoteNews(vault, undefined, () => {
      throw new Error("closed");
    }),
  ).toThrow("closed");
  expect(news().slice(0, 2)).toEqual(["- a", "+ b"]);
});

test("a folder that is no repository has none", () => {
  mainNoteNews(top, undefined, () => expect.unreachable());
});
