import { expect, it } from "vitest";
import {
  contextExtension,
  ELSEWHERE_LINE,
  errorLine,
  FAILED_LINE,
} from "./context";

/** A machine whose context-tool answers from `answers`, by op. */
const machine = (answers: Record<string, object>, asked: string[]) => ({
  cwd: "/work",
  exec: async (command: string[], options: any) => {
    const request = JSON.parse(command.at(-1) ?? "");
    asked.push(request.op);
    options.onOutput("a line before\n", undefined, { stream: "stdout" });
    options.onOutput(`${JSON.stringify(answers[request.op])}\n`, undefined, {
      stream: "stdout",
    });
    return {};
  },
});

/** A store with one doc and the tasks made in it. */
function store() {
  const doc: { by?: string } = {};
  const tasks: unknown[] = [];
  const tx = {
    doc: async () => doc,
    createTask: async (task: unknown) => tasks.push(task),
  };
  return { doc, tasks, tx };
}

const declared = [{ name: "kb_read", description: "Read", parameters: {} }];

it("brings the overview once per chat, and the sentence once per folder", async () => {
  const { tasks, tx, doc } = store();
  const asked: string[] = [];
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: (change) => change(tx),
    log: () => {},
  });
  const input = {
    conversationId: 7,
    env: machine({ prompt: { section: "A vault." } }, asked),
  };
  const section = napkin.sections[0];
  expect(await section?.render(input, {})).toBe("A vault.");
  expect(await section?.render(input, {})).toBe("A vault.");
  expect(asked).toEqual(["prompt"]);
  expect(tasks.length).toBe(1);
  expect(doc).toEqual({ by: "7" });

  const wrote: any[] = [];
  const { initial, phases } = (napkin.tasks[0] as any).definition;
  expect(initial().phase).toBe("notes");
  let inChat: object[] = [];
  let state: any;
  const run = async (phase: any, before: object = {}) => {
    // pi-durable faults a phase that returns without writing its state ("returned without durable progress"): a phase
    // leaves its state in the commit, never in what it returns.
    state = undefined;
    const said = await phase(
      { state: { checkpoint: { failed: 0, ...before } } },
      {
        conversationId: 7,
        entries: async () => ({ items: inChat }),
        env: async () =>
          machine(
            {
              notes: { messages: ["The notes."] },
              message: { messages: ["The map."] },
            },
            asked,
          ),
        conversation: async () => ({
          admit: async (_tx: unknown, intent: unknown) => wrote.push(intent),
          waitForIdle: async () => {},
        }),
        commit: async (change: (tx: unknown) => unknown) => {
          state = await change(tx);
        },
        now: () => 1,
      },
      {},
    );
    expect(said).toBeUndefined();
    expect(state).toBeDefined();
    return state;
  };
  const entry = (op: string, content: string) => ({
    type: "write",
    entry: {
      kind: "pc.napkin:overview",
      data: { op, first: true },
      model: [{ role: "user", content, timestamp: 1 }],
    },
  });
  // The notes don't wait for the overview, which can take long to build.
  expect((await run(phases.notes)).checkpoint.phase).toBe("message");
  expect(wrote).toEqual([entry("notes", "The notes.")]);
  const next = (await run(phases.message, { expected: 1 })).checkpoint;
  expect(next.phase).toBe("fold");
  expect((await run(phases.fold)).status).toBe("terminal");
  const both = [entry("notes", "The notes."), entry("message", "The map.")];
  expect(wrote).toEqual(both);

  // A fork has a task of its own, which brings only what its chat didn't have yet at that point.
  await napkin.start(tx, 7);
  expect(tasks.length).toBe(1);
  await napkin.start(tx, 8);
  expect(tasks.length).toBe(2);
  inChat = [{ kind: "pi.user", data: {} }, both[0]?.entry ?? {}];
  await run(phases.notes);
  expect(wrote.length).toBe(2);
  await run(phases.message);
  expect(wrote.length).toBe(3);
  // An entry of an older version has both.
  inChat = [{ kind: "pc.napkin:overview", data: {} }];
  await run(phases.notes);
  await run(phases.message);
  expect(wrote.length).toBe(3);
});

