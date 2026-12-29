import { describe, expect, it } from "vitest";
import {
  dayNotes,
  firstRequestAt,
  labelOf,
  landed,
  lastRequestAt,
  lateMs,
  mayRun,
  modelOf,
  runName,
  vaultOf,
  wholeRounds,
  workingOn,
} from "./distill";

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
