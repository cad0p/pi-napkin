// SPDX-License-Identifier: MIT
// Part of pi-napkin.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findAncestorVault,
  formatIssue,
  NAPKIN_MAX_CHARS,
  type NoteIssue,
  noteSize,
  noteTooLong,
  validateNote,
} from "@cad0p/napkin/validate";
import type { PredicateContext } from "@cad0p/pi-steering";

/**
 * The frontmatter write gate (issue #105, on top of napkin #81).
 *
 * "A valid note" is defined ONCE, in napkin (@cad0p/napkin/validate):
 * YAML that parses, tags that are tags in Obsidian AND SilverBullet, and
 * wikilinks that are one quoted scalar each. This module only decides
 * WHICH calls reach that definition and WHAT the refusal says; it never
 * re-implements a rule.
 */

/** Unicode spaces pi's path resolution folds to a plain space. */
const UNICODE_SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;

/**
 * Resolve the target path the way pi resolves it before opening the file
 * (pi's resolveToCwd): strip the tool's "@" prefix, fold Unicode spaces,
 * expand a leading "~", then join a relative path onto the session cwd.
 *
 * Returns null when the path cannot be resolved (a relative path and an
 * unknown cwd) - the caller turns that into the "unknown" sentinel so the
 * rule's own onUnknown policy decides, never a silent allow.
 */
export function resolveTargetPath(rawPath: string, cwd: string): string | null {
  let p = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  p = p.replace(UNICODE_SPACES, " ");
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (path.isAbsolute(p)) return path.normalize(p);
  if (cwd === "unknown" || cwd.length === 0) return null;
  return path.resolve(cwd, p);
}

export function targetPathOf(ctx: PredicateContext): string | null {
  const raw = ctx.input.path;
  if (typeof raw !== "string" || raw.length === 0) return null;
  return resolveTargetPath(raw, ctx.cwd);
}

/**
 * when.targetsVaultNote - the target path (resolved as pi resolves it)
 * lives inside a napkin vault. Deliberately PATH-based, not cwd-based: a
 * session rooted in a repo that writes a vault note by absolute path is
 * exactly the write this gate exists for.
 *
 * The target need not exist yet (new note): only vault ancestry matters.
 * Fail-closed: an unresolvable path yields the "unknown" sentinel.
 */
export function targetsVaultNote(
  args: unknown,
  ctx: PredicateContext,
): boolean | "unknown" {
  if (args !== true) return false;
  const target = targetPathOf(ctx);
  if (target === null) return "unknown";
  return findAncestorVault(path.dirname(target)) !== null;
}

function stripBom(s: string): string {
  return s.startsWith("\uFEFF") ? s.slice(1) : s;
}

/**
 * Reconstruct what an edit call would leave on disk: pi's matcher works on
 * the file with the BOM stripped and line endings normalized, and each
 * edits[] entry is matched against that ORIGINAL text.
 *
 * Returns null when the result cannot be predicted (file unreadable, or an
 * oldText that matches zero or several times). pi's matcher has a fuzzy
 * fallback, so a hard block there would be wrong: the caller treats null
 * as "let the tool run". Documented residual: a fuzzy-applied edit whose
 * oldText really did not match can slip past the gate.
 */
export function reconstructEdit(
  filePath: string,
  edits: ReadonlyArray<{ oldText: string; newText: string }>,
): string | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
  text = stripBom(text).replace(/\r\n/g, "\n");
  const applied: { at: number; end: number; insert: string }[] = [];
  for (const edit of edits) {
    const oldText = edit.oldText.replace(/\r\n/g, "\n");
    const first = text.indexOf(oldText);
    if (first < 0) return null;
    if (text.indexOf(oldText, first + 1) >= 0) return null;
    const overlapping = applied.find(
      (a) => first < a.end && first + oldText.length > a.at,
    );
    if (overlapping !== undefined) return null;
    applied.push({
      at: first,
      end: first + oldText.length,
      insert: edit.newText,
    });
  }
  applied.sort((a, b) => b.at - a.at);
  let result = text;
  for (const a of applied) {
    result = result.slice(0, a.at) + a.insert + result.slice(a.end);
  }
  return result;
}