it("moves the notes in front of the chat's first words, so a copy begins as its first request did", async () => {
  const { tx } = store();
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  await napkin.start(tx, 7);
  const wrote: any[] = [];
  const note = { role: "user", content: "The notes.", timestamp: 1 };
  const hello = { role: "user", content: "Hello", timestamp: 2 };
  const answer = { role: "assistant", content: [], timestamp: 3 };
  const person = { id: 1, conversationId: 7, kind: "pi.user", model: [hello] };
  const said = {
    id: 2,
    conversationId: 7,
    kind: "pi.assistant",
    model: [answer],
  };
  const notes = {
    id: 3,
    conversationId: 7,
    kind: "pc.napkin:overview",
    data: { op: "notes" },
    model: [note],
  };
  // A chat this one is a copy of: its entries are not this chat's to edit.
  const inherited = { ...person, id: 9, conversationId: 6 };
  const run = async (inChat: any[], fold = 0) => {
    let state: any;
    const left = await (napkin.tasks[0] as any).definition.phases.fold(
      { state: { checkpoint: { phase: "fold", fold } } },
      {
        conversationId: 7,
        entries: async () => ({ items: inChat }),
        conversation: async () => ({
          admit: async (_tx: unknown, intent: unknown) => wrote.push(intent),
          waitForIdle: async () => {},
        }),
        commit: async (change: (tx: unknown) => unknown) => {
          state = await change(tx);
        },
        now: () => 4,
      },
      {},
    );
    // pi-durable faults a phase whose state it did not write, and the retry goes with the fault.
    expect(left).toBeUndefined();
    return state;
  };
  // The entry with the notes is placed behind the answer, so it is not in the chat yet: the fold waits, in a commit.
  expect(await run([person, said])).toEqual({
    status: "sleeping",
    until: 1004,
    checkpoint: { phase: "fold", failed: 0, fold: 1 },
  });
  expect(wrote).toEqual([]);
  // Tried as often as it may: the task ends in a commit rather than waiting for good.
  expect((await run([person, said], 5)).status).toBe("terminal");
  expect(wrote).toEqual([]);
  // Behind the answer it is: the notes move in front of the person's first words, out of their own place.
  expect((await run([person, said, notes])).status).toBe("terminal");
  expect(wrote).toEqual([
    {
      type: "write",
      entry: {
        kind: "pc.napkin:order",
        data: { op: "notes" },
        edits: [
          { target: 3, action: "omit" },
          { target: 1, action: "replace", messages: [note, hello] },
        ],
      },
    },
  ]);
  // Nothing to move still leaves a state in a commit: pi-durable ends a task that wrote none as a fault, on every new
  // chat ("phase fold returned without durable progress").
  expect((await run([])).status).toBe("terminal");
  wrote.length = 0;
  expect((await run([inherited, notes])).status).toBe("terminal");
  // The notes are already in front of the words (a chat opened before the person wrote).
  expect((await run([notes, { ...person, id: 4 }])).status).toBe("terminal");
  expect((await run([said, notes])).status).toBe("terminal");
  expect(wrote).toEqual([]);
});

it("lets a new chat's first request wait for the folders' notes, and keeps them in front in every later one", async () => {
  const { tx } = store();
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  const before = (napkin.hooks[0] as any).handlers.beforeRequest;
  const user = { role: "user", content: "Hello" };
  const messages = [{ role: "system", content: "S" }, user];
  const api = { conversationId: 7 };
  // A chat nobody brings notes to doesn't wait.
  expect(await before({ messages }, api, {})).toBeUndefined();

  await napkin.start(tx, 7);
  const sent = before({ messages }, api, {});
  await (napkin.tasks[0] as any).definition.phases.notes(
    { state: { checkpoint: { failed: 0 } } },
    {
      conversationId: 7,
      entries: async () => ({ items: [] }),
      env: async () => machine({ notes: { messages: ["The notes."] } }, []),
      conversation: async () => undefined,
      commit: (change: (tx: unknown) => unknown) => change(tx),
      now: () => 1,
    },
    {},
  );
  const note = { role: "user", content: "The notes.", timestamp: 1 };
  const first = { messages: [messages[0], note, user] };
  expect(await sent).toEqual(first);
  // The same request again, after a failed one.
  expect(await before({ messages }, api, {})).toEqual(first);
  // A chat that has them already.
  expect(await before(first, api, {})).toBeUndefined();
  // The next request of the same run: the entry was placed behind the round of tools, and the request begins as before.
  const round = [
    { role: "assistant", content: [] },
    { role: "toolResult", content: [] },
  ];
  expect(
    await before({ messages: [...messages, ...round, note] }, api, {}),
  ).toEqual({ messages: [...first.messages, ...round] });
  // Not placed yet, it is there too.
  expect(await before({ messages: [...messages, ...round] }, api, {})).toEqual({
    messages: [...first.messages, ...round],
  });
});

