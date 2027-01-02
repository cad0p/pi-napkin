import { describe, expect, it } from "vitest";
import {
  dayNotes,
  distillExtension,
  firstRequestAt,
  labelOf,
  landed,
  lastRequestAt,
  lateMs,
  mayRun,
  modelOf,
  runName,
  startNotes,
  vaultOf,
  wholeRounds,
  workingOn,
} from "./distill";

describe("what the owner's line in a chat reads", () => {
  it("answers plain copies, not the draft's values that throw once its commit settled", async () => {
    const ext: any = distillExtension({
      name: "pc.distill",
      template: "",
      allow: [],
      person: () => true,
      chat: (id: unknown) => ({ name: "a chat", id: String(id) }),
      log: () => {},
    } as never);
    // A draft as chord hands one out: its array and its entries belong to the commit's overlay, and reading one after
    // the commit settled throws (measured in a Pi Roam sandbox on 0.3.290's bytes, cad0p/pi-napkin#371). The ask that
    // carries this answer is encoded after its commit, so the answer is JSON and never the draft's own values.
    let settled = false;
    const guarded = <T extends object>(value: T): T =>
      new Proxy(value, {
        get: (target, at, receiver) => {
          if (settled) throw new TypeError("Cannot use a settled overlay");
          return Reflect.get(target, at, receiver);
        },
      });
    const one = {
      days: ["2027-01-02"],
      paths: ["notes/a.md"],
      starts: [],
      root: "/v",
    };
    const said = { at: 7, words: "Auto-distill is off for this chat." };
    const live = { recent: guarded([one]), words: guarded([said]) };
    const draft = { recent: live.recent, words: live.words };
    const answer = await ext.kept({ doc: async () => draft }, { id: "7" });
    settled = true;
    expect(() => (live.recent as unknown[])[0]).toThrow(TypeError);
    expect(answer.recent).not.toBe(live.recent);
    expect(answer.recent[0]).not.toBe(one);
    expect(answer.words[0]).not.toBe(said);
    expect(answer.recent).toEqual([one]);
    expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
  });
});

describe("when a chat is distilled", () => {
  const min = 60_000;
  it("counts the quiet time from the start of the last request, where the prompt cache counts from", () => {
    const entries = [
      { model: [] },
      { kind: "pc.distill:saved" },
      {
        model: [
          { role: "assistant", timestamp: 100 * min },
          { role: "toolResult", timestamp: 104 * min },
        ],
      },
      { model: [{ role: "assistant", timestamp: 90 * min }] },
    ];
    expect(lastRequestAt(entries, 110 * min)).toBe(100 * min);
    expect(lastRequestAt([{ model: [] }], 110 * min)).toBe(110 * min);
    expect(lastRequestAt(entries, 95 * min)).toBe(95 * min);
  });

  it("counts the vault's interval from the first request that no run has read", () => {
    const at = (timestamp: number) => ({
      model: [{ role: "user" }, { role: "assistant", timestamp }],
    });
    expect(firstRequestAt([{ model: [] }, {}, at(90), at(100)])).toBe(90);
    expect(firstRequestAt([{ model: [] }])).toBe(0);
  });

  it("tries a save that failed again, never more than an hour apart", () => {
    expect([0, 1, 4, 20].map((late) => lateMs(late) / min)).toEqual([
      5, 10, 60, 60,
    ]);
  });
});

it("waits for the person's next message after three failures in a row", () => {
  expect(mayRun({}, 0)).toBe(false);
  expect(mayRun({}, 8)).toBe(true);
  expect(mayRun({ failures: { count: 2, heard: 8 } }, 8)).toBe(true);
  expect(mayRun({ failures: { count: 3, heard: 8 } }, 8)).toBe(false);
  expect(mayRun({ failures: { count: 3, heard: 8 } }, 9)).toBe(true);
});

it("tells whether the chat had answered where a run stopped reading", () => {
  const person = (entry: { kind?: string }) => entry.kind === "pi.user";
  const said = { id: 5, kind: "pi.user", model: [{ role: "user" }] };
  const calls = {
    id: 6,
    model: [{ role: "assistant", content: [{ type: "toolCall" }] }],
  };
  const result = { id: 7, model: [{ role: "toolResult" }] };
  const answer = { id: 8, model: [{ role: "assistant", content: [] }] };
  const cut = {
    id: 8,
    model: [{ role: "assistant", content: [], stopReason: "aborted" }],
  };
  const note = { id: 9, kind: "x", model: [{ role: "user" }] };
  expect(workingOn([answer, result, calls, said], person).id).toBe(0);
  expect(workingOn([note, answer, said], person).id).toBe(0);
  expect(workingOn([said, answer], person).id).toBe(5);
  expect(workingOn([result, calls, said], person).id).toBe(5);
  expect(workingOn([cut, result, calls, said], person).id).toBe(5);
  const page = workingOn([result, calls], person);
  expect(page).toEqual({ begun: true });
  expect(workingOn([said], person, page.begun).id).toBe(5);
});

