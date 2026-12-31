/**
 * A change that waits for the person's yes, of a note that chats start with: NAPKIN.md, and the note of a folder. Later chats
 * follow them, so nothing gets into one unasked. There is one waiting change for each note, whichever chats it comes from, and
 * always as a change of the note as it is now. This says what becomes of it; where it is kept and who is asked is the app's.
 * Lines are the unit: where two changes touch the same lines, one of them goes, never half of each. Changes side by side, and
 * lines added in the same place, all stay: the person sees the text before it counts.
 * PURE, NO IMPORTS: see prompt.ts.
 */

/** Lines `from` up to `to` of a text that others take the place of. */
export type Hunk = {
  readonly from: number;
  readonly to: number;
  readonly lines: readonly string[];
};

/** `now`: the note as it was when this was worked out, "" for none. `text`: what it would say after a yes. */
export type Waiting = { readonly now: string; readonly text: string };

const linesOf = (text: string): string[] => text.split("\n");

/** More pairs of lines than this aren't compared one by one: all between the first and the last difference is one change. */
const MOST_PAIRS = 1_000_000;

/** What makes `b` out of `a`, from the top. */
export function hunksOf(a: string, b: string): Hunk[] {
  const [old, now] = [linesOf(a), linesOf(b)];
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head])
    head++;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < now.length - head &&
    old[old.length - 1 - tail] === now[now.length - 1 - tail]
  )
    tail++;
  const [rows, cols] = [old.length - tail - head, now.length - tail - head];
  if (rows === 0 && cols === 0) return [];
  if (rows * cols > MOST_PAIRS)
    return [
      { from: head, to: head + rows, lines: now.slice(head, head + cols) },
    ];
  // common[i * wide + j]: how many lines the rest of both have in common.
  const wide = cols + 1;
  const common = new Uint32Array((rows + 1) * wide);
  const at = (i: number, j: number): number => common[i * wide + j] ?? 0;
  for (let i = rows - 1; i >= 0; i--)
    for (let j = cols - 1; j >= 0; j--)
      common[i * wide + j] =
        old[head + i] === now[head + j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
  const hunks: Hunk[] = [];
  let [i, j] = [0, 0];
  while (i < rows || j < cols) {
    if (i < rows && j < cols && old[head + i] === now[head + j]) {
      i++;
      j++;
      continue;
    }
    const [from, first] = [i, j];
    while (
      (i < rows || j < cols) &&
      !(i < rows && j < cols && old[head + i] === now[head + j])
    )
      if (j >= cols || (i < rows && at(i + 1, j) >= at(i, j + 1))) i++;
      else j++;
    hunks.push({
      from: head + from,
      to: head + i,
      lines: now.slice(head + first, head + j),
    });
  }
  return hunks;
}

/** The text with these changes in it. */
export function withHunks(text: string, hunks: readonly Hunk[]): string {
  const lines = linesOf(text);
  const out: string[] = [];
  let at = 0;
  // Lines added in front of one that changes come first.
  for (const { from, to, lines: put } of [...hunks].sort(
    (a, b) => a.from - b.from || a.to - b.to,
  )) {
    out.push(...lines.slice(at, from), ...put);
    at = to;
  }
  return [...out, ...lines.slice(at)].join("\n");
}

const adds = ({ from, to }: Hunk): boolean => from === to;
/** Lines added between two others touch neither. */
const touch = (a: Hunk, b: Hunk): boolean => a.from < b.to && b.from < a.to;

/** `one` without the lines that `others` add in the same place already; undefined when nothing is left. */
function without(one: Hunk, others: readonly Hunk[]): Hunk | undefined {
  const there = others
    .filter((other) => adds(other) && other.from === one.from)
    .flatMap((other) => other.lines);
  if (!adds(one) || there.length === 0) return one;
  const lines = one.lines.filter(
    (line) => line.trim() === "" || !there.includes(line),
  );
  return lines.every((line) => line.trim() === "")
    ? undefined
    : { ...one, lines };
}

/** Both changes of `base` in one text. Where they touch, `first` counts and that part of `second` is gone. */
export function bothOf(base: string, first: string, second: string): string {
  const mine = hunksOf(base, first);
  const rest = hunksOf(base, second)
    .filter((one) => !mine.some((other) => touch(one, other)))
    .flatMap((one) => without(one, mine) ?? []);
  return withHunks(base, [...mine, ...rest]);
}

