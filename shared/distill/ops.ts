/**
 * A distill's note changes, as napkin land takes them (docs: `napkin land --explain ops`), read out of an answer.
 * PURE, NO IMPORTS: see prompt.ts.
 */

export type Op = {
  op: "append" | "replace" | "create" | "daily";
  path?: string;
  heading?: string;
  text?: string;
  old?: string;
  new?: string;
  template?: string;
  frontmatter?: Record<string, unknown>;
  body?: string;
  namespace?: string;
};
export type OpsDoc = { version: 1; summary?: string; ops: Op[] };

/** The ops document in a fork's answer: the last JSON object that has ops. */
export function parseAnswer(text: string): OpsDoc | undefined {
  return lastJson(text, (doc) => Array.isArray(doc.ops)) as OpsDoc | undefined;
}

/** One settled note of a merge conflict, whole. */
export type Resolved = { path: string; text: string };

/** The settled notes in an answer; none when it holds none. */
export function parseResolved(text: string): Resolved[] {
  const doc = lastJson(text, (one) => Array.isArray(one.resolved));
  const all = (doc?.resolved ?? []) as Partial<Resolved>[];
  return all.filter(
    (one): one is Resolved =>
      typeof one?.path === "string" && typeof one.text === "string",
  );
}

function lastJson(
  text: string,
  fits: (doc: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  const tries: string[] = [];
  for (const match of text.matchAll(
    /\u0060{3}(?:json)?\s*\n([\s\S]*?)\n\s*\u0060{3}/g,
  ))
    tries.unshift(match[1] ?? "");
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from >= 0 && to > from) tries.push(text.slice(from, to + 1));
  for (const one of tries) {
    try {
      const doc = JSON.parse(one);
      if (doc !== null && typeof doc === "object" && fits(doc)) return doc;
    } catch {
      // the next candidate
    }
  }
  return undefined;
}
