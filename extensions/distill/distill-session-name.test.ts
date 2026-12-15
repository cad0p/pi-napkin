/**
 * The distill child's own session name (issue #223).
 *
 * The fork pi spawns for a distill is a copy of the parent's session prefix,
 * `session_info` entry included, so without an explicit name the child is
 * listed under the PARENT's name — in `ListAgents` and the session list the
 * background run looks like a second copy of the interactive session. These
 * tests pin the suffix and the "leave it alone" cases; the end-to-end proof
 * that the name reaches the child's argv lives in `ops-pipeline.test.ts`
 * (mode B, through the real helper and wrapper) and `wrapper-validation.test.ts`
 * (mode A positional).
 */

import { describe, expect, test } from "vitest";
import {
  DISTILL_SESSION_NAME_SUFFIX,
  distillSessionName,
} from "./distill-session-name";

describe("distillSessionName (#223)", () => {
  test("a named parent's child is '<name>-distill'", () => {
    expect(distillSessionName("tenant-day-mode")).toBe(
      "tenant-day-mode-distill",
    );
  });

  test("the suffix is exactly '-distill'", () => {
    expect(DISTILL_SESSION_NAME_SUFFIX).toBe("-distill");
    expect(distillSessionName("x")).toBe("x-distill");
  });

  test("surrounding whitespace is trimmed, as pi's --name does", () => {
    expect(distillSessionName("  tenant-day-mode\t")).toBe(
      "tenant-day-mode-distill",
    );
  });

  test("an unnamed parent stays unnamed: the child inherits the fork as before", () => {
    expect(distillSessionName(undefined)).toBeUndefined();
    expect(distillSessionName(null)).toBeUndefined();
    expect(distillSessionName("")).toBeUndefined();
    expect(distillSessionName("   ")).toBeUndefined();
    expect(distillSessionName("\t\n")).toBeUndefined();
  });

  test("a name that cannot ride argv stays unnamed instead of being mangled", () => {
    // A NUL makes node's spawn throw outright; the other C0/C1 characters
    // are a display defect the parent's own name already carries. Neither
    // invents a sanitized variant: the child just keeps the pre-#223 shape.
    expect(distillSessionName("a\u0000b")).toBeUndefined();
    expect(distillSessionName("a\nb")).toBeUndefined();
    expect(distillSessionName("a\u007fb")).toBeUndefined();
    expect(distillSessionName("a\u0085b")).toBeUndefined();
  });

  test("a user-chosen name already ending in -distill gets the suffix like any other", () => {
    // Deliberately literal: nested distills are inhibited
    // (NAPKIN_DISTILL_NO_RECURSE=1), so there is no chain to guard against,
    // and the rule stays "the child is the parent's name plus -distill".
    expect(distillSessionName("my-distill")).toBe("my-distill-distill");
  });

  test("non-string inputs are not coerced into a name", () => {
    expect(distillSessionName(undefined)).toBeUndefined();
    expect(distillSessionName(123 as unknown as string)).toBeUndefined();
  });
});