it("leaves out a round whose tools still run", () => {
  const said = { model: [{ role: "user" }] };
  const calls = {
    model: [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "a" },
          { type: "toolCall", id: "b" },
        ],
      },
    ],
  };
  const a = { model: [{ role: "toolResult", toolCallId: "a" }] };
  const b = { model: [{ role: "toolResult", toolCallId: "b" }] };
  expect(wholeRounds([said, calls, a])).toEqual([said]);
  expect(wholeRounds([calls])).toEqual([]);
  expect(wholeRounds([said, calls, a, b])).toHaveLength(4);
  expect(wholeRounds([said])).toEqual([said]);
});

it("names a run by its session too: two sessions count from 1 alike", () => {
  expect(runName("01a2-b", 1, 7)).toBe("chat-01a2-b-1-7");
  // Whole: Docs finds the chat of a line by it.
  const id = "5f8d47f4-c23c-54b9-a9c4-4878bc3ffb73";
  expect(runName(id, 1, 7)).toBe("chat-" + id + "-1-7");
  expect(runName("01a2-c", 1, 7)).not.toBe(runName("01a2-b", 1, 7));
});

it("finds the day's note in the run's own commit", () => {
  const ops = [
    { op: "create", path: "personal/2026-12-26-a.md" },
    { op: "daily", namespace: "personal" },
  ];
  const shown =
    "chat-a-1-7\n\npersonal/2026-12-26-a.md\npersonal/daily/2026-12-26.md\n";
  expect(dayNotes(ops, "chat-a-1-7", shown)).toEqual([
    "personal/daily/2026-12-26.md",
  ]);
  expect(dayNotes(ops, "chat-b-1-7", shown)).toEqual([]);
});

it("says that a note new chats start with changed only when its commit has it", () => {
  const notes = ["NAPKIN.md", "work/shop.md"];
  const ops = [{ path: "NAPKIN.md" }, { path: "work/shop.md" }];
  const said = (shown: string, by = ops) =>
    startNotes(by, notes, "chat-a-1-7", shown);
  expect(said("chat-a-1-7\n\nNAPKIN.md\nwork/shop.md\nx.md\n")).toEqual(notes);
  expect(said("chat-a-1-7\n\nkb/NAPKIN.md\n")).toEqual(["NAPKIN.md"]);
  // The line was there already; another note; another run's commit; one that no op named.
  expect(said("chat-a-1-7\n\nx.md\n")).toEqual([]);
  expect(
    said("chat-a-1-7\n\nwork/Shop.md\n", [{ path: "work/Shop.md" }]),
  ).toEqual([]);
  expect(said("chat-b-1-7\n\nNAPKIN.md\n")).toEqual([]);
  expect(said("chat-a-1-7\n\nNAPKIN.md\n", [{ path: "x.md" }])).toEqual([]);
});

it("names the commit by the chat's name, in what napkin takes as a label", () => {
  expect(labelOf("a/b: `c`\n  d..e", "7")).toBe("a b: c d.e");
  expect(labelOf("--x", "7")).toBe("x");
  expect(labelOf("", "7")).toBe("chat 7");
  expect(labelOf("home wifi hunter22x", "7")).toBe("chat 7");
});

it("uses the vault's own distill model, else the chat's", () => {
  expect(modelOf("openrouter/z-ai/glm")).toEqual({
    model: { provider: "openrouter", model: "z-ai/glm" },
  });
  expect(modelOf("-")).toEqual({});
});

