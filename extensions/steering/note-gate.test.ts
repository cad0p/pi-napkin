import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PredicateContext } from "@cad0p/pi-steering";
import { afterEach, beforeEach, expect, test } from "vitest";
import { addsSecret, opsRefused, opsRefusedReason } from "./note-gate.ts";

// Every value here is made up.
const KEY = "ghp_" + "a1B2".repeat(6);
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-napkin-note-gate-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const ctx = (tool: string, input: object): PredicateContext =>
  ({ cwd: dir, tool, input }) as unknown as PredicateContext;

test("addsSecret: a new one is refused, one that was there is not", () => {
  const write = (content: string) =>
    addsSecret(true, ctx("write", { path: "a.md", content }));
  const edit = (newText: string) =>
    addsSecret(
      true,
      ctx("edit", { path: "a.md", edits: [{ oldText: "x", newText }] }),
    );
  expect(write("key " + KEY)).toBe(true);
  expect(edit("key " + KEY)).toBe(true);
  expect(edit("nothing to hide")).toBe(false);
  fs.writeFileSync(path.join(dir, "a.md"), "key " + KEY + " x");
  expect(write("more, key " + KEY)).toBe(false);
  expect(write("password: hunter22x, key " + KEY)).toBe(true);
});

test("opsRefused: a distill's ops file with a secret or an agent file", () => {
  const ops = (...all: object[]) =>
    ctx("write", {
      path: "ops.json",
      content: JSON.stringify({ version: 1, ops: all }),
    });
  const fine = { op: "append", path: "home/a.md", text: "The cat is Miso." };
  expect(opsRefused(true, ops(fine))).toBe(false);
  const secret = ops(fine, { ...fine, text: "password: hunter22x" });
  expect(opsRefused(true, secret)).toBe(true);
  expect(opsRefusedReason(secret)).toMatch(/ops\[1\]/);
  expect(opsRefusedReason(secret)).not.toMatch(/hunter/);
  expect(opsRefused(true, ops({ ...fine, path: "AGENTS.md" }))).toBe(true);
  expect(
    opsRefused(true, ctx("write", { path: "ops.json", content: "{" })),
  ).toBe(false);
});
