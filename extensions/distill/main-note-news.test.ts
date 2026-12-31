import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
  vi.stubEnv("XDG_CACHE_HOME", path.join(top, "cache"));
  git("init", "-q");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(top, { recursive: true, force: true });
});

test("a chat is told once what distills changed, and nothing changed by hand", () => {
  save("a\n");
  // The first time there is nothing to tell, only where to begin.
  expect(mainNoteNews(vault)).toEqual([]);
  save("b\n", "1");
  save("by hand\n");
  save("c\n", "2");
  expect(mainNoteNews(vault)).toEqual(["- a", "+ b", "- by hand", "+ c"]);
  expect(mainNoteNews(vault)).toEqual([]);
});

test("the first run of a vault is told from where it began", () => {
  const before = save("a\n");
  save("b\n", "1");
  expect(mainNoteNews(vault, before)).toEqual(["- a", "+ b"]);
  expect(mainNoteNews(vault, before)).toEqual([]);
});

test("a folder that is no repository has none", () => {
  expect(mainNoteNews(top)).toEqual([]);
});