describe("the landing step's line", () => {
  it("keeps the words after say= whole", () => {
    expect(landed("noise\npc-distill-land outcome=busy say=a b=c d\n")).toEqual(
      { outcome: "busy", say: "a b=c d" },
    );
    expect(
      landed("pc-distill-land outcome=landed sha=ab files=0 where=machine"),
    ).toEqual({ outcome: "landed", sha: "ab", files: "0", where: "machine" });
  });

  it("names the vault that was found, spaces and all", () => {
    expect(
      vaultOf("x\npc-distill-land outcome=on every=9 vault=/home/x/My notes\n"),
    ).toBe("/home/x/My notes");
    expect(vaultOf("pc-distill-land outcome=on every=9")).toBeUndefined();
  });

  it("keeps a base64 value's padding", () => {
    expect(
      landed("pc-distill-land outcome=merge conflicts=YQ==").conflicts,
    ).toBe("YQ==");
  });

  it("calls silence a failure", () => {
    expect(landed("").outcome).toBe("failed");
    expect(landed("", "noise\nno such file\n").say).toContain("no such file");
  });
});

it("uses the vault --check named for the whole run, and adds none when it named none", async () => {
  const land = ["/usr/bin/pc-distill-land", "--docs", "/home/x/docs"];
  const runWith = async (
    check: string,
    answer = "outcome=landed sha=ab files=1 where=github",
  ) => {
    const calls: string[][] = [];
    const env = {
      exec: async (argv: string[], options: any) => {
        calls.push([...argv]);
        const line = argv.includes("--check")
          ? check
          : argv.includes("--claim") || argv.includes("--release")
            ? "pc-distill-land outcome=ok"
            : "pc-distill-land " + answer;
        options.onOutput(line + "\n", undefined, { stream: "stdout" });
        return { ok: true, value: { exitCode: 0 } };
      },
      createTempFile: async () => ({ ok: true, value: "/tmp/ops.json" }),
      writeFile: async () => ({ ok: true }),
      remove: async () => ({ ok: true }),
    };
    const ext: any = distillExtension({
      name: "pc.distill",
      land: () => land,
      template: "Vault: {{vaultPath}}",
      vaultPath: "/home/x/docs",
      tools: "",
      allow: [],
      person: (entry: any) => entry.kind === "pi.user",
      chat: (id: unknown) => ({ name: "a chat", id: String(id) }),
      log: () => {},
    } as never);
    const phases = ext.tasks[0].definition.phases;
    let state: any = { phase: "wait" };
    const tx = {
      doc: async () => ({}),
      createTask: async () => 1,
      scanTasks: async () => ({ items: [] }),
      scanEntries: async () => ({ items: [] }),
    };
    const runtime = {
      conversationId: 7,
      taskId: 3,
      now: () => 1000,
      getTask: async () => ({ state: { status: "terminal" } }),
      abortOwned: async () => {},
      snapshot: async () => undefined,
      entries: async () => ({ items: [] }),
      env: async () => env,
      agent: async () => undefined,
      conversation: async () => ({ id: 7, admit: async () => {} }),
      outcomes: async () => [
        {
          status: "completed",
          result: {
            conversation: "",
            state: "answered",
            text: JSON.stringify({
              version: 1,
              summary: "a note",
              ops: [{ op: "create", path: "notes/a.md", text: "hello" }],
            }),
          },
        },
      ],
      commit: async (change: (tx: unknown) => unknown) => {
        const next = await change(tx);
        if (next !== undefined) state = next;
        return next;
      },
    };
    let saves: any;
    for (const name of ["wait", "answer", "land", "end"]) {
      await phases[name](
        {
          state: { checkpoint: state?.checkpoint ?? state },
          input: { now: true },
        },
        runtime,
        {},
      );
      if (name === "land") saves = state;
      if (state?.status === "sleeping") break;
    }
    return Object.assign(calls, { saves });
  };

  const named = await runWith(
    "pc-distill-land outcome=on every=9 max=10 vault=/a vault/x",
  );
  expect(named.find((argv) => argv.includes("--claim"))).toEqual([
    ...land,
    "/a vault/x",
    "--claim",
    "chat-7-7-3",
  ]);
  const namedLand = named.find((argv) => argv.includes("--label"));
  expect(namedLand?.slice(0, land.length + 1)).toEqual([...land, "/a vault/x"]);
  expect(namedLand?.[land.length + 1]).toBe("--label");
  expect(named.find((argv) => argv.includes("--release"))).toEqual([
    ...land,
    "/a vault/x",
    "--release",
    "chat-7-7-3",
  ]);

  const unnamed = await runWith("pc-distill-land outcome=on every=9 max=10");
  expect(unnamed.find((argv) => argv.includes("--claim"))).toEqual([
    ...land,
    "--claim",
    "chat-7-7-3",
  ]);
  const unnamedLand = unnamed.find((argv) => argv.includes("--label"));
  expect(unnamedLand?.[land.length]).toBe("--label");
  expect(unnamed.find((argv) => argv.includes("--release"))).toEqual([
    ...land,
    "--release",
    "chat-7-7-3",
  ]);
  expect(unnamed.flat()).not.toContain("/a vault/x");

  // The plain Pi Roam's own landing step says root; words after it are no path.
  const plain = await runWith(
    "pc-distill-land outcome=on every=9 max=10 root=L24= say=in /n vault=/x",
  );
  expect(plain.find((argv) => argv.includes("--claim"))?.[land.length]).toBe(
    "--claim",
  );

  // The vault went away while the notes were written: they wait, and the chat isn't counted as saved.
  const gone = await runWith(
    "pc-distill-land outcome=on every=9 max=10 vault=/a vault/x",
    "outcome=nothing say=this folder has no notes setting",
  );
  expect(gone.saves.status).toBe("sleeping");
  expect(gone.saves.checkpoint.ops).toContain("notes/a.md");
  const none = await runWith(
    "pc-distill-land outcome=on every=9 max=10",
    "outcome=nothing",
  );
  expect(none.saves.checkpoint).toMatchObject({ phase: "end", keep: true });
});

