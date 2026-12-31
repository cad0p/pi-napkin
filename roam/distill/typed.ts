// WHAT A PERSON TYPED of a message. Pi Roam puts more into it: who sent it, what people wrote to each other since, and
// the text of each file, skill or other thing they mentioned. It keeps where their own part is (saidParts), by position.
import {
  drawnInput,
  inputAuthor,
  saidParts,
} from "@earendil-works/pi-roam/v1/harness";

/** Undefined for what a plugin sent in their name (a widget, review comments with the lines they quote), and for any other shape. */
export function typed(
  entry: any,
): { typed: string; rest: readonly unknown[] } | undefined {
  const parts = entry?.model?.[0]?.content;
  if (
    inputAuthor(entry)?.kind !== "person" ||
    drawnInput(entry) !== undefined ||
    !Array.isArray(parts)
  )
    return undefined;
  const own: readonly any[] = saidParts(parts, entry);
  if (own.length !== 1 || own[0]?.type !== "text") return undefined;
  // The first part is Pi Roam's own line with the sender's name.
  const rest = parts.slice(1);
  // A prompt template took the place of what they typed: a slice's own patch (0186) keeps that beside it.
  const before = entry.data?.typed;
  return typeof before === "string"
    ? { typed: before, rest }
    : {
        typed: String(own[0].text),
        rest: rest.filter((one) => one !== own[0]),
      };
}