/** A chat's task and hook against a store that keeps what is written. A late text is not made to wait for `idle`. */
async function chat(answers: Record<string, object>, items: any[] = []) {
  const { tx } = store();
  const told: string[] = [];
  const lines: { lines: string[] } = { lines: [] };
  const both = {
    ...tx,
    doc: async (token: any) =>
      token.definition.scope === "session" ? lines : tx.doc(),
  };
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
    told: (_id, line) => told.push(line),
  });
  await napkin.start(both, 7);
  const did: any[] = [];
  const run = async (phase: string, checkpoint: object, id = 7) => {
    let state: any;
    await (napkin.tasks[0] as any).definition.phases[phase](
      { state: { checkpoint: { phase, failed: 0, ...checkpoint } } },
      {
        conversationId: id,
        taskId: 3,
        entries: async () => ({ items }),
        env: async () => machine(answers, []),
        conversation: async () => ({
          admit: async (_tx: unknown, { entry }: any) => did.push(entry),
          waitForIdle: async () => did.push("idle"),
        }),
        commit: async (change: (tx: unknown) => unknown) => {
          state = await change(both);
        },
        now: () => 1,
      },
      {},
    );
    return state;
  };
  const before = (messages: any[], id = 7) =>
    (napkin.hooks[0] as any).handlers.beforeRequest(
      { messages },
      { conversationId: id, entries: async () => ({ items }) },
      {},
    );
  return { napkin, tx: both, did, told, run, before };
}

it("puts an overview that is ready in time in front with the notes, and folds both", async () => {
  const items: any[] = [];
  const { did, run, before } = await chat(
    {
      notes: { messages: ["The notes."] },
      message: { messages: ["The map."] },
    },
    items,
  );
  const hello = { role: "user", content: "Hello" };
  const sent = before([hello]);
  const second = (await run("notes", {})).checkpoint;
  const third = (await run("message", second)).checkpoint;
  expect(third).toEqual({ phase: "fold", failed: 0, fold: 0, expected: 2 });
  const note = { role: "user", content: "The notes.", timestamp: 1 };
  const map = { role: "user", content: "The map.", timestamp: 1 };
  expect(await sent).toEqual({ messages: [note, map, hello] });
  expect(did).not.toContain("idle");
  items.push(
    { id: 1, conversationId: 7, kind: "pi.user", model: [hello] },
    { id: 2, conversationId: 7, ...did[0] },
  );
  // Only one of the two is in the chat yet.
  expect((await run("fold", third)).checkpoint).toEqual({
    ...third,
    fold: 1,
  });
  items.push({ id: 3, conversationId: 7, ...did[1] });
  expect((await run("fold", third)).status).toBe("terminal");
  expect(did.at(-1).edits).toEqual([
    { target: 2, action: "omit" },
    { target: 3, action: "omit" },
    { target: 1, action: "replace", messages: [note, map, hello] },
  ]);
  // From here on the chat's own entries say it.
  expect(await before([note, map, hello])).toBeUndefined();
  expect(await before([hello])).toBeUndefined();
});

it("puts an overview that comes too late at the chat's next boundary, without asking the chat to be idle", async () => {
  const { did, run, before } = await chat({
    notes: { messages: ["The notes."] },
    message: { messages: ["The map."] },
  });
  const hello = { role: "user", content: "Hello" };
  const sent = before([hello]);
  const second = (await run("notes", {})).checkpoint;
  // Two seconds without an overview.
  expect((await sent).messages.length).toBe(2);
  const third = (await run("message", second)).checkpoint;
  expect(third.expected).toBe(1);
  expect(did.slice(1)).toEqual([
    {
      kind: "pc.napkin:overview",
      data: { op: "message" },
      model: [{ role: "user", content: "The map.", timestamp: 1 }],
    },
  ]);
});

