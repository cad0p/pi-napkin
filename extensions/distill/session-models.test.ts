import { describe, expect, test } from "vitest";
import { sessionModels } from "./session-models";

type Listed = NonNullable<Parameters<typeof sessionModels>[0]["scopedModels"]>;

const listed = (...names: string[]) =>
  names.map((name) => {
    const [provider, id, thinkingLevel] = name.split(/[/:]/);
    return { model: { provider, id }, thinkingLevel };
  }) as unknown as Listed;

describe("the chat's own model list, for the distill child", () => {
  test("is written as pi --models takes it, thinking level included", () => {
    expect(sessionModels({ scopedModels: listed("one/m", "two/m:high") })).toBe(
      "one/m,two/m:high",
    );
  });

  test("is absent when the chat has none, or pi doesn't tell", () => {
    expect(sessionModels({ scopedModels: listed() })).toBeUndefined();
    expect(sessionModels({})).toBeUndefined();
  });

  test("is absent when the session is already gone and pi's getter throws", () => {
    const gone = {
      get scopedModels(): Listed {
        throw new Error("stale ctx");
      },
    };
    expect(sessionModels(gone)).toBeUndefined();
  });
});
