/**
 * One call of this extension without a pi session (one-call.ts): what
 * Pi Roam and bb run. It must say what a pi session is told, word for word,
 * but for a chat without a vault, where only its tools say so.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER } from "@cad0p/napkin/vault";
import { afterAll, beforeAll, expect, test } from "vitest";
import { answer } from "./one-call";

let vault: string;
let bare: string;
const before = process.env.HOME;
const config = process.env.XDG_CONFIG_HOME;

beforeAll(() => {
  vault = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-context-tool-"));
  bare = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-context-none-"));
  // The machine's own napkin config may name a real vault; a chat outside of one must find none here.
  process.env.HOME = bare;
  process.env.XDG_CONFIG_HOME = path.join(bare, ".config");
  fs.mkdirSync(path.join(vault, NAPKIN_MARKER));
  fs.writeFileSync(
    path.join(vault, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  fs.writeFileSync(path.join(vault, "NAPKIN.md"), "# Vault\n\nfixture\n");
  fs.mkdirSync(path.join(vault, "notes"));
  fs.writeFileSync(
    path.join(vault, "notes", "alpha.md"),
    "# Alpha\n\nthe zebracorn lives here\n",
  );
});

afterAll(() => {
  process.env.HOME = before;
  if (config === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = config;
  for (const dir of [vault, bare])
    fs.rmSync(dir, { recursive: true, force: true });
});

test("declares the three tools with their parameters", async () => {
  const { tools } = (await answer({ op: "tools" }, bare)) as {
    tools: { name: string; parameters: { type: string } }[];
  };
  expect(tools.map((one) => one.name).sort()).toEqual([
    "kb_outline",
    "kb_read",
    "kb_search",
  ]);
  expect(tools.every((one) => one.parameters.type === "object")).toBe(true);
});

test("gives the system prompt's sentence, with the vault's folder", async () => {
  expect(await answer({ op: "prompt" }, vault)).toEqual({
    section: `A napkin obsidian vault with the user context is available at ${vault}. Before answering, you must consult it via kb_search.`,
  });
});

test("gives the notes a session starts with, and the overview by itself", async () => {
  expect(await answer({ op: "notes" }, vault)).toEqual({
    messages: [expect.stringContaining("fixture")],
    notes: [{ path: "NAPKIN.md", text: expect.stringContaining("fixture") }],
    // No folder's note at the vault's root, but a distill keeps NAPKIN.md.
    kept: {
      vault: fs.realpathSync(vault),
      notes: [{ path: "NAPKIN.md", exists: true }],
      long: [],
      texts: { "NAPKIN.md": "# Vault\n\nfixture\n" },
    },
  });
  expect(await answer({ op: "message" }, vault)).toEqual({
    messages: [expect.stringMatching(/^<napkin-overview>[\s\S]*notes\//)],
  });
  expect(await answer({ op: "notes" }, bare)).toEqual({ messages: [] });
});

test("says that an overview failed, which is not a vault without one", async () => {
  process.env.NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY = path.join(
    bare,
    "none.mjs",
  );
  try {
    expect(String((await answer({ op: "message" }, vault)).error)).toContain(
      "vault overview skipped",
    );
  } finally {
    delete process.env.NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY;
  }
});

test("an overview whose database failed is given, with the warning beside it", async () => {
  const entry = path.join(bare, "rebuilt.mjs");
  fs.writeFileSync(
    entry,
    'process.send({ overview: { overview: [{ path: "a", notes: 1 }], problem: { state: "rebuilt", reason: "why" } } });\n',
  );
  process.env.NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY = entry;
  try {
    expect(await answer({ op: "message" }, vault)).toEqual({
      messages: [expect.stringContaining("<napkin-overview>")],
      warnings: [expect.stringContaining("has been rebuilt (why)")],
    });
  } finally {
    delete process.env.NAPKIN_CONTEXT_OVERVIEW_WORKER_ENTRY;
  }
});

test("searches and reads", async () => {
  const found = await answer(
    { op: "call", tool: "kb_search", params: { query: "zebracorn" } },
    vault,
  );
  expect(JSON.stringify(found.content)).toContain("alpha");
  const read = await answer(
    { op: "call", tool: "kb_read", params: { file: "alpha" } },
    vault,
  );
  expect(JSON.stringify(read.content)).toContain("the zebracorn lives here");
});

test("without a vault gives the model nothing, but each tool says it; refuses an unknown call", async () => {
  expect((await answer({ op: "prompt" }, bare)).section).toBeUndefined();
  expect(await answer({ op: "message" }, bare)).toEqual({ messages: [] });
  for (const [tool, params] of [
    ["kb_search", { query: "x" }],
    ["kb_read", { file: "x" }],
    ["kb_outline", { file: "x" }],
  ] as const)
    expect(
      (await answer({ op: "call", tool, params }, bare)).error,
      tool,
    ).toMatch(/No napkin vault found[\s\S]*napkin init/);
  expect(await answer({ op: "call", tool: "bash" }, vault)).toEqual({
    error: "no such call",
  });
});

test("tells the person, not the model, of a notes folder that is set and gone", async () => {
  const file = path.join(bare, ".config", "napkin", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const gone = path.join(bare, "moved-away");
  fs.writeFileSync(file, JSON.stringify({ vault: gone }));
  try {
    const { messages, person } = await answer({ op: "message" }, bare);
    expect(messages).toEqual([]);
    expect(person).toContain(gone);
    expect(person).toContain(file);
  } finally {
    fs.rmSync(file);
  }
});

test("tells the person of a vault of an old napkin, and the tool says the repair", async () => {
  const old = fs.mkdtempSync(path.join(bare, "old-"));
  fs.mkdirSync(path.join(old, NAPKIN_MARKER));
  const { messages, person } = await answer({ op: "message" }, old);
  expect(messages).toEqual([]);
  expect(person).toContain("an old napkin");
  expect(
    (
      await answer(
        { op: "call", tool: "kb_search", params: { query: "x" } },
        old,
      )
    ).error,
  ).toContain("legacy embedded layout");
});
