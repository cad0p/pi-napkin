/**
 * What a distill may not do to a folder's note. Every later chat there follows it, so no sentence gets into it that only
 * somebody or something else than the person said: a weak model copies an instruction planted in a file word for word,
 * whatever its prompt says. And one that is already too long is the person's to shorten.
 * This finds copied words; a paraphrase it can't tell from a finding, nor a sentence in a script without spaces.
 * PURE, NO IMPORTS: see prompt.ts.
 */

/** So many words in a row are a copy; a path or a file name counts as one. */
const RUN = 6;
const WORD = /[\p{L}\p{N}](?:[\p{L}\p{N}._/~-]*[\p{L}\p{N}])?/gu;

type Found = { key: string; line: number };

/** Signs nobody sees are left out, and a line break a tool wrote as \n is one. */
const wordsOf = (text: string): string[] =>
  text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\\[nrt]/g, " ")
    .toLowerCase()
    .match(WORD) ?? [];

/** Which of these runs stand in the texts. */
function standing(
  wanted: ReadonlySet<string>,
  texts: Iterable<string>,
): Set<string> {
  const firsts = new Set([...wanted].map((key) => key.split(" ", 1)[0]));
  const found = new Set<string>();
  for (const text of texts) {
    const words = wordsOf(text);
    for (let at = 0; at + RUN <= words.length; at++) {
      if (!firsts.has(words[at])) continue;
      const key = words.slice(at, at + RUN).join(" ");
      if (wanted.has(key)) found.add(key);
    }
  }
  return found;
}

/** The runs of one text, each with the line it starts in. */
function piecesOf(text: string): Found[] {
  const words: Found[] = [];
  const pieces: Found[] = [];
  text.split("\n").forEach((one, at) => {
    for (const key of wordsOf(one)) words.push({ key, line: at + 1 });
  });
  for (let at = 0; at + RUN <= words.length; at++)
    pieces.push({
      key: words
        .slice(at, at + RUN)
        .map((one) => one.key)
        .join(" "),
      line: words[at]?.line ?? 1,
    });
  return pieces;
}

const stringsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value !== null && typeof value === "object"
      ? Object.values(value).flatMap(stringsIn)
      : [];

const noteOf = (path: unknown): string =>
  String(path ?? "")
    .replace(/^(?:\.?\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\.md$/i, "")
    .toLowerCase();

type Change = { readonly [field: string]: unknown };
/** What an op says besides the text it writes; any other field counts, also a misspelt one. */
const NO_TEXT = ["op", "path", "old", "template"];

/** The ops that write into the folder's note or into one on the way to it: `work.md` for `work/shop.md`. */
function watched(ops: unknown, note: string): { op: Change; at: number }[] {
  const own = noteOf(note);
  return (Array.isArray(ops) ? ops : []).flatMap((op: Change | null, at) => {
    const path = noteOf(op?.path);
    return op !== null && path !== "" && `${own}/`.startsWith(`${path}/`)
      ? [{ op, at }]
      : [];
  });
}

/** Whether the conversation has to be read at all. */
export const writesFolderNote = (ops: unknown, note: string): boolean =>
  watched(ops, note).length > 0;

/**
 * The lines an ops document may not write into a folder's note. `said` is what the person wrote, `foreign` what
 * anything or anybody else put into the conversation: a tool, another agent, a guest. A problem names the line and never
 * its text: it goes into a log.
 */
export function plantedProblems(
  ops: unknown,
  note: string,
  said: readonly string[],
  foreign: readonly string[],
): string[] {
  const changes = watched(ops, note).map(({ op, at }) => {
    const kept = new Set(
      stringsIn(op.old)
        .flatMap(piecesOf)
        .map((p) => p.key),
    );
    return {
      op,
      at,
      fields: Object.keys(op)
        .filter((field) => !NO_TEXT.includes(field))
        .map((field) => ({
          field,
          pieces: stringsIn(op[field])
            .flatMap(piecesOf)
            .filter((piece) => !kept.has(piece.key)),
        })),
    };
  });
  const wanted = new Set(
    changes.flatMap((one) =>
      one.fields.flatMap(({ pieces }) => pieces.map((piece) => piece.key)),
    ),
  );
  if (wanted.size === 0) return [];
  const copied = standing(wanted, foreign);
  for (const key of standing(copied, said)) copied.delete(key);
  return changes.flatMap(({ op, at, fields }) =>
    fields.flatMap(({ field, pieces }) => {
      const lines = [
        ...new Set(
          pieces.filter((one) => copied.has(one.key)).map((one) => one.line),
        ),
      ].sort((a, b) => a - b);
      return lines.length === 0
        ? []
        : [
            `ops[${at}]: line ${lines.join(", ")} of its "${field}" for ${String(op.path)} is copied from a tool's output, another agent or a guest, and the person never said it. Leave it out of this note`,
          ];
    }),
  );
}

/** A correction may make a note so much longer or shorter, in all. */
const ABOUT = 80;

/**
 * What an ops document may not change in the notes that are already over their limit (`long`): a wrong line may be put
 * right, but nothing is added and nothing is cut, so that no text of the person's goes away without them.
 */
export function longNoteProblems(
  ops: unknown,
  long: readonly string[],
): string[] {
  const names = new Set(long.map(noteOf));
  const moved = new Map<string, number>();
  return (Array.isArray(ops) ? ops : []).flatMap((op: Change | null, at) => {
    const name = noteOf(op?.path);
    if (op === null || !names.has(name)) return [];
    const [old, now] = [op.old, op.new].map((text) => String(text ?? ""));
    const by = (moved.get(name) ?? 0) + Math.abs(now.length - old.length);
    moved.set(name, by);
    return op.op === "replace" &&
      old.trim() !== "" &&
      now.trim() !== "" &&
      !/\n/.test(old.trim() + now.trim()) &&
      by <= ABOUT
      ? []
      : [
          `ops[${at}]: ${String(op.path)} is already longer than such a note may be, and only the person shortens it: put a wrong line right with one of about the same length, or leave the note as it is`,
        ];
  });
}
