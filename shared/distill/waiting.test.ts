import { describe, expect, it } from "vitest";
import {
  afterOps,
  bothSides,
  declinedBy,
  hunksOf,
  landOps,
  mainOps,
  moved,
  proposed,
  tooLong,
  withHunks,
} from "./waiting";

const NOTE = "# Me\n\nI live in Rome.\n\n- tea\n- code\n";
const LISBON = NOTE.replace("Rome", "Lisbon");
const CHESS = NOTE.replace("- code", "- code\n- chess");

describe("the one waiting change", () => {
  const first = proposed(undefined, NOTE, LISBON);
  const both = proposed(first, NOTE, CHESS);

  it("takes a second change along", () => {
    expect(first).toEqual({ now: NOTE, text: LISBON });
    expect(both?.text).toBe(LISBON.replace("- code", "- code\n- chess"));
    expect(proposed(both, NOTE, CHESS)).toEqual(both);
  });

  it("follows the person's newest words", () => {
    expect(proposed(both, NOTE, NOTE.replace("Rome", "Porto"))?.text).toBe(
      CHESS.replace("Rome", "Porto"),
    );
  });

  it("keeps lines that two chats add in the same place, and changes side by side", () => {
    const two = NOTE.replace("- code", "- code\n- chess\n- maps");
    const one = NOTE.replace("- code", "- code\n- jazz");
    const waits = proposed(proposed(undefined, NOTE, one), NOTE, two);
    expect(waits?.text).toBe(
      NOTE.replace("- code", "- code\n- chess\n- maps\n- jazz"),
    );
    expect(proposed(waits, NOTE, one)?.text.match(/jazz/g)).toHaveLength(1);
    const beside = proposed(undefined, NOTE, NOTE.replace("- tea", "- milk"));
    expect(proposed(beside, NOTE, NOTE.replace("- code", "- maps"))?.text).toBe(
      NOTE.replace("- tea\n- code", "- milk\n- maps"),
    );
  });

  it("never writes over what they changed by hand meanwhile", () => {
    expect(moved(both, NOTE.replace("Rome", "Oslo"))?.text).toBe(
      CHESS.replace("Rome", "Oslo"),
    );
    expect(moved(first, NOTE.replace("Rome", "Oslo"))).toBeUndefined();
    expect(moved(first, LISBON)).toBeUndefined();
  });

  it("doesn't ask again for what they said no to, and still asks for the rest", () => {
    const no = first === undefined ? [] : declinedBy(first);
    expect(proposed(undefined, NOTE, LISBON, no)).toBeUndefined();
    expect(proposed(undefined, NOTE, both?.text ?? "", no)?.text).toBe(CHESS);
  });
});

describe("the ops of NAPKIN.md", () => {
  const ops = [
    { op: "replace", path: "./napkin.md" },
    { op: "append", path: "work/shop.md" },
    { op: "daily", namespace: "work" },
  ];
  it("are told from the others", () => {
    expect(mainOps(ops)).toEqual([[ops[0]], [ops[1], ops[2]]]);
  });

  it("put a text in as it is, dollar signs too", () => {
    const text = "$& $$ $1 $` $'";
    expect(afterOps(NOTE, [{ op: "replace", old: "Rome", new: text }])).toEqual(
      { text: NOTE.split("Rome").join(text) },
    );
  });

  it("say why one doesn't fit", () => {
    expect(afterOps("a a", [{ op: "replace", old: "a", new: "b" }])).toEqual({
      problem: expect.stringContaining("2 times"),
    });
    expect(
      afterOps(NOTE, [{ op: "append", heading: "You", text: "x" }]),
    ).toEqual({ problem: expect.stringContaining('"You"') });
  });

  it("add to the end or to a heading", () => {
    expect(afterOps("", [{ op: "create", body: "hi" }])).toEqual({
      text: "hi\n",
    });
    expect(
      afterOps("# A\nx\n\n# B\ny\n", [
        { op: "append", heading: "A", text: "z" },
      ]),
    ).toEqual({ text: "# A\nx\n\nz\n\n# B\ny\n" });
  });
});

it("lands exactly the approved text, on one place of the note", () => {
  const lines = ["a", "b", "", "- x"];
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const some = () =>
    Array.from({ length: 1 + next(7) }, () => lines[next(4)]).join("\n");
  for (let i = 0; i < 5000; i++) {
    const [now, text] = [some(), some()];
    expect(withHunks(now, hunksOf(now, text))).toBe(text);
    const [op] = landOps(now, text);
    if (op?.op !== "replace") continue;
    const old = String(op.old);
    expect(now.indexOf(old)).toBe(now.lastIndexOf(old));
    expect(now.split(old).join(String(op.new))).toBe(text);
  }
});

it("keeps both sides of a conflict and no mark", () => {
  const conflict =
    "=== NAPKIN.md\n# Me\n<<<<<<< ours\nPorto\n||||||| base\nRome\n=======\nOslo\n>>>>>>> theirs\n- tea\n\n=== a.md\nx\n";
  expect(bothSides(conflict)).toEqual([
    { path: "NAPKIN.md", text: "# Me\nPorto\nOslo\n- tea\n" },
    { path: "a.md", text: "x\n" },
  ]);
});

it("counts the length as napkin does", () => {
  const long = "x".repeat(1201);
  expect(tooLong("", long)).toBe(true);
  expect(tooLong(`${long}x`, long)).toBe(false);
  expect(tooLong("", `---\nmax_chars: 1300\n---\n${long}`)).toBe(false);
});
