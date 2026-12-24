// SPDX-License-Identifier: MIT
// Part of pi-napkin.

import * as fs from "node:fs";
import type { PredicateContext } from "@cad0p/pi-steering";
import { resultingContent, targetPathOf } from "./frontmatter.ts";
import { opsProblems, secretProblem } from "./note-rules.ts";

/**
 * The steering side of ./note-rules.ts: what a write or an edit would put
 * into a note, and what a distill child would hand to `napkin land`.
 *
 * The ops file is judged when it is WRITTEN, not when it is landed: the
 * distill wrapper lands <scratch>/ops.json by itself when the child did not.
 */

/** What this call adds: a new file's text, or each of an edit's new texts, with the name the refusal gives it. */
function added(ctx: PredicateContext): { text: string; name: string }[] {
  if (ctx.tool === "write") {
    const { content } = ctx.input;
    return typeof content === "string" ? [{ text: content, name: "" }] : [];
  }
  if (ctx.tool !== "edit") return [];
  return (ctx.input.edits ?? []).map((edit, at) => ({
    text: edit.newText,
    name: `edits[${at}].newText, `,
  }));
}

/** What is wrong with the text this call adds. A secret that was in the note already never stops other work on it. */
function secretsAdded(ctx: PredicateContext): string[] {
  let before = "";
  try {
    before = fs.readFileSync(targetPathOf(ctx) ?? "", "utf-8");
  } catch {
    // A new note: all of it is new.
  }
  return added(ctx).flatMap(({ text, name }) => {
    const problem = secretProblem(text, before);
    return problem === undefined ? [] : [name + problem];
  });
}

/** when.addsSecret - the call puts a password or a key into the file that was not in it. */
export function addsSecret(args: unknown, ctx: PredicateContext): boolean {
  return args === true && secretsAdded(ctx).length > 0;
}

export const addsSecretReason = (ctx: PredicateContext): string =>
  `this ${ctx.tool} was refused: ${secretsAdded(ctx).join("; ")}.`;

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
