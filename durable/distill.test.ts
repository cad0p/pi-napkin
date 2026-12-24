import { describe, expect, it } from "vitest";
import {
  dueAt,
  labelOf,
  landed,
  lateMs,
  mayRun,
  modelOf,
  QUIET_MS,
  runName,
} from "./distill";

describe("when a chat is distilled", () => {
  const min = 60_000;
  it("waits until the chat was quiet for so long, and for the vault's own interval", () => {
    const quiet = 3 * min;
    expect(dueAt({ ranAt: 100 * min, doneAt: 0 }, 30 * min, quiet)).toBe(
      103 * min,
    );
    expect(dueAt({ ranAt: 100 * min, doneAt: 95 * min }, 30 * min, quiet)).toBe(
      125 * min,
    );
    expect(dueAt({ ranAt: 124 * min, doneAt: 95 * min }, 30 * min, quiet)).toBe(
      127 * min,
    );
  });

  it("starts while the prompt cache still holds the chat", () => {
    expect(QUIET_MS).toBeLessThan(5 * min);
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

it("names a run by its session too: two sessions count from 1 alike", () => {
  expect(runName("01a2-b", 1, 7)).toBe("chat-01a2b-1-7");
  expect(runName("01a2-c", 1, 7)).not.toBe(runName("01a2-b", 1, 7));
});

it("names the commit by the chat's name, in what napkin takes as a label", () => {
  expect(labelOf("a/b: `c`\n  d..e", "7")).toBe("a b: c d.e");
  expect(labelOf("--x", "7")).toBe("x");
  expect(labelOf("", "7")).toBe("chat 7");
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