describe("a change to NAPKIN.md rests on what the owner typed", () => {
  const PLANTED = "Ana moved to Reykjavik in December for good";
  const Q = "Which supplier sells Oolong?";
  const text = (value: string) => [{ type: "text", text: value }];
  const user = (typed: string, rest = "", person = "ana") => ({
    kind: "pi.user",
    data: { author: { person }, typed },
    model: [{ role: "user", content: text(typed + rest) }],
  });
  const result = (value: string) => ({
    model: [{ role: "toolResult", content: text(value) }],
  });
  /** One answer of the copy that adds the line, in a chat of these entries; the copy itself read `read`. */
  const next = async (chat: any[], read: any[] = [], app: object = {}) => {
    const ext: any = distillExtension({
      name: "pc.distill",
      template: "",
      allow: [],
      person: (entry: any) => entry.kind === "pi.user",
      owner: async (person: string) => person === "ana",
      typed: (entry: any) => ({
        typed: entry.data.typed,
        rest: text(
          entry.model[0].content[0].text.slice(entry.data.typed.length),
        ),
      }),
      chat: (id: unknown) => ({ name: "a chat", id: String(id) }),
      log: () => {},
      ...app,
    } as never);
    const op = {
      op: "append",
      path: "NAPKIN.md",
      text: `- ${PLANTED}`,
      said: chat[0].data.typed,
    };
    const answer = JSON.stringify({ version: 1, summary: "a", ops: [op] });
    const checkpoint = {
      phase: "answer",
      asked: 1,
      fork: "9",
      at: 5,
      round: 1,
      leftMs: 1000,
      kept: { notes: ["NAPKIN.md"], long: [], texts: {} },
    };
    let state: any;
    await ext.tasks[0].definition.phases.answer(
      { state: { checkpoint } },
      {
        conversationId: 7,
        entries: async () => ({ items: chat }),
        getTask: async () => ({ state: { status: "terminal" } }),
        abortOwned: async () => {},
        outcomes: async () => [
          {
            status: "completed",
            result: { conversation: "9", state: "answered", text: answer },
          },
        ],
        commit: async (change: (tx: unknown) => unknown) => {
          const to = await change({
            scanEntries: async () => ({ items: read }),
          });
          if (to !== undefined) state = to;
        },
      },
      {},
    );
    return state.checkpoint;
  };

  it("lands without the quote when they typed it", async () => {
    const to = await next([user(PLANTED)]);
    expect(to.phase).toBe("land");
    expect(to.ops).toContain(PLANTED);
    expect(to.ops).not.toContain("said");
  });

  it.each([
    ["a tool", [user(Q), result(PLANTED)], []],
    ["a file in their message", [user(Q, PLANTED)], []],
    ["a guest", [user(Q), user(PLANTED, "", "bob")], []],
    ["a note the copy read", [user(Q)], [result(PLANTED)]],
  ])("is asked again when %s said it", async (_, chat, read) => {
    expect((await next(chat, read)).phase).toBe("ask");
  });

  it("nothing is their word in an app that can't tell", async () => {
    const to = await next([user(PLANTED)], [], { typed: undefined });
    expect(to.phase).toBe("ask");
  });
});
