import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type NoteStore, noteStore, type Shown, shaOf } from "./note-store";

const NOTE =
  "# Shop\n\n- opens at 9\n- sells tea\n- pays by card\n- closed Monday\n";
const TEN = NOTE.replace("at 9", "at 10");
const A = { session: "a", conversation: "1" };
const B = { session: "b", conversation: "1" };

let top: string;
let store: NoteStore;
const open = (texts?: string): void => {
  store = noteStore({ folder: join(top, "own"), texts, log: () => {} });
};
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "note-store-"));
  open();
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const propose = (run: string, to: string, now = NOTE, chat = A) =>
  store.propose({ machine: "m", vault: "/v", run, now, to }, chat);
const one = (): Shown => {
  const [waits] = store.all().waiting;
  if (waits === undefined) throw new Error("nothing waits");
  return waits;
};
const seen = () => {
  const { id, stamp, text, draft } = one();
  return { id, stamp, sha: shaOf(draft ?? text) };
};

test("one change waits, whichever chats it comes from, and an answer that got lost asks nothing twice", () => {
  const id = propose("1", TEN);
  expect(propose("1", TEN)).toBe(id);
  expect(propose("2", NOTE.replace("tea", "coffee"), NOTE, B)).toBe(id);
  expect(one().text).toBe(TEN.replace("tea", "coffee"));
  expect(one().chats).toEqual([B, A]);
});

test("a yes is for exactly the text that was seen", () => {
  propose("1", TEN);
  const before = seen();
  propose("2", NOTE.replace("Monday", "Sunday"));
  expect(store.approve(before).code).toBe("changed");
  const now = seen();
  // Written into the file by an editor, after the person looked.
  writeFileSync(store.textFile(now.id), TEN.replace("tea", "poison"));
  expect(store.approve(now).code).toBe("changed");
  expect(store.approve({ ...now, sha: "" }).code).toBe("changed");
  expect(store.all().approved).toEqual([]);
  expect(store.approve(seen()).ok).toBe(true);
  expect(store.all().approved[0]?.text).toBe(TEN.replace("tea", "poison"));
  expect(store.approve(now).code).toBe("over");
});

test("what was typed stays when another change comes, and when the note is written meanwhile", () => {
  const id = propose("1", TEN) ?? "";
  const { stamp } = one();
  store.keep({ id, stamp, text: TEN.replace("at 10", "at 10 sharp\r") });
  propose("2", NOTE.replace("Monday", "Sunday"));
  const cash = NOTE.replace("by card", "in cash");
  propose("look", cash, cash);
  expect(one().draft).toMatch(/10 sharp\n[\s\S]*in cash[\s\S]*Sunday/);
});

test("a part taken out of the text is a no to that part, and a no isn't asked again", () => {
  const id = propose("1", TEN.replace("Monday", "Sunday")) ?? "";
  store.keep({ id, stamp: one().stamp, text: TEN });
  expect(store.approve(seen()).ok).toBe(true);
  store.taken(id);
  expect(propose("2", TEN.replace("Monday", "Sunday"), TEN)).toBeUndefined();
  const other = propose("3", TEN.replace("tea", "milk"), TEN) ?? "";
  expect(store.decline(other).ok).toBe(true);
  expect(propose("4", TEN.replace("tea", "milk"), TEN)).toBeUndefined();
});

test("it ends by itself when the note says something else there", () => {
  const id = propose("1", NOTE.replace("tea", "milk"));
  const beer = NOTE.replace("tea", "beer");
  propose("look", beer, beer);
  expect(store.all().waiting).toEqual([]);
  expect(store.all().ended).toEqual([{ id, how: "gone" }]);
});

test("a text that is too long, or says nothing new, isn't approved", () => {
  const id = propose("1", TEN) ?? "";
  store.keep({ id, stamp: one().stamp, text: NOTE });
  expect(store.approve(seen()).code).toBe("same");
  store.keep({ id, stamp: one().stamp, text: NOTE + "x".repeat(2000) });
  expect(store.approve(seen())).toMatchObject({ ok: false, code: "long" });
});

test("a link in the text's place is never followed", () => {
  const id = propose("1", TEN) ?? "";
  const secret = join(top, "secret");
  writeFileSync(secret, "a password");
  rmSync(store.textFile(id));
  symlinkSync(secret, store.textFile(id));
  expect(JSON.stringify(store.all())).not.toContain("a password");
});

test("after a restart: texts nobody waits for go, and a lost one comes back as it was proposed", () => {
  const id = propose("1", TEN) ?? "";
  const waiting = join(top, "own/waiting");
  const stray = join(waiting, "00000000-0000-0000-0000-000000000000");
  mkdirSync(stray);
  rmSync(join(waiting, id), { recursive: true });
  open();
  expect(existsSync(stray)).toBe(false);
  expect(readFileSync(store.textFile(id), "utf8")).toBe(TEN);
  expect(statSync(join(top, "own/main-note.json")).mode & 0o777).toBe(0o600);
});

test("a folder for the texts that comes later takes over what lies in the store's own", () => {
  const id = propose("1", TEN) ?? "";
  store.keep({ id, stamp: one().stamp, text: TEN.replace("tea", "typed") });
  const texts = join(top, "texts");
  mkdirSync(texts);
  open(texts);
  expect(store.textFile(id)).toBe(join(texts, id, "NAPKIN.md"));
  expect(one().draft).toContain("typed");
  expect(statSync(store.textFile(id)).mode & 0o777).toBe(0o660);
  expect(existsSync(join(top, "own/waiting"))).toBe(false);
  store.decline(id);
  expect(readdirSync(texts)).toEqual([]);
});

test("one process lands a yes, until it gives up or is gone", () => {
  propose("1", TEN);
  const at = seen();
  store.approve(at);
  expect([store.claim(at.id), store.claim(at.id)]).toEqual([true, false]);
  store.free(at.id);
  expect(store.claim(at.id)).toBe(true);
  // A process that ended in the middle.
  const file = join(top, "own/main-note.json");
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const held = readFileSync(file, "utf8");
  writeFileSync(file, held.replace(`"pid":${process.pid}`, `"pid":${pid}`));
  expect(store.claim(at.id)).toBe(true);
  store.taken(at.id);
  expect(store.claim(at.id)).toBe(false);
});

test("a save by somebody else's editor is told", async () => {
  const id = propose("1", TEN) ?? "";
  await new Promise<void>((told) => {
    const stop = store.watch(() => {
      stop();
      told();
    });
    writeFileSync(store.textFile(id), `${TEN}- more\n`);
  });
  expect(one().draft).toContain("- more");
});
