import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { notePaths, readNotes } from "./folder-notes";

let top: string;
beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notes-")));
});
afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

const put = (file: string, text = "") => {
  fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
  fs.writeFileSync(path.join(top, file), text);
};

test("a folder on disk and the same folder in the vault read the same notes", () => {
  put("work/repo/.git/HEAD");
  put("work/repo/src/x");
  put("vault/NAPKIN.md");
  const wanted = ["NAPKIN.md", "work.md", "work/repo.md", "work/repo/src.md"];
  const from = (dir: string) =>
    notePaths(path.join(top, dir), path.join(top, "vault"), top);
  expect(from("work/repo/src")).toEqual(wanted);
  fs.mkdirSync(path.join(top, "vault/work/repo/src"), { recursive: true });
  expect(from("vault/work/repo/src")).toEqual(wanted);
  // A worktree counts as its main checkout.
  put("work/repo-fix/.git", `gitdir: ${top}/work/repo/.git/worktrees/fix\n`);
  put("work/repo-fix/src/x");
  expect(from("work/repo-fix/src")).toEqual(wanted);
  // A submodule in it is a folder of that repository.
  put(
    "work/repo-fix/lib/.git",
    "gitdir: ../../repo/.git/worktrees/fix/modules/lib\n",
  );
  expect(from("work/repo-fix/lib").at(-1)).toBe("work/repo/lib.md");
  // A folder outside home has only NAPKIN.md.
  expect(notePaths("/", path.join(top, "vault"), top)).toEqual(["NAPKIN.md"]);
});

test("reads those that say something, without frontmatter, cut at the limit", () => {
  put("vault/NAPKIN.md", "---\ntags: [x]\n---\nroot\n");
  put("vault/a.md", "");
  put("vault/a/b.md", "---\nmax_chars: 3\n---\nabcdef\n");
  const dir = path.join(top, "vault/a/b");
  fs.mkdirSync(dir, { recursive: true });
  const notes = readNotes(dir, path.join(top, "vault"));
  expect(notes.map((note) => note.path)).toEqual(["NAPKIN.md", "a/b.md"]);
  expect(notes[0].text).toBe("root");
  expect(notes[1].text).toMatch(/^abc\n\(cut here/);
});
