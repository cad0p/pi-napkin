/**
 * Parity and correctness tests for the vendored session primitives
 * (extensions/distill/session-fork.ts).
 *
 * Why parity matters: the vendored fork replaced pi's
 * `SessionManager.forkFrom` because the detached build helper runs in a
 * plain node process where the pi-coding-agent peer is unresolvable in
 * production installs. The artefact it writes is opened by a real `pi`
 * child, so the header shape and the entry bytes are a contract, not an
 * implementation detail. The parity test below pins our output against
 * pi's own fork on the same source file: same header fields (modulo the
 * fresh id/timestamp), same parsed entries, same order.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  copySessionPrefixStreaming,
  forEachSessionLine,
  forkSessionPrefix,
  parseSessionEntries,
  uuidv7,
  VENDORED_SESSION_VERSION,
} from "./session-fork";

interface Line {
  type?: string;
  [key: string]: unknown;
}

function readLines(file: string): Line[] {
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Line);
}

describe("session-fork (vendored primitives, #173)", () => {
  let dir: string;
  let source: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-"));
    const sm = SessionManager.create(
      path.join(dir, "cwd"),
      path.join(dir, "cwd"),
    );
    sm.appendMessage({ role: "user", content: "hello" });
    sm.appendMessage({ role: "assistant", content: "hi there" });
    source = sm.getSessionFile() as string;
    if (!source) throw new Error("session manager produced no file");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("fork parity with pi's SessionManager.forkFrom", () => {
    const piFork = SessionManager.forkFrom(
      source,
      path.join(dir, "cwd"),
      path.join(dir, "pi-fork"),
    );
    const piFile = piFork.getSessionFile() as string;
    const mineFile = path.join(dir, "mine.jsonl");
    forkSessionPrefix({
      prefixFile: source,
      targetFile: mineFile,
      cwd: path.join(dir, "cwd"),
      parentSessionPath: source,
    });

    const piLines = readLines(piFile);
    const mineLines = readLines(mineFile);

    // Header: same type/version/cwd/parentSession; fresh id and timestamp.
    const ph = piLines[0];
    const mh = mineLines[0];
    expect(mh.type).toBe("session");
    expect(mh.version).toBe(ph.version);
    expect(mh.version).toBe(VENDORED_SESSION_VERSION);
    expect(mh.cwd).toBe(ph.cwd);
    expect(mh.parentSession).toBe(ph.parentSession);
    expect(typeof mh.id).toBe("string");
    expect(mh.id).not.toBe(ph.id);

    // Entries: identical sequence, identical content.
    expect(mineLines.slice(1)).toEqual(piLines.slice(1));
  });

  test("fork skips malformed lines and stray session headers, like pi", () => {
    fs.appendFileSync(source, "{not json\n");
    fs.appendFileSync(
      source,
      `${JSON.stringify({ type: "session", id: "other" })}\n`,
    );
    const mineFile = path.join(dir, "mine.jsonl");
    forkSessionPrefix({
      prefixFile: source,
      targetFile: mineFile,
      cwd: path.join(dir, "cwd"),
      parentSessionPath: source,
    });
    const lines = readLines(mineFile);
    const headers = lines.filter((l) => l.type === "session");
    expect(headers).toHaveLength(1);
    expect(lines[0].type).toBe("session");
    // Both real entries survive; the malformed line and the stray header do not.
    expect(lines.filter((l) => l.type === "message")).toHaveLength(2);
  });

  test("fork throws on an empty file and on a file with no header", () => {
    const empty = path.join(dir, "empty.jsonl");
    fs.writeFileSync(empty, "");
    expect(() =>
      forkSessionPrefix({
        prefixFile: empty,
        targetFile: path.join(dir, "out.jsonl"),
        cwd: dir,
        parentSessionPath: source,
      }),
    ).toThrow(/empty or invalid/);

    const headerless = path.join(dir, "headerless.jsonl");
    fs.writeFileSync(headerless, `${JSON.stringify({ type: "message" })}\n`);
    expect(() =>
      forkSessionPrefix({
        prefixFile: headerless,
        targetFile: path.join(dir, "out2.jsonl"),
        cwd: dir,
        parentSessionPath: source,
      }),
    ).toThrow(/no header/);
  });

  test("copySessionPrefixStreaming copies exactly the snapshot prefix, newline-trimmed", () => {
    const dest = path.join(dir, "prefix.jsonl");
    const size = fs.statSync(source).size;

    // Exactly the whole file.
    expect(copySessionPrefixStreaming(source, size, dest)).toBe(size);
    expect(fs.readFileSync(dest, "utf-8")).toBe(
      fs.readFileSync(source, "utf-8"),
    );

    // A snapshot in the middle of a line drops that partial line: the
    // entry was never complete when pi decided, so it must not ride the
    // distill (review round-1: a half-written entry would otherwise parse
    // as garbage or be silently truncated).
    const text = fs.readFileSync(source, "utf-8");
    const secondNl = text.indexOf("\n", text.indexOf("\n") + 1);
    const written = copySessionPrefixStreaming(source, secondNl + 3, dest);
    const copied = fs.readFileSync(dest, "utf-8");
    expect(written).toBe(copied.length);
    expect(copied.endsWith("\n")).toBe(true);
    expect(copied).toBe(text.slice(0, secondNl + 1));

    // A snapshot beyond EOF copies the file, never more.
    expect(copySessionPrefixStreaming(source, size + 4096, dest)).toBe(size);
  });

  test("copySessionPrefixStreaming refuses a negative snapshot", () => {
    expect(() =>
      copySessionPrefixStreaming(source, -1, path.join(dir, "neg.jsonl")),
    ).toThrow(/non-negative/);
  });

  test("forEachSessionLine survives a multi-byte character split across the chunk boundary", () => {
    // A line whose bytes straddle the 1 MiB read chunk: without a
    // streaming decoder the split sequence becomes U+FFFD and the entry
    // silently corrupts. Pad so the emoji lands on the boundary.
    const pad = "a".repeat(1024 * 1024 - 2);
    const file = path.join(dir, "wide.jsonl");
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session", id: "x" })}\n${pad}😀tail\n`,
    );
    const lines: string[] = [];
    forEachSessionLine(file, (l) => lines.push(l));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("😀");
    expect(lines[1].endsWith("tail")).toBe(true);
  });

  test("forEachSessionLine drops a trailing partial line", () => {
    const file = path.join(dir, "partial.jsonl");
    fs.writeFileSync(file, "one\ntwo\nthr");
    const lines: string[] = [];
    forEachSessionLine(file, (l) => lines.push(l));
    expect(lines).toEqual(["one", "two"]);
  });

  test("parseSessionEntries keeps pi's skip-malformed semantics", () => {
    const entries = parseSessionEntries(
      `${JSON.stringify({ type: "session" })}\n\n{bad\n${JSON.stringify({ type: "message" })}\npartial`,
    );
    expect(entries.map((e) => e.type)).toEqual(["session", "message"]);
  });

  test("uuidv7 is version 7, variant 8-b, and time-ordered", () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_001_000);
    expect(a).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(b > a).toBe(true);
  });
});