it("reads from the entries what a chat began with, when the app was started again or a copy holds them", async () => {
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const answer = { role: "assistant", content: [] };
  const carrying = {
    id: 3,
    conversationId: 6,
    kind: "pc.napkin:overview",
    data: { op: "notes", first: true },
    model: [note],
  };
  const moved = { id: 4, conversationId: 6, kind: "pc.napkin:order" };
  const messages = [hello, answer, note];
  const { before } = await chat({}, [carrying]);
  expect(await before(messages)).toEqual({ messages: [note, hello, answer] });
  const folded = await chat({}, [carrying, moved]);
  expect(await folded.before(messages)).toBeUndefined();
  // Cut by a compaction: they don't come back.
  expect(await before([hello, answer])).toBeUndefined();
});

it("moves them for good only when the edit is in the chat, not when it is on its way", async () => {
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const answer = { role: "assistant", content: [] };
  const items: any[] = [
    { id: 1, conversationId: 7, kind: "pi.user", model: [hello] },
    {
      id: 2,
      conversationId: 7,
      kind: "pc.napkin:overview",
      data: { op: "notes", first: true },
      model: [note],
    },
  ];
  const { napkin, tx, did, run, before } = await chat({}, items);
  // The fold wrote its edit into a chat that is at work again, and then the app was started again.
  expect((await run("fold", { expected: 1 })).status).toBe("terminal");
  expect(did.at(-1).kind).toBe("pc.napkin:order");
  await napkin.start(tx, 7);
  expect(await before([hello, note, answer])).toEqual({
    messages: [note, hello, answer],
  });
  items.push({ id: 3, conversationId: 7, ...did.at(-1) });
  expect(await before([note, hello, answer])).toBeUndefined();
});

it("leaves the chat's words alone in a copy that holds its chat's notes", async () => {
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const answer = { role: "assistant", content: [] };
  const more = { role: "user", content: "More" };
  const items: any[] = [
    { id: 1, conversationId: 6, kind: "pi.user", model: [hello] },
    { id: 2, conversationId: 6, kind: "pi.assistant", model: [answer] },
    {
      id: 3,
      conversationId: 6,
      kind: "pc.napkin:overview",
      data: { op: "notes", first: true },
      model: [note],
    },
    { id: 4, conversationId: 7, kind: "pi.user", model: [more] },
  ];
  const { did, run, before } = await chat({ message: { messages: [] } }, items);
  const second = (await run("notes", {})).checkpoint;
  const third = (await run("message", second)).checkpoint;
  expect((await run("fold", third)).status).toBe("terminal");
  expect(did).toEqual([]);
  expect(await before([hello, answer, note, more])).toEqual({
    messages: [note, hello, answer, more],
  });
});

it("puts notes in front that were still on their way when the app was started again", async () => {
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const answer = { role: "assistant", content: [] };
  const items: any[] = [];
  const { napkin, tx, before } = await chat({}, items);
  // Found as begun: no text comes in this process. The first request is sent again, and the entry isn't placed yet.
  await napkin.start(tx, 7);
  expect(await before([hello])).toBeUndefined();
  items.push({
    id: 3,
    conversationId: 7,
    kind: "pc.napkin:overview",
    data: { op: "notes", first: true },
    model: [note],
  });
  expect(await before([hello, answer, note])).toEqual({
    messages: [note, hello, answer],
  });
});

