import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PredicateContext } from "@cad0p/pi-steering";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  noteFrontmatterValid,
  reconstructEdit,
  refusalReason,
  resolveTargetPath,
  targetsVaultNote,
} from "./frontmatter.ts";

/**
 * The frontmatter write gate (issue #105). "A valid note" comes from
 * napkin's validator; these tests pin only the gate's own job - which
 * paths it reaches, how it reconstructs an edit, and what it says.
 */

let dir: string;
let vault: string;

const ctx = (
  over: Partial<PredicateContext> & { input?: Record<string, unknown> },
): PredicateContext =>
  ({
    cwd: dir,
    tool: "write",
    input: {},
    ...over,
  }) as unknown as PredicateContext;

const BAD_WRITE = [
  "---",
  "threat-model: n/a: measurements only",
  "---",
  "# broken",
].join("\n");

const GOOD_WRITE = [
  "---",
  'date: "2026-12-23"',
  "tags: [plan, pc-host]",
  "---",
  "# good",
].join("\n");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-napkin-gate-"));
  vault = path.join(dir, "vault");
  fs.mkdirSync(path.join(vault, ".napkin"), { recursive: true });
  fs.mkdirSync(path.join(vault, "notes"), { recursive: true });
  fs.writeFileSync(path.join(vault, ".napkin", "config.json"), "{}");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("resolveTargetPath", () => {
  test("strips @, folds unicode spaces, expands ~", () => {
    expect(resolveTargetPath("@notes/a.md", dir)).toBe(
      path.resolve(dir, "notes/a.md"),
    );
    expect(resolveTargetPath("notes/a\u00a0b.md", dir)).toBe(
      path.resolve(dir, "notes/a b.md"),
    );
    expect(resolveTargetPath("~/x.md", dir)).toBe(
      path.join(os.homedir(), "x.md"),
    );
  });

  test("a relative path and an unknown cwd resolve to null", () => {
    expect(resolveTargetPath("notes/a.md", "unknown")).toBeNull();
  });
});

describe("targetsVaultNote", () => {
  test("true for a path inside a vault, from any cwd", () => {
    expect(
      targetsVaultNote(
        true,
        ctx({ input: { path: path.join(vault, "notes/a.md") } }),
      ),
    ).toBe(true);
    expect(
      targetsVaultNote(
        true,
        ctx({ input: { path: "@../" + path.basename(vault) + "/notes/a.md" } }),
      ),
    ).toBe(true);
  });

  test("false outside a vault, false for the non-true form", () => {
    expect(
      targetsVaultNote(
        true,
        ctx({ input: { path: path.join(dir, "notes/a.md") } }),
      ),
    ).toBe(false);
    expect(targetsVaultNote("yes", ctx({ input: { path: "/x.md" } }))).toBe(
      false,
    );
  });

  test("unknown cwd is the sentinel, not false", () => {
    expect(
      targetsVaultNote(
        true,
        ctx({ cwd: "unknown", input: { path: "notes/a.md" } }),
      ),
    ).toBe("unknown");
  });
});

describe("noteFrontmatterValid (write)", () => {
  test("judges the RESULTING content", () => {
    expect(
      noteFrontmatterValid(
        true,
        ctx({ input: { path: "x.md", content: BAD_WRITE } }),
      ),
    ).toBe(false);
    expect(
      noteFrontmatterValid(
        true,
        ctx({ input: { path: "x.md", content: GOOD_WRITE } }),
      ),
    ).toBe(true);
    expect(
      noteFrontmatterValid(
        true,
        ctx({ input: { path: "x.md", content: "# no frontmatter" } }),
      ),
    ).toBe(true);
  });
});

describe("noteFrontmatterValid (edit)", () => {
  test("a body-only edit of a legacy-broken note is refused (repair-on-touch)", () => {
    const file = path.join(vault, "notes", "legacy.md");
    fs.writeFileSync(file, BAD_WRITE);
    const c = ctx({
      tool: "edit",
      cwd: vault,
      input: {
        path: "notes/legacy.md",
        edits: [{ oldText: "# broken", newText: "# broken, edited" }],
      },
    });
    expect(noteFrontmatterValid(true, c)).toBe(false);
    expect(refusalReason(c)).toContain("notes/legacy.md:2:");
  });

  test("a repair in the same edit is allowed", () => {
    const file = path.join(vault, "notes", "legacy.md");
    fs.writeFileSync(file, BAD_WRITE);
    const c = ctx({
      tool: "edit",
      cwd: vault,
      input: {
        path: "notes/legacy.md",
        edits: [
          {
            oldText: "threat-model: n/a: measurements only",
            newText: "threat-model: 'n/a: measurements only'",
          },
        ],
      },
    });
    expect(noteFrontmatterValid(true, c)).toBe(true);
  });

  test("an unappliable edit is allowed (pi's fuzzy fallback may land it)", () => {
    fs.writeFileSync(path.join(vault, "notes", "legacy.md"), BAD_WRITE);
    expect(
      noteFrontmatterValid(
        true,
        ctx({
          tool: "edit",
          cwd: vault,
          input: {
            path: "notes/legacy.md",
            edits: [{ oldText: "not there", newText: "x" }],
          },
        }),
      ),
    ).toBe(true);
  });
});

describe("reconstructEdit", () => {
  test("strips the BOM, normalizes CRLF, applies every edit", () => {
    const file = path.join(dir, "n.md");
    fs.writeFileSync(file, "\uFEFFa\r\nb\r\n");
    const out = reconstructEdit(file, [
      { oldText: "a", newText: "A" },
      { oldText: "b", newText: "B" },
    ]);
    expect(out).toBe("A\nB\n");
  });

  test("returns null when an oldText is absent or ambiguous", () => {
    const file = path.join(dir, "n.md");
    fs.writeFileSync(file, "x\nx\n");
    expect(reconstructEdit(file, [{ oldText: "y", newText: "z" }])).toBeNull();
    expect(reconstructEdit(file, [{ oldText: "x", newText: "z" }])).toBeNull();
  });
});
