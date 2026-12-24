// SPDX-License-Identifier: MIT
// Part of pi-napkin.

import * as fs from "node:fs";
import type { PredicateContext } from "@cad0p/pi-steering";
import { resultingContent, targetPathOf } from "./frontmatter.ts";
import { opsProblems, SECRET_REASON, secretsIn } from "./note-rules.ts";

/**
 * The steering side of ./note-rules.ts: what a write or an edit would put
 * into a note, and what a distill child would hand to `napkin land`.
 *
 * The ops file is judged when it is WRITTEN, not when it is landed: the
 * distill wrapper lands <scratch>/ops.json by itself when the child did not.
 */

/** What this call puts into the file: its whole content, or an edit's new texts. */
function addedText(ctx: PredicateContext): string {
  if (ctx.tool === "write")
    return typeof ctx.input.content === "string" ? ctx.input.content : "";
  if (ctx.tool !== "edit") return "";
  return (ctx.input.edits ?? []).map((edit) => edit.newText).join("\n");
}

/**
 * when.addsSecret - the call puts a password or a key into the file that was
 * not in it. One that was there already never stops other work on the note.
 */
export function addsSecret(args: unknown, ctx: PredicateContext): boolean {
  if (args !== true) return false;
  const added = secretsIn(addedText(ctx));
  if (added.length === 0) return false;
  let before = "";
  try {
    before = fs.readFileSync(targetPathOf(ctx) ?? "", "utf-8");
  } catch {
    // A new note: all of it is new.
  }
  return added.some((one) => !before.includes(one));
}

export const addsSecretReason = (ctx: PredicateContext): string =>
  "this " + ctx.tool + " was refused, " + SECRET_REASON + ".";

function problemsOf(ctx: PredicateContext): string[] {
  try {
    return opsProblems(JSON.parse(resultingContent(ctx) ?? ""));
  } catch {
    // Broken JSON: napkin land says so.
    return [];
  }
}

/** when.opsRefused - the ops file this call leaves behind may not land. */
export function opsRefused(args: unknown, ctx: PredicateContext): boolean {
  return args === true && problemsOf(ctx).length > 0;
}

export const opsRefusedReason = (ctx: PredicateContext): string =>
  "nothing was written. Fix this, or leave the op out, and write the file again: " +
  problemsOf(ctx).join("; ");
