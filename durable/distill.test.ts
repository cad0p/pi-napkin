import { describe, expect, it } from "vitest";
import { dueAt, landed, modelOf } from "./distill";

describe("when a chat is distilled", () => {
  const min = 60_000;
  it("waits for three quiet minutes, and for the vault's own interval", () => {
    expect(dueAt({ ranAt: 100 * min, doneAt: 0 }, 30 * min)).toBe(103 * min);
    expect(dueAt({ ranAt: 100 * min, doneAt: 95 * min }, 30 * min)).toBe(
      125 * min,
    );
    expect(dueAt({ ranAt: 124 * min, doneAt: 95 * min }, 30 * min)).toBe(
      127 * min,
    );
  });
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
  });
});
