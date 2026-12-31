/**
 * What a distill may not do to the notes that chats start with: the vault's NAPKIN.md, which every chat gets, and a
 * folder's note. Later chats follow them, so no sentence gets into one that only somebody or something else than the
 * person said: a weak model copies an instruction planted in a file word for word, whatever its prompt says. And one that
 * is already too long isn't changed at all, nor how long one may be.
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

/** What a run keeps, as extensions/shared/folder-notes.ts (keptNotes) names it. */
export type KeptPaths = {
  readonly notes: readonly string[];
  readonly long: readonly string[];
};

type Change = { readonly [field: string]: unknown };
/** What an op says besides the text it writes; any other field counts, also a misspelt one. */
const NO_TEXT = ["op", "path", "old", "template"];

/** The ops that write into one of these notes or into one on the way to it: `work.md` for `work/shop.md`. */
function watched(
  ops: unknown,
  notes: readonly string[],
): { op: Change; at: number }[] {
  const kept = notes.map((note) => `${noteOf(note)}/`);
  return (Array.isArray(ops) ? ops : []).flatMap((op: Change | null, at) => {
    const path = noteOf(op?.path);
    return op !== null &&
      path !== "" &&
      kept.some((note) => note.startsWith(`${path}/`))
      ? [{ op, at }]
      : [];
  });
}

/** Whether the conversation has to be read at all. */
export const writesKeptNote = (
  ops: unknown,
  notes: readonly string[],
): boolean => watched(ops, notes).length > 0;

/**
 * The lines an ops document may not write into such a note. `said` is what the person wrote, `foreign` what
 * anything or anybody else put into the conversation: a tool, another agent, a guest. A problem names the line and never
 * its text: it goes into a log.
 */
export function plantedProblems(
  ops: unknown,
  notes: readonly string[],
  said: readonly string[],
  foreign: readonly string[],
): string[] {
  const changes = watched(ops, notes).map(({ op, at }) => {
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

/**
 * A note that is already over its limit (`long`) is left as it is: nothing added, cut or put right, so that no text of
 * the person's goes away without them. Who wants a line of it changed asks in a chat.
 */
export function longNoteProblems(
  ops: unknown,
  long: readonly string[],
): string[] {
  const names = new Set(long.map(noteOf));
  return (Array.isArray(ops) ? ops : []).flatMap((op: Change | null, at) =>
    op !== null && names.has(noteOf(op.path))
      ? [
          `ops[${at}]: ${String(op.path)} is already longer than such a note may be, and a distill doesn't change it. Leave this op out`,
        ]
      : [],
  );
}

/** What such a note may have without a `max_chars` of its own: napkin's NAPKIN_MAX_CHARS. */
export const KEPT_NOTE_CHARS = 1200;

/** How long such a note may be is the person's to say: told that one is too long, a weak model raises the limit. */
export function limitProblems(
  ops: unknown,
  notes: readonly string[],
): string[] {
  const linesOf = (value: unknown) =>
    stringsIn(value)
      .flatMap((text) => text.split("\n"))
      .filter((line) => line.includes("max_chars"))
      .join("\n");
  return watched(ops, notes).flatMap(({ op, at }) => {
    const wanted = (op.frontmatter as Change | undefined)?.max_chars;
    return linesOf([op.new, op.text, op.body]) === linesOf(op.old) &&
      (wanted === undefined ||
        (typeof wanted === "number" && wanted <= KEPT_NOTE_CHARS))
      ? []
      : [
          `ops[${at}]: a distill doesn't change how long ${String(op.path)} may be (max_chars, at most ${KEPT_NOTE_CHARS} in a new note). Say less instead`,
        ];
  });
}

/** Everything of this file about one ops document. */
export const keptNoteProblems = (
  ops: unknown,
  { notes, long }: KeptPaths,
  said: readonly string[],
  foreign: readonly string[],
): string[] => [
  ...longNoteProblems(ops, long),
  ...limitProblems(ops, notes),
  ...plantedProblems(ops, notes, said, foreign),
];