it("gives a copy the texts its chat took along, also before the chat's entries hold them", async () => {
  const hello = { role: "user", content: "Hello" };
  const answer = { role: "assistant", content: [] };
  const more = { role: "user", content: "More" };
  const items: any[] = [];
  const { napkin, tx, did, run, before } = await chat(
    { notes: { messages: ["The notes."] }, message: { messages: [] } },
    items,
  );
  await run("notes", {});
  await before([hello]);
  // The copy's document is its chat's, as pi-durable copies it.
  await napkin.start(tx, 8);
  const note = { role: "user", content: "The notes.", timestamp: 1 };
  expect(await before([hello, answer, more], 8)).toEqual({
    messages: [note, hello, answer, more],
  });
  items.push(
    { id: 1, conversationId: 7, kind: "pi.user", model: [hello] },
    { id: 2, conversationId: 7, kind: "pi.assistant", model: [answer] },
    { id: 4, conversationId: 8, kind: "pi.user", model: [more] },
  );
  // Its own task writes the same words, and its fold leaves them: its first words are the chat's, not its to edit.
  did.length = 0;
  const second = (await run("notes", {}, 8)).checkpoint;
  expect(second.expected).toBe(1);
  expect(did).toEqual([
    {
      kind: "pc.napkin:overview",
      data: { op: "notes", first: true },
      model: [note],
    },
  ]);
  const third = (await run("message", second, 8)).checkpoint;
  // Still on its way: the copy's requests go on putting them in front.
  expect((await run("fold", third, 8)).checkpoint.fold).toBe(1);
  expect(await before([hello, answer, more], 8)).toEqual({
    messages: [note, hello, answer, more],
  });
  items.push({ id: 5, conversationId: 8, ...did[0] });
  expect((await run("fold", third, 8)).status).toBe("terminal");
  expect(did.filter((one) => one !== "idle").length).toBe(1);
  expect(await before([hello, answer, more, note], 8)).toEqual({
    messages: [note, hello, answer, more],
  });
});

it("lets a task of an older version end as it began: its notes are moved, a new overview waits", async () => {
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const items: any[] = [
    { id: 1, conversationId: 7, kind: "pi.user", model: [hello] },
    {
      id: 2,
      conversationId: 7,
      kind: "pc.napkin:overview",
      data: { op: "notes" },
      model: [note],
    },
  ];
  const { did, run } = await chat(
    { message: { messages: ["The map."] } },
    items,
  );
  const next = (await run("message", {})).checkpoint;
  expect(next).toEqual({ phase: "fold", failed: 0, fold: 0 });
  expect(did[0].data).toEqual({ op: "message" });
  expect((await run("fold", next)).status).toBe("terminal");
  expect(did.at(-1).edits).toEqual([
    { target: 2, action: "omit" },
    { target: 1, action: "replace", messages: [note, hello] },
  ]);
});

it("still helps a chat when many others began after it", async () => {
  const docs = new Map<string, object>();
  const tx = {
    doc: async (_token: unknown, id: unknown) => {
      const key = String(id);
      if (!docs.has(key)) docs.set(key, {});
      return docs.get(key);
    },
    createTask: async () => {},
  };
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: (change) => change(tx),
    log: () => {},
  });
  for (let id = 1; id <= 502; id++) await napkin.bring(id, {});
  await napkin.bring(1, {});
  const hello = { role: "user", content: "Hello" };
  const note = { role: "user", content: "The notes." };
  const answer = { role: "assistant", content: [] };
  const carrying = {
    id: 3,
    conversationId: 1,
    kind: "pc.napkin:overview",
    data: { op: "notes", first: true },
    model: [note],
  };
  expect(
    await (napkin.hooks[0] as any).handlers.beforeRequest(
      { messages: [hello, answer, note] },
      { conversationId: 1, entries: async () => ({ items: [carrying] }) },
      {},
    ),
  ).toEqual({ messages: [note, hello, answer] });
});

it("tells a person once that the notes folder is gone, and the model nothing", async () => {
  const { did, told, run } = await chat({
    message: { messages: [], person: "It is gone." },
  });
  await run("message", {});
  await run("message", {});
  expect(told).toEqual(["It is gone."]);
  expect(did).toEqual([
    { kind: "pc.napkin:failed", data: { line: "It is gone." } },
  ]);
});

it("tries a failed overview again, and gives up after four times", async () => {
  const { tx, doc } = store();
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  await napkin.start(tx, 7);
  const run = async (failed: number) => {
    let state: any;
    await (napkin.tasks[0] as any).definition.phases.message(
      { state: { checkpoint: { phase: "message", failed } } },
      {
        conversationId: 7,
        entries: async () => ({ items: [] }),
        env: async () => machine({ message: { error: "timed out" } }, []),
        conversation: async () => undefined,
        commit: async (change: (tx: unknown) => unknown) => {
          state = await change(tx);
        },
        now: () => 0,
      },
      {},
    );
    return state;
  };
  expect(await run(0)).toEqual({
    status: "sleeping",
    until: 60_000,
    checkpoint: { phase: "message", failed: 1 },
  });
  expect(doc.by).toBe("7");
  expect((await run(4)).status).toBe("terminal");
  expect(doc).toEqual({});
});

