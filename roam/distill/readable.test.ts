import { expect, it } from "vitest";
import { readable } from "./readable";

const answer = JSON.stringify({
  version: 1,
  summary: "A trip to Rome",
  ops: [
    {
      op: "create",
      path: "personal/trips/2026-12-26-rome.md",
      frontmatter: { tags: ["trip", "rome"], status: "planned" },
      body: '# Rome\n\nBy "train".',
    },
    { op: "append", path: "a_b.md", heading: "## Log", text: "- one" },
    { op: "replace", path: "c.md", old: "x", new: "y" },
    { op: "daily", namespace: "personal", text: "- planned Rome" },
  ],
});

it("shows the notes by name, with their text", () => {
  expect(readable(answer)).toBe(`A trip to Rome

---

New note **2026-12-26-rome** in personal/trips

tags: trip, rome  
status: planned

# Rome

By "train".

---

Added to **a\\_b**, under Log

- one

---

Changed in **c**

> x

is now

> y

---

Added to **today's note** in personal

- planned Rome`);
});

it("never shows the object while it is written, and only ever grows", () => {
  let last = "";
  for (let at = 1; at <= answer.length; at++) {
    const now = readable(answer.slice(0, at), true);
    expect(now, answer.slice(0, at)).toBeDefined();
    expect(now).not.toContain('"op');
    expect((now as string).length).toBeGreaterThanOrEqual(last.length - 2);
    last = now as string;
  }
});

it("leaves every other answer alone", () => {
  for (const other of ["", "Hello", '{"name": "x", "version": "1.0"}', "{"])
    expect(readable(other)).toBeUndefined();
  expect(readable('{"name": "x"', true)).toBeUndefined();
});

it("reads a fence, words before it, a merge answer and an empty one", () => {
  const fence = "\u0060".repeat(3);
  expect(readable('{"version": 1, "ops": []}')).toBe("Nothing new to save.");
  expect(
    readable("Fixed.\n" + fence + 'json\n{"version": 1, "ops": []}\n' + fence),
  ).toBe("Fixed.\n\nNothing new to save.");
  expect(readable('{"resolved": [{"path": "a/b.md", "text": "T"}]}')).toBe(
    "---\n\nTwo versions put together **b** in a\n\nT",
  );
});
