// What the agent that writes the notes answers, as a person reads it: the notes with their names and text.
// It answers with one JSON object (extensions/distill/distill-prompt-ops.md), and its chat is open to the person like any
// subagent's. Read while it is still being written too, so what comes out only ever grows.
// PURE, NO IMPORTS: read in the page.

/** Where such an answer starts: its first fields in the prompt's own order, maybe in a fence, maybe after some words. */
const START =
  /(?:^|\n)[ \t]*(?:\u0060{3}(?:json)?\s*)?(\{\s*(?:"version"\s*:\s*1\s*,\s*"(?:summary|ops)"|"ops"\s*:\s*\[|"resolved"\s*:\s*\[))/;
/** The first letters of one, too few to tell. */
const MAYBE =
  /^\s*(?:\u0060{1,3}(?:j|js|jso|json)?\s*)?(?:\{\s*(?:"(?:v[a-z]*"?|ops?"?|r[a-z]*"?|version"\s*:\s*(?:1\s*(?:,\s*(?:"[a-z]{0,7})?)?)?|(?:ops|resolved)"\s*:\s*)?)?)?$/;

/**
 * The answer `text` as Markdown; nothing when it is no such answer, and "" when that isn't clear yet (`writing`: more of
 * it is on its way).
 */
export function readable(text: string, writing = false): string | undefined {
  const start = START.exec(text);
  if (start === null)
    return writing && text.trim() !== "" && MAYBE.test(text) ? "" : undefined;
  const at = start.index + start[0].length - (start[1] ?? "").length;
  const doc = soFar(text.slice(at)) as Record<string, unknown>;
  const parts: string[] = [];
  const before = text.slice(0, start.index).trim();
  if (before !== "") parts.push(before);
  if (typeof doc.summary === "string" && doc.summary !== "")
    parts.push(plain(doc.summary));
  const ops = Array.isArray(doc.ops) ? doc.ops : undefined;
  if (ops?.length === 0 && !writing) parts.push("Nothing new to save.");
  for (const op of ops ?? []) {
    const note = isObject(op) ? ofOp(op) : "";
    if (note !== "") parts.push("---", note);
  }
  for (const one of Array.isArray(doc.resolved) ? doc.resolved : [])
    if (isObject(one) && typeof one.path === "string" && "text" in one)
      parts.push(
        "---",
        said("Two versions put together", one.path),
        str(one.text),
      );
  return parts.filter((part) => part !== "").join("\n\n");
}

/** One change to a note. Empty until its name is whole, which the field after it says. */
function ofOp(op: Record<string, unknown>): string {
  const keys = Object.keys(op);
  const whole = (key: string) =>
    typeof op[key] === "string" && keys.at(-1) !== key;
  const parts = (...all: string[]) =>
    all.filter((part) => part !== "").join("\n\n");
  if (op.op === "daily")
    return whole("namespace")
      ? parts(
          "Added to **today's note** in " + plain(str(op.namespace)),
          str(op.text),
        )
      : "";
  if (!whole("path")) return "";
  const path = str(op.path);
  if (op.op === "create")
    return parts(said("New note", path), fields(op.frontmatter), str(op.body));
  if (op.op === "append") {
    if (!("text" in op)) return "";
    const under = str(op.heading).replace(/^#+\s*/, "");
    return parts(
      said("Added to", path) + (under === "" ? "" : ", under " + plain(under)),
      str(op.text),
    );
  }
  if (op.op === "replace") {
    if (!("new" in op))
      return parts(said("Changed in", path), quote(str(op.old)));
    return parts(
      said("Changed in", path),
      quote(str(op.old)),
      str(op.new) === "" ? "is taken out" : "is now",
      quote(str(op.new)),
    );
  }
  return "";
}

/** "New note **name** in folder". */
function said(what: string, path: string): string {
  const names = path.replace(/\.md$/, "").split("/");
  const name = names.pop() ?? "";
  return (
    what +
    " **" +
    plain(name) +
    "**" +
    (names.length === 0 ? "" : " in " + plain(names.join("/")))
  );
}

/** A new note's own fields, one per line. */
function fields(frontmatter: unknown): string {
  if (!isObject(frontmatter)) return "";
  return Object.entries(frontmatter)
    .map(([key, value]) => {
      const all = (Array.isArray(value) ? value : [value]).map((one) =>
        typeof one === "string" ? one : JSON.stringify(one),
      );
      return plain(key + ": " + all.join(", "));
    })
    .join("  \n");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";
const quote = (text: string): string =>
  text === "" ? "" : text.replace(/^/gm, "> ");
/** Words that are not Markdown: a name with "_" in it keeps it. */
const plain = (text: string): string =>
  text.replace(/\s+/g, " ").replace(/[\\\u0060*_[\]<>#~|]/g, "\\$&");

/** The JSON value `text` starts with, as far as it goes: a string cut short is what there is of it. */
function soFar(text: string): unknown {
  let at = 0;
  const space = () => {
    while (/\s/.test(text[at] ?? "")) at++;
  };
  const string = (): string => {
    let out = "";
    for (at++; at < text.length; at++) {
      const one = text[at];
      if (one === '"') {
        at++;
        return out;
      }
      if (one !== "\\") {
        out += one;
        continue;
      }
      const next = text[++at];
      if (next === "u") {
        const hex = text.slice(at + 1, at + 5);
        if (!/^[0-9a-f]{4}$/i.test(hex)) {
          at = text.length;
          return out;
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        at += 4;
      } else if (next !== undefined)
        out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[next] ?? next;
    }
    return out;
  };
  const value = (): unknown => {
    space();
    if (text[at] === '"') return string();
    if (text[at] === "{") {
      const out: Record<string, unknown> = {};
      for (at++; ; ) {
        space();
        if (text[at] === ",") {
          at++;
          continue;
        }
        if (text[at] !== '"') {
          if (text[at] === "}") at++;
          return out;
        }
        const key = string();
        space();
        if (text[at] !== ":") return out;
        at++;
        const got = value();
        if (got === undefined) return out;
        // Not by assignment: "__proto__" is a name like any other.
        Object.defineProperty(out, key, {
          value: got,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    if (text[at] === "[") {
      const out: unknown[] = [];
      for (at++; ; ) {
        space();
        if (text[at] === ",") {
          at++;
          continue;
        }
        if (text[at] === "]") at++;
        else {
          const got = value();
          if (got !== undefined) {
            out.push(got);
            continue;
          }
        }
        return out;
      }
    }
    const word = /^(?:true|false|null|-?\d[\d.eE+-]*)/.exec(text.slice(at));
    if (word === null) return undefined;
    at += word[0].length;
    try {
      return JSON.parse(word[0]);
    } catch {
      return undefined;
    }
  };
  return value() ?? {};
}
