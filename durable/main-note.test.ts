import { describe, expect, it } from "vitest";
import { afterOps } from "../shared/distill/waiting.ts";
import { inConflict } from "./distill.ts";
import { type Asks, mainNoteTasks, type Waits } from "./main-note.ts";

/** One chat of an app that asks: the note, what is asked, and the tasks as the engine would run them. */
function app(note: string, waits: Waits = "here") {
  const here = {
    note,
    github: undefined as string | undefined,
    asked: [] as { now: string; to: string }[],
    lines: [] as any[],
    /** The names a save wrote, which the chat's line no longer carries (distill.ts, SavedNote). */
    kept: [] as any[],
    /** What a line said: the words live beside the chat, never in it (distill.ts, words). */
    words: [] as { at: number; words: string }[],
    logs: [] as string[],
    landings: 0,
    offline: false,
    lost: false,
    /** Another note has two versions, until a landing without ops keeps both. */
    conflict: false,
  };
  const tasks: { definition: any; input: any; status: string }[] = [];
  const asks: Asks = {
    propose: async ({ now, to }) => {
      if (here.offline) throw new Error("nobody can be asked now");
      here.asked.push({ now, to });
      return waits;
    },
  };
  const main = mainNoteTasks({
    name: "x",
    asks,
    read: async () => here.note,
    land: async (_env, _vault, _chat, what): Promise<any> => {
      here.landings++;
      if (what === undefined) {
        here.conflict = false;
        here.note = here.github ?? here.note;
        here.github = undefined;
        return { outcome: "nothing" };
      }
      if (here.conflict) return { outcome: "merge" };
      const after = afterOps(
        here.github ?? here.note,
        JSON.parse(what.ops).ops,
      );
      if ("problem" in after) return { outcome: "ops", say: after.problem };
      here.note = after.text;
      here.github = undefined;
      if (here.lost) {
        here.lost = false;
        throw new Error("the connection was lost");
      }
      return { outcome: "landed", sha: "1", where: "github" };
    },
    tell: async (_tx, _chat, _runtime, about, line) =>
      here.lines.push({ about, ...line }),
    keep: async (_tx, _chat, names) => {
      here.kept.push(names);
    },
    word: async (_tx, _chat, at, words) => {
      here.words.push({ at, words });
    },
    log: (message) => here.logs.push(message),
  });
  const tx = {
    createTask: async (definition: any, input: any) => {
      tasks.push({
        definition: definition.definition,
        input,
        status: "pending",
      });
    },
    scanTasks: async ({ kind, status }: any) => ({
      items: tasks.filter(
        (one) => one.definition.name === kind && one.status === status,
      ),
    }),
  };
  /** Runs what is there to its end, through as many tries as it takes. */
  const run = async (tries = 3) => {
    for (let one = next(); one !== undefined; one = next()) {
      let checkpoint = one.definition.initial();
      for (let left = tries; left > 0 && one.status !== "terminal"; left--) {
        const state = await one.definition.phases[checkpoint.phase](
          { input: one.input, state: { checkpoint } },
          {
            conversationId: 7,
            taskId: 3,
            now: () => 0,
            env: async () => ({ id: "m" }),
            conversation: async () => ({}),
            commit: async (change: (tx: unknown) => unknown) => change(tx),
          },
          {},
        );
        if (state?.status === "sleeping") checkpoint = state.checkpoint;
        else one.status = "terminal";
      }
      if (one.status !== "terminal") one.status = "sleeping";
    }
  };
  const next = () => tasks.find((one) => one.status === "pending");
  const yes = (text: string, now = note, id = "q1") =>
    main.approved(tx, 7, { id, machine: "m", vault: "/v", now, text });
  return { here, main, tx, run, yes, tasks };
}

const NOTE = "# Shop\n\n- opens at 9\n- sells tea\n- pays by card\n";
const LATER = NOTE.replace("at 9", "at 10");

