/**
 * The previous boundary as the child can see it (issue #195).
 *
 * The trial runs grepped the session file for the entry id the ops prompt
 * named, because pi renders entry ids nowhere in the model's context. These
 * tests pin the replacement: the entry's timestamp and the user message the
 * boundary follows, read from the session prefix along the entry's own
 * parent chain.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { BOUNDARY_ANCHOR_MAX_CHARS } from "./distill-prompt";
import { readBoundaryAnchor } from "./ops-run";

/** One line of a session file as pi writes it. */
interface FixtureEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  message?: { role: string; content: unknown };
}

const HEADER = {
  type: "session",
  version: 3,
  id: "01900000-0000-7000-8000-000000000000",
  timestamp: "2026-12-08T02:00:00.000Z",
  cwd: "/data/fixture",
};

function message(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  content: unknown,
  timestamp: string,
): FixtureEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role, content },
  };
}

function ts(minute: number): string {
  return `2026-12-08T02:${String(minute).padStart(2, "0")}:00.000Z`;
}

describe("readBoundaryAnchor (#195)", () => {
  let dir: string;
  let sessionFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "boundary-anchor-"));
    sessionFile = path.join(dir, "session.jsonl");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(entries: readonly (FixtureEntry | object)[]): void {
    fs.writeFileSync(
      sessionFile,
      [HEADER, ...entries].map((entry) => JSON.stringify(entry)).join("\n") +
        "\n",
    );
  }

  test("names the boundary by its timestamp and the user message it follows", () => {
    write([
      message("u1", null, "user", "first request", ts(1)),
      message("a1", "u1", "assistant", "ok", ts(2)),
      message(
        "u2",
        "a1",
        "user",
        "second request: capture the boundary",
        ts(3),
      ),
      message("a2", "u2", "assistant", "done", ts(4)),
    ]);
    expect(readBoundaryAnchor(sessionFile, "a2")).toEqual({
      at: ts(4),
      userMessage: "second request: capture the boundary",
    });
  });

  test("a rewound branch's newer user message never names the boundary", () => {
    // The session rewound to a1 and appended a whole branch after a2, so
    // the nearest user message by LINE is "rewound away request". Only the
    // parent chain from a2 is the conversation the child sees.
    write([
      message("u1", null, "user", "first request", ts(1)),
      message("a1", "u1", "assistant", "ok", ts(2)),
      message("u2", "a1", "user", "second request", ts(3)),
      message("a2", "u2", "assistant", "done", ts(4)),
      message("u3", "a1", "user", "rewound away request", ts(5)),
      message("a3", "u3", "assistant", "rewound away answer", ts(6)),
    ]);
    expect(readBoundaryAnchor(sessionFile, "a2")).toEqual({
      at: ts(4),
      userMessage: "second request",
    });
    // From the abandoned branch's own entry the anchor is its own message:
    // the walk reads the chain that entry is on.
    expect(readBoundaryAnchor(sessionFile, "a3")).toEqual({
      at: ts(6),
      userMessage: "rewound away request",
    });
  });

  test("a boundary entry that is itself a user message quotes itself", () => {
    write([
      message("u1", null, "user", "first request", ts(1)),
      message("a1", "u1", "assistant", "ok", ts(2)),
      message("u2", "a1", "user", "third request", ts(3)),
    ]);
    expect(readBoundaryAnchor(sessionFile, "u2")).toEqual({
      at: ts(3),
      userMessage: "third request",
    });
  });

  test("takes the first line and truncates it", () => {
    const long = `line one ${"x".repeat(400)}\nline two`;
    write([
      message("u1", null, "user", long, ts(1)),
      message("a1", "u1", "assistant", "ok", ts(2)),
    ]);
    const anchor = readBoundaryAnchor(sessionFile, "a1");
    expect(anchor?.userMessage).toHaveLength(BOUNDARY_ANCHOR_MAX_CHARS);
    expect(anchor?.userMessage?.startsWith("line one xxx")).toBe(true);
    expect(anchor?.userMessage).not.toContain("line two");
  });

  test("reads the text blocks of a multi-part user message", () => {
    write([
      message(
        "u1",
        null,
        "user",
        [
          { type: "text", text: "first block" },
          { type: "image", source: {} },
          { type: "text", text: "second block" },
        ],
        ts(1),
      ),
      message("a1", "u1", "assistant", [{ type: "text", text: "ok" }], ts(2)),
    ]);
    expect(readBoundaryAnchor(sessionFile, "a1")).toEqual({
      at: ts(2),
      userMessage: "first block second block",
    });
  });

  test("an entry the prefix does not hold has no anchor", () => {
    write([message("u1", null, "user", "first request", ts(1))]);
    expect(readBoundaryAnchor(sessionFile, "gone")).toBeUndefined();
  });

  test("a session with no user message still dates the boundary", () => {
    write([message("a1", null, "assistant", "no user turn", ts(1))]);
    expect(readBoundaryAnchor(sessionFile, "a1")).toEqual({ at: ts(1) });
  });

  test("malformed lines and a parent cycle cannot hang the walk", () => {
    write([
      message("u1", null, "user", "first request", ts(1)),
      // A crafted cycle: the walk must terminate on the seen-set.
      { type: "message", id: "loop", parentId: "loop", timestamp: ts(2) },
    ]);
    fs.appendFileSync(sessionFile, "not json\n");
    expect(readBoundaryAnchor(sessionFile, "loop")).toEqual({ at: ts(2) });
  });
});