it("tries a chat without a machine once more, and again when it is next used", async () => {
  const { tx, doc } = store();
  let commits = 0;
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: async (change: (tx: any) => unknown) => {
      commits++;
      return change(tx);
    },
    log: () => {},
  });
  const run = async (failed: number) => {
    let state: any;
    await (napkin.tasks[0] as any).definition.phases.notes(
      { state: { checkpoint: { phase: "notes", failed } } },
      {
        conversationId: 7,
        entries: async () => ({ items: [] }),
        env: async () => undefined,
        conversation: async () => undefined,
        commit: async (change: (tx: unknown) => unknown) => {
          state = await change(tx);
        },
        now: () => 0,
      },
      {},
    );
    return state;
  };
  await napkin.bring(7, {});
  expect(await run(0)).toMatchObject({ status: "sleeping", until: 60_000 });
  await napkin.bring(7, {});
  expect(commits).toBe(1);
  expect((await run(1)).status).toBe("terminal");
  expect(doc).toEqual({});
  await napkin.bring(7, {});
  expect(commits).toBe(2);
  expect(doc.by).toBe("7");
});

it("names a crash by its error, not by node's last line", () => {
  expect(
    errorLine(
      "node:internal/modules/cjs/loader:1607\n  throw err;\n\nError: Cannot find module '/x/context-tool.mjs'\n    at Module._load (node:internal)\n  code: 'MODULE_NOT_FOUND',\n}\n\nNode.js v22.23.3\n",
    ),
  ).toBe("Error: Cannot find module '/x/context-tool.mjs'");
  expect(errorLine("no vault here\n")).toBe("no vault here");
  expect(errorLine("")).toBeUndefined();
});

it("says once in the chat that its notes didn't come", async () => {
  const { tx } = store();
  const told: string[] = [];
  const written: any[] = [];
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
    told: (_id, line) => told.push(line),
  });
  for (const failed of [0, 1, 2, 3, 4])
    await (napkin.tasks[0] as any).definition.phases.notes(
      { state: { checkpoint: { phase: "notes", failed } } },
      {
        conversationId: 7,
        taskId: 3,
        entries: async () => ({ items: [] }),
        env: async () => machine({ notes: { error: "gone" } }, []),
        conversation: async () => ({
          admit: async (_tx: unknown, one: unknown) => written.push(one),
        }),
        commit: (change: (tx: unknown) => unknown) => change(tx),
        now: () => 0,
      },
      {},
    );
  expect(told).toEqual([FAILED_LINE]);
  expect(written.length).toBe(1);
  expect(written[0].entry.data.reason).toBe("gone");
  expect(written[0].entry.model).toBeUndefined();
});

it("promises no later try to a chat that can't have its notes", async () => {
  const { tx } = store();
  const say = async (env: unknown, broken?: Error) => {
    const told: string[] = [];
    const napkin = contextExtension({
      name: "pc.napkin",
      command: () => ["tool"],
      tools: declared,
      commit: () => undefined,
      log: () => {},
      told: (_id, line) => told.push(line),
    });
    await (napkin.tasks[0] as any).definition.phases.notes(
      { state: { checkpoint: { phase: "notes", failed: 1 } } },
      {
        conversationId: 7,
        taskId: 3,
        entries: async () => ({ items: [] }),
        env: async () => {
          if (broken !== undefined) throw broken;
          return env;
        },
        conversation: async () => ({ admit: async () => {} }),
        commit: (change: (tx: unknown) => unknown) => change(tx),
        now: () => 0,
      },
      {},
    );
    return told;
  };
  // Another machine, over ssh: the shell there doesn't know the command.
  expect(
    await say({ exec: async () => ({ value: { exitCode: 127 } }) }),
  ).toEqual([ELSEWHERE_LINE]);
  expect(await say(undefined)).toEqual([]);
  // A machine that can't be reached is a failure like any other.
  expect(await say(undefined, new Error("zone down"))).toEqual([FAILED_LINE]);
});