/** By what a change is known again after a no: its words and signs such as "C#", whatever punctuation stands around them. */
const keyOf = (base: string, { from, to, lines }: Hunk): string => {
  const words = (text: readonly string[]) => {
    const all = text.join(" ").normalize("NFKC").toLowerCase();
    const bare = all.replace(/[\s.,;:!?'"“”‘’`*_()[\]–—-]+/g, " ").trim();
    return bare === "" ? all.trim() : bare;
  };
  return `${words(linesOf(base).slice(from, to))} > ${words(lines)}`;
};

/** What a no is remembered by. */
export const declinedBy = ({ now, text }: Waiting): string[] =>
  hunksOf(now, text).map((one) => keyOf(now, one));

/**
 * The waiting change once `then` is proposed for the note that says `now`. The person's newest words count where it
 * touches what already waits. What they said no to stays out. Undefined: nothing waits any more.
 */
export function proposed(
  waiting: Waiting | undefined,
  now: string,
  then: string,
  declined: readonly string[] = [],
): Waiting | undefined {
  const fresh = withHunks(
    now,
    hunksOf(now, then).filter((one) => !declined.includes(keyOf(now, one))),
  );
  const text = bothOf(now, fresh, moved(waiting, now)?.text ?? now);
  return text === now ? undefined : { now, text };
}

/** The waiting change after the note was changed by somebody else: what they wrote stays, and what touches it goes. */
export function moved(
  waiting: Waiting | undefined,
  now: string,
): Waiting | undefined {
  if (waiting === undefined || waiting.now === now) return waiting;
  const text = bothOf(waiting.now, now, waiting.text);
  return text === now ? undefined : { now, text };
}

type Op = { readonly [field: string]: unknown };

/** A note by its name, however an op spells the path. */
const nameOf = (path: unknown): string =>
  String(path ?? "")
    .replace(/^(?:\.?\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\.md$/i, "")
    .toLowerCase();

/** The ops of each note that is `asked` for, and the others. */
export function askedOps<T extends Op>(
  ops: readonly T[],
  asked: readonly string[],
): { readonly by: { note: string; ops: T[] }[]; readonly others: T[] } {
  const by = asked.flatMap((note) => {
    const own = ops.filter((op) => nameOf(op?.path) === nameOf(note));
    return own.length > 0 ? [{ note, ops: own }] : [];
  });
  const taken = new Set(by.flatMap((one) => one.ops));
  return { by, others: ops.filter((op) => !taken.has(op)) };
}

/** What such a note may have without a `max_chars` of its own (napkin's NAPKIN_MAX_CHARS), its frontmatter not counted. */
const MOST = 1200;
const HEAD = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/;

/** How long such a note is as napkin counts it, and how long it may be. */
export function sizeOf(note: string): { length: number; limit: number } {
  const text = note.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const head = HEAD.exec(text)?.[0] ?? "";
  const own = Number(
    /^max_chars:[ \t]*(\d+)[ \t]*(?:#.*)?$/m.exec(head)?.[1] ?? 0,
  );
  return {
    length: [...text.slice(head.length).trim()].length,
    limit: own > 0 ? own : MOST,
  };
}

/** Whether napkin would refuse `text` for its length: one that gets no longer than it is always goes. */
export function tooLong(now: string, text: string): boolean {
  const { length, limit } = sizeOf(text);
  return length > limit && length > sizeOf(now).length;
}

/** How a note with other line ends is read here. */
export const plainEnds = (text: string): string => text.replace(/\r\n?/g, "\n");

const HEADING = /^(#{1,6})\s+(.*?)\s*$/;

/** The headings of a note with their lines; one in a fenced block is none. */
function headingsOf(lines: readonly string[]) {
  let fence = "";
  return lines.flatMap((line, at) => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (mark !== "" && (fence === "" || mark.startsWith(fence))) {
      fence = fence === "" ? mark : "";
      return [];
    }
    const [, level = "", text = ""] =
      fence === "" ? (HEADING.exec(line) ?? []) : [];
    return level === "" ? [] : [{ at, level: level.length, text }];
  });
}

/** What `note` says after its ops, as napkin land would write it, or why one doesn't fit. `now`: "" for no note. */
export function afterOps(
  now: string,
  ops: readonly Op[],
  note = "NAPKIN.md",
): { text: string } | { problem: string } {
  let text = now;
  for (const op of ops) {
    if (op.op === "replace") {
      const [old, put] = [String(op.old ?? ""), String(op.new ?? "")];
      const parts = old === "" ? [] : text.split(old);
      if (parts.length === 2) text = parts.join(put);
      else if (parts.length > 2)
        return {
          problem: `"old" stands ${parts.length - 1} times in ${note}; copy more of the lines around it`,
        };
      else if (put === "" || !text.includes(put))
        return { problem: `"old" isn't in ${note}; copy it exactly` };
      continue;
    }
    const add = String((op.op === "create" ? op.body : op.text) ?? "").replace(
      /\n+$/,
      "",
    );
    // Only a note that isn't there yet gets the frontmatter an op brings.
    if (
      op.op === "create" &&
      text.trim() === "" &&
      Object(op.frontmatter) === op.frontmatter
    ) {
      const head = Object.entries(op.frontmatter as Op).map(
        ([key, value]) => `${key}: ${JSON.stringify(value)}`,
      );
      text = `${[...(head.length > 0 ? ["---", ...head, "---", ""] : []), add].join("\n")}\n`;
      continue;
    }
    if (add === "") continue;
    const lines = text.replace(/\n+$/, "").split("\n");
    let end = lines.length;
    let start = 0;
    if (op.op === "append" && op.heading !== undefined) {
      const wanted = String(op.heading)
        .replace(/^#+\s*/, "")
        .trimEnd();
      const headings = headingsOf(lines);
      const [found, more] = headings.filter((one) => one.text === wanted);
      if (found === undefined || more !== undefined)
        return {
          problem: `the heading "${wanted}" isn't in ${note} exactly once`,
        };
      start = found.at + 1;
      end =
        headings.find((one) => one.at > found.at && one.level <= found.level)
          ?.at ?? end;
    }
    if (lines.slice(start, end).join("\n").trimEnd().endsWith(add)) continue;
    while (end > start && lines[end - 1]?.trim() === "") end--;
    const before = lines.slice(0, end);
    text = `${[
      ...before,
      ...(before.some((line) => line.trim() !== "") ? [""] : []),
      add,
      ...lines.slice(end),
    ]
      .join("\n")
      .replace(/^\n+|\n+$/g, "")}\n`;
  }
  return { text };
}

/**
 * What a distill may ask for: `note` as it would be after its ops, or why it can't be asked. One that is over its limit
 * already may only get shorter, and doesn't have to fit at once.
 */
export function wantedOf(
  now: string,
  ops: readonly Op[],
  note: string,
): { text: string } | { problem: string } {
  const after = afterOps(now, ops, note);
  if ("problem" in after) return { problem: `${note}: ${after.problem}` };
  const [is, was] = [sizeOf(after.text), sizeOf(now)];
  return is.length <= is.limit || is.length < was.length
    ? after
    : {
        problem: `${note} would be ${is.length} characters and may have ${is.limit}: say less`,
      };
}

/**
 * The ops with which napkin land makes `text` out of the note that says `raw`, and out of nothing else: the anchor is all
 * between the first and the last changed line, with as many lines around it as make it stand there once. WHOLE LINES, their
 * ends included: GitHub's note can have more words in one of them, and those are its owner's too.
 */
export function landOps(raw: string, text: string, path = "NAPKIN.md"): Op[] {
  const now = plainEnds(raw);
  if (now === text) return [];
  if (now.trim() === "") return [{ op: "create", path, body: text }];
  const hunks = hunksOf(now, text);
  const lines = linesOf(now);
  let from = hunks[0]?.from ?? 0;
  let to = hunks.at(-1)?.to ?? lines.length;
  const then = linesOf(text);
  const cut = () => lines.slice(from, to).join("\n");
  // With no line left in its place the line break would stay: then a line that stays is part of it.
  const end = () => then.length - (lines.length - to);
  while (
    (from > 0 || to < lines.length) &&
    (cut().trim() === "" ||
      end() === from ||
      now.indexOf(cut()) !== now.lastIndexOf(cut()))
  ) {
    from = Math.max(0, from - 1);
    to = Math.min(lines.length, to + 1);
  }
  const whole = (put: string): string => {
    const lined = `${from > 0 ? "\n" : ""}${put}${to < lines.length ? "\n" : ""}`;
    return raw.includes("\r\n") ? lined.replace(/\n/g, "\r\n") : lined;
  };
  const put = then.slice(from, end()).join("\n");
  return [{ op: "replace", path, old: whole(cut()), new: whole(put) }];
}