/**
 * The content a call would leave behind, or null when this call cannot be
 * judged (no path, no content, an unpredicable edit).
 */
export function resultingContent(ctx: PredicateContext): string | null {
  if (ctx.tool === "write") {
    return typeof ctx.input.content === "string" ? ctx.input.content : null;
  }
  if (ctx.tool !== "edit") return null;
  const target = targetPathOf(ctx);
  if (target === null) return null;
  const edits = ctx.input.edits;
  if (edits === undefined || edits.length === 0) return null;
  return reconstructEdit(target, edits);
}

/** The issues this call would introduce, or [] when it cannot be judged. */
export function noteIssues(ctx: PredicateContext): NoteIssue[] {
  const content = resultingContent(ctx);
  if (content === null) return [];
  const { errors } = validateNote(content);
  const tooLong = sizeProblem(ctx, content);
  return tooLong === undefined
    ? errors
    : [
        ...errors,
        {
          severity: "error",
          code: "size",
          message: tooLong,
          hint: "agents get this note in every chat: keep what each of them needs, and move the rest into a note it links to",
          line: 1,
          column: 1,
        },
      ];
}

/** A note over its own max_chars; NAPKIN.md has a limit by itself. */
function sizeProblem(
  ctx: PredicateContext,
  content: string,
): string | undefined {
  const target = targetPathOf(ctx);
  const vault = target && findAncestorVault(path.dirname(target));
  if (!target || !vault) return undefined;
  let before: string | undefined;
  try {
    before = fs.readFileSync(target, "utf-8");
  } catch {
    // A new note.
  }
  const file = path.relative(vault, target).split(path.sep).join("/");
  const { length, limit } = noteSize(file, content);
  // A folder's note without max_chars is read up to the same limit. One that
  // was an ordinary long note before folder notes existed stays editable.
  if (
    limit === undefined &&
    length > NAPKIN_MAX_CHARS &&
    fs.existsSync(target.replace(/\.md$/i, "")) &&
    (before === undefined || noteSize(file, before).length <= NAPKIN_MAX_CHARS)
  ) {
    return `${file} is the note of the folder beside it: it would be ${length} characters, and agents get only the first ${NAPKIN_MAX_CHARS}`;
  }
  return noteTooLong(file, content, before);
}

/**
 * when.noteFrontmatterValid - the RESULTING content of this write/edit
 * would carry no error-class frontmatter issue.
 *
 * Judging the result (not the patch) is what makes this repair-on-touch:
 * an edit that only touches the body of a legacy-broken note is refused
 * until the frontmatter is repaired in the same call.
 *
 * Unjudgeable calls answer true (allow): see reconstructEdit.
 */
export function noteFrontmatterValid(
  args: unknown,
  ctx: PredicateContext,
): boolean {
  if (args !== true) return false;
  return noteIssues(ctx).length === 0;
}

/** The refusal text: file, line, column, the value, the fix. */
export function refusalReason(ctx: PredicateContext): string {
  const issues = noteIssues(ctx);
  const raw = ctx.input.path;
  const shown =
    typeof raw === "string" && raw.length > 0
      ? raw
      : (targetPathOf(ctx) ?? "the note");
  if (issues.length === 0) {
    return (
      "this write would leave " +
      shown +
      " with frontmatter that is not valid for Obsidian and SilverBullet"
    );
  }
  const lines = issues.map((issue) => formatIssue(shown, issue));
  return (
    "this write would leave " +
    shown +
    " with frontmatter that YAML, Obsidian or SilverBullet would not read, or longer than it may be.\n" +
    lines.join("\n") +
    "\nJudged on the RESULTING content (repair-on-touch): the fix goes in this same call."
  );
}
