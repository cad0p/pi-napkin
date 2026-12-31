import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAnswer, parseResolved } from "./ops";
import {
  describeKeptNotes,
  describePreviousBoundary,
  fill,
  paragraph,
  promptFor,
} from "./prompt";

const template = readFileSync(
  new URL("../../extensions/distill/distill-prompt-ops.md", import.meta.url),
  "utf8",
);

describe("one distill prompt for every host", () => {
  it("gives the pi CLI exactly the text agreed for it", () => {
    const text = promptFor(template, "cli");
    // Change this on purpose only: it is what the CLI's distill is told.
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "5d43470bc50a29a145d1a4c1292b408dd5e24f300f9a87b4cd54ef51bd23fdd2",
    );
  });

  it("gives a chat's copy no command it cannot run and no host tag", () => {
    const text = promptFor(template, "chat");
    expect(text).not.toMatch(/\{\{[#/]/);
    expect(text).not.toMatch(
      /--ops|--continue|ops\.json|napkin overview|\{\{(?:scratchPath|runId|runLabel|throughEntryId)\}\}/,
    );
    for (const slot of [
      "{{vaultPath}}",
      "{{previousBoundary}}",
      "{{tools}}",
      "{{keptNotes}}",
    ])
      expect(text).toContain(slot);
  });

  it("shares the rules word for word", () => {
    const cli = promptFor(template, "cli").split("\n");
    const chat = new Set(promptFor(template, "chat").split("\n"));
    const shared = cli.filter((line) => line !== "" && chat.has(line));
    for (const start of [
      "The conversation above",
      "3. Identify",
      "   a. if a note",
      "5. Add a brief",
      "6. Frontmatter",
      "Be selective.",
    ])
      expect(shared.some((line) => line.startsWith(start))).toBe(true);
  });
});

it("names the notes chats start with, and leaves no gap without them", () => {
  const told = (kept?: Parameters<typeof describeKeptNotes>[0]) =>
    fill(template, [paragraph("{{keptNotes}}", describeKeptNotes(kept))]);
  const main = { path: "NAPKIN.md", exists: true };
  const shop = { path: "work/shop.md", exists: false };
  const both = told({ notes: [main, shop], long: [] });
  expect(both).toContain("Every new chat of this person starts with");
  expect(both).toContain("Otherwise make none.");
  const long = told({ notes: [main, shop], long: ["NAPKIN.md"] });
  expect(long).toContain("so leave it as it is: no op on it.");
  expect(long).toContain("1,200 characters");
  const only = told({ notes: [main], long: ["NAPKIN.md"] });
  expect(only).not.toContain("1,200 characters");
  for (const text of [both, long, only, told()])
    expect(text).not.toMatch(/keptNotes|\n\n\n/);
});

it("puts a value in as it is, also one that holds replaceAll's own signs", () => {
  const boundary = describePreviousBoundary({
    commit: "abc",
    through: "e1",
    anchor: { userMessage: "sed 's/$&/$$/' costs $' and $`" },
  });
  expect(fill("a {{x}} b {{x}}", [["{{x}}", boundary]])).toBe(
    `a ${boundary} b ${boundary}`,
  );
});

describe("the ops in an answer", () => {
  const fence = "```";
  it("reads them bare, fenced and after a sentence", () => {
    for (const text of [
      '{"version":1,"ops":[]}',
      `Here:\n${fence}json\n{"version":1,"ops":[]}\n${fence}`,
      'Done. {"version":1,"ops":[]}',
    ])
      expect(parseAnswer(text)?.ops).toEqual([]);
    expect(parseAnswer("nothing")).toBeUndefined();
  });

  it("reads settled notes, and none from anything else", () => {
    expect(
      parseResolved('{"resolved":[{"path":"a.md","text":"x"},{"path":1}]}'),
    ).toEqual([{ path: "a.md", text: "x" }]);
    expect(parseResolved("I cannot")).toEqual([]);
  });
});