it("leaves the sentence as the chat has it while there is no answer", async () => {
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  // pi-durable keeps the shown text, tag included, of a section that throws.
  const render = (env: unknown, shown: object = {}) =>
    napkin.sections[0]?.render({ conversationId: 7, env, shown }, {});
  const shown = { napkin: "<napkin>\nAs it was.\n</napkin>" };
  await expect(render(undefined, shown)).rejects.toThrow("no machine");
  await expect(
    render(machine({ prompt: { error: "timeout:10" } }, []), shown),
  ).rejects.toThrow("timeout:10");
  await expect(render(machine({ prompt: {} }, []), shown)).rejects.toThrow(
    "no vault now",
  );
  // Without a vault there is no sentence, and the next request asks again.
  expect(await render(machine({ prompt: {} }, []))).toBeUndefined();
  expect(
    await render(machine({ prompt: { section: "A vault." } }, []), shown),
  ).toBe("A vault.");
});

it("tells a rewound chat what has changed in the vault since what it still shows", async () => {
  const note = (text: string) => ({ path: "NAPKIN.md", text });
  const map = (row: string) =>
    `<napkin-overview>\nred/\n  keywords: ${row}\n</napkin-overview>`;
  const answers: Record<string, object> = {
    notes: { messages: [], notes: [note("one")] },
    message: { messages: [map("apple")] },
  };
  const wrote: any[] = [];
  let slow: Promise<unknown> | undefined;
  const { exec } = machine(answers, []);
  const env = {
    exec: async (command: string[], options: any) => {
      if (command.at(-1)?.includes("message")) await slow;
      return exec(command, options);
    },
  };
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    chat: async () => ({
      env,
      conversation: {
        waitForIdle: async () => {},
        submit: async (intent: unknown) => wrote.push(intent),
      },
    }),
    log: () => {},
  });
  const shown = [
    "hello",
    '<napkin-note path="NAPKIN.md">\none\n</napkin-note>',
    map("apple"),
  ];
  expect(await napkin.rewound(7, shown, {})).toBeUndefined();
  answers.notes = { messages: [], notes: [note("two")] };
  const said = await napkin.rewound(7, shown, {});
  expect(said).toContain("\ntwo\n");
  expect(said).not.toContain("apple");
  // Told already: nothing more. The overview comes after the rewind, at the chat's next boundary (or the end of the run
  // that is going), and starts no run of its own.
  let built = () => {};
  slow = new Promise<void>((resolve) => {
    built = resolve;
  });
  answers.message = { messages: [map("pear")] };
  const all = [...shown, said ?? ""];
  expect(await napkin.rewound(7, all, {})).toBeUndefined();
  expect(wrote).toEqual([]);
  // A note that changes until then is told as it is by then.
  answers.notes = { messages: [], notes: [note("three")] };
  built();
  await expect.poll(() => wrote.length).toBe(1);
  expect(wrote[0].entry.data).toEqual({ op: "changes" });
  expect(wrote[0].entry.model[0].content).toContain("pear");
  expect(wrote[0].entry.model[0].content).toContain("\nthree\n");
  expect(wrote[0].entry.model[0].content).not.toContain("two");
});

it("gives the time limits in seconds, as env.exec takes them", async () => {
  const limits: number[] = [];
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  const env = {
    exec: async (_command: unknown, { timeout }: { timeout: number }) => {
      limits.push(timeout);
      return { error: new Error("timeout") };
    },
  };
  await napkin.sections[0]
    ?.render({ conversationId: 7, env }, {})
    .catch(() => {});
  await napkin.tools[0]?.execute({}, { env }, {});
  expect(limits).toEqual([10, 180]);
});

it("answers a tool with the CLI's content, and an error as one", async () => {
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  const content = [{ type: "text", text: "the note" }];
  const call = (answer: object) =>
    napkin.tools[0]?.execute(
      { file: "a" },
      { env: machine({ call: answer }, []) },
      {},
    );
  expect(await call({ content })).toEqual({ output: content });
  expect(await call({ error: "no such file" })).toEqual({
    output: [{ type: "text", text: "no such file" }],
    isError: true,
  });
});
