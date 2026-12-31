import { expect, test, vi } from "vitest";
import { SUBAGENT_ROLE_CUSTOM_TYPE } from "./session-eligibility";
import { keepTyped, typedOf } from "./typed";

const input = (text: string, source = "interactive") => ({ text, source });
const FILE = '<file name="a.md">\nx\n</file>\n';

test("in the terminal it is the whole input, before a template is filled", () => {
  expect(typedOf(input("/note a b"), "tui", ["-c"])).toBe("/note a b");
});

test("of a message pi was started with it is the argument, without files and stdin", () => {
  const args = ["-p", "@a.md", "sum up", "up"];
  expect(typedOf(input(`${FILE}sum up`), "tui", args)).toBe("sum up");
  expect(typedOf(input("a mail\nsum up"), "print", args)).toBe("sum up");
  expect(typedOf(input(FILE), "tui", ["@a.md"])).toBeUndefined();
  expect(typedOf(input("a mail"), "print", ["-p"])).toBeUndefined();
});

test("nobody typed what an extension or an app sent", () => {
  for (const source of ["extension", "rpc"])
    expect(typedOf(input("x", source), "tui", [])).toBeUndefined();
});

test("a subagent's task and a distill's own prompt aren't kept", () => {
  const kept = (entries: object[] = []) => {
    const appendEntry = vi.fn();
    const on = vi.fn();
    keepTyped({ on, appendEntry } as never);
    on.mock.calls[0]?.[1](input("hello"), {
      mode: "tui",
      sessionManager: { getEntries: () => entries, getBranch: () => entries },
    });
    return appendEntry.mock.calls;
  };
  expect(kept()).toEqual([["napkin-typed", { text: "hello" }]]);
  expect(
    kept([{ type: "custom", customType: SUBAGENT_ROLE_CUSTOM_TYPE }]),
  ).toEqual([]);
  vi.stubEnv("NAPKIN_DISTILL_NO_RECURSE", "1");
  expect(kept()).toEqual([]);
  vi.unstubAllEnvs();
});
