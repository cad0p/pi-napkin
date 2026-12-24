import { expect, it } from "vitest";
import { contextExtension } from "./context";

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
  const doc = { given: false };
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
  expect(doc.given).toBe(true);

  const wrote: any[] = [];
  const run = (napkin.tasks[0] as any).definition.phases.bring;
  await run(
    {},
    {
      conversationId: 7,
      env: async () => machine({ message: { messages: ["The map."] } }, asked),
      conversation: async () => ({
        admit: async (_tx: unknown, intent: unknown) => wrote.push(intent),
      }),
      commit: (change: (tx: unknown) => unknown) => change(tx),
      now: () => 1,
    },
    {},
  );
  expect(wrote).toEqual([
    {
      type: "write",
      entry: {
        kind: "pc.napkin:overview",
        data: {},
        model: [{ role: "user", content: "The map.", timestamp: 1 }],
      },
    },
  ]);
});

it("shows the section as it was while the machine can't be asked", async () => {
  const napkin = contextExtension({
    name: "pc.napkin",
    command: () => ["tool"],
    tools: declared,
    commit: () => undefined,
    log: () => {},
  });
  expect(
    await napkin.sections[0]?.render(
      { conversationId: 7, shown: { napkin: "As it was." } },
      {},
    ),
  ).toBe("As it was.");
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