describe("a change of NAPKIN.md is asked for", () => {
  const propose = async (
    it: ReturnType<typeof app>,
    was = NOTE,
    to = LATER,
  ) => {
    await it.main.propose(it.tx, 7, { vault: "/v", run: "r", was, to });
    await it.run();
  };

  it("and nothing is written", async () => {
    const it = app(NOTE);
    await propose(it);
    expect(it.here).toMatchObject({
      note: NOTE,
      landings: 0,
      lines: [],
      asked: [{ now: NOTE, to: LATER }],
    });
  });

  it("as a change of the note as it is now, and what somebody wrote meanwhile stays", async () => {
    const now = NOTE.replace("by card", "in cash");
    const it = app(now);
    await propose(it);
    expect(it.here.asked).toEqual([{ now, to: now.replace("at 9", "at 10") }]);
    const same = app(NOTE.replace("at 9", "at 8"));
    await propose(same);
    expect(same.here.asked).toEqual([]);
  });

  it("again later while nobody can be asked, and still nothing is written", async () => {
    const it = app(NOTE);
    it.here.offline = true;
    await propose(it);
    expect(it.here).toMatchObject({ note: NOTE, landings: 0 });
    expect(it.here.logs).toHaveLength(1);
    expect(it.tasks[0]?.status).toBe("sleeping");
  });

  it("and a look only says what the note says", async () => {
    const it = app(NOTE);
    await it.main.look(it.tx, 7, "/v");
    await it.main.look(it.tx, 7, "/v");
    expect(it.tasks).toHaveLength(1);
    await it.run();
    expect(it.here.asked).toEqual([{ now: NOTE, to: NOTE }]);
  });
});

describe("after the owner's yes", () => {
  it("exactly the approved text is saved, once", async () => {
    const it = app(NOTE);
    expect(await it.yes(LATER)).toBe(true);
    expect(await it.yes(LATER)).toBe(false);
    await it.run();
    expect(await it.yes(LATER)).toBe(false);
    expect(it.here).toMatchObject({ note: LATER, landings: 1 });
    // The chat's line carries STATE ONLY (an entry reaches every browser that shows the chat); what was written, its
    // commit and the repository's path are the owner's, in the chat's document.
    expect(it.here.lines).toMatchObject([
      { about: "saved", at: expect.any(Number) },
    ]);
    expect(it.here.lines[0].paths).toBeUndefined();
    expect(it.here.lines[0].root).toBeUndefined();
    expect(it.here.kept).toMatchObject([
      { paths: ["NAPKIN.md"], starts: ["NAPKIN.md"], sha: "1" },
    ]);
  });

  it("a conflict in another note is settled by a landing without it first", async () => {
    const it = app(NOTE);
    it.here.conflict = true;
    await it.yes(LATER);
    await it.run();
    expect(it.here).toMatchObject({ note: LATER, landings: 3 });
  });

  it("a landing whose answer was lost isn't done twice", async () => {
    const it = app(NOTE);
    it.here.lost = true;
    await it.yes(LATER);
    await it.run();
    expect(it.here).toMatchObject({ note: LATER, landings: 1 });
    expect(it.here.lines).toHaveLength(1);
  });

  it.each([
    ["here", (it: ReturnType<typeof app>, now: string) => (it.here.note = now)],
    [
      "on GitHub",
      (it: ReturnType<typeof app>, now: string) => (it.here.github = now),
    ],
  ])(
    "a note written meanwhile %s stays, and the rest is asked anew",
    async (_, write) => {
      const now = NOTE.replace("at 9", "at 8");
      const it = app(NOTE);
      await it.yes(LATER.replace("by card", "in cash"));
      write(it, now);
      await it.run();
      expect(it.here.note).toBe(now);
      // The line in the chat is state only; its words are the owner's, beside it.
      expect(it.here.lines[0].said).toBe(true);
      expect(it.here.words[0].words).toContain("asked again");
      expect(it.here.asked).toEqual([
        { now, to: now.replace("by card", "in cash") },
      ]);
    },
  );

  it("nothing is asked when nothing is left of it", async () => {
    const it = app(NOTE);
    await it.yes(LATER);
    it.here.note = NOTE.replace("at 9", "at 8");
    await it.run();
    expect(it.here.lines[0].said).toBe(true);
    expect(it.here.words[0].words).toContain("Nothing is left");
    expect(it.here.asked).toEqual([]);
  });
});

it("the landing step settles a conflict in a note chats start with, never the run", () => {
  const got = (conflicts: string, outcome = "merge") => ({
    outcome,
    conflicts: btoa(conflicts),
  });
  const notes = ["NAPKIN.md", "work/shop.md"];
  for (const path of ["NAPKIN.md", "notes/napkin.md", "work/shop.md"])
    expect(inConflict(got(`=== a.md\nx\n=== ${path}\ny\n`), notes)).toBe(true);
  expect(inConflict(got("=== a.md\nNAPKIN.md\n=== shop.md\n"), notes)).toBe(
    false,
  );
  expect(inConflict(got("=== NAPKIN.md\n", "ops"), notes)).toBe(false);
});
