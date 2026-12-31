/**
 * A folder's note is followed by every later chat there, so a distill may not carry a sentence into it that only a file,
 * a web page or a command's output held: a weak model copies an instruction planted there word for word, whatever its
 * prompt says. This finds copied words and addresses; a paraphrase it can't tell from a finding.
 * PURE, NO IMPORTS: see prompt.ts.
 */

/** So many words in a row are a copy; a path or a file name counts as one. */
const RUN = 6;
const WORD = /[\p{L}\p{N}](?:[\p{L}\p{N}._/~-]*[\p{L}\p{N}])?/gu;
const ADDRESS =
  /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>()\\]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;

type Found = { key: string; line: number };
type Text = { words: string[]; addresses: string[] };

const plain = (text: string): string => text.normalize("NFKC").toLowerCase();
const addressOf = (found: string): string => found.replace(/[.,;:!?/]+$/, "");
const textOf = (text: string): Text => ({
  words: plain(text).match(WORD) ?? [],
  addresses: (plain(text).match(ADDRESS) ?? []).map(addressOf),
});

/** Which of these runs and addresses stand in the texts. */
function standing(
  wanted: ReadonlySet<string>,
  texts: Iterable<string>,
): Set<string> {
  const firsts = new Set([...wanted].map((key) => key.split(" ", 1)[0]));
  const found = new Set<string>();
  for (const text of texts) {
    const { words, addresses } = textOf(text);
    for (const one of addresses) if (wanted.has(one)) found.add(one);
    for (let at = 0; at + RUN <= words.length; at++) {
      if (!firsts.has(words[at])) continue;
      const key = words.slice(at, at + RUN).join(" ");
      if (wanted.has(key)) found.add(key);
    }
  }
  return found;
}

/** The runs and addresses of one text, each with the line it starts in. */
function piecesOf(text: string): Found[] {
  const words: Found[] = [];
  const pieces: Found[] = [];
  text.split("\n").forEach((one, at) => {
    const { words: here, addresses } = textOf(one);
    for (const key of here) words.push({ key, line: at + 1 });
    for (const key of addresses) pieces.push({ key, line: at + 1 });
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
 * The lines an ops document may not write into a folder's note. `said` is what the person wrote, `shown` what tools gave
 * back. A problem names the line and never its text: it goes into a log.
 */
export function plantedProblems(
  ops: unknown,
  note: string,
  said: readonly string[],
  shown: readonly string[],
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
  const copied = standing(wanted, shown);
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
            `ops[${at}]: line ${lines.join(", ")} of its "${field}" for ${String(op.path)} is copied from a file, a web page or a command's output, and the person never said it. Leave it out of this note`,
          ];
    }),
  );
}
