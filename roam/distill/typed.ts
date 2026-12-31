// WHAT A PERSON TYPED of a message. Pi Roam puts more into it: who sent it, what people wrote to each other since, and
// the text of each file, skill or other thing they mentioned. It keeps where their own part is (saidParts), by position.
// That they typed that part themselves, only the build can say: `data.typed`, a slice's own patch (0186), set when no
// template, button or page wrote any of it. A build without it says nothing, and nothing counts as typed.
import {
  drawnInput,
  inputAuthor,
  saidParts,
} from "@earendil-works/pi-roam/v1/harness";

/** Undefined without that mark, for what a plugin sent in their name (a widget, review comments), and for any other shape. */
export function typed(
  entry: any,
): { typed: string; rest: readonly unknown[] } | undefined {
  const parts = entry?.model?.[0]?.content;
  if (
    entry?.data?.typed !== true ||
    inputAuthor(entry)?.kind !== "person" ||
    drawnInput(entry) !== undefined ||
    !Array.isArray(parts)
  )
    return undefined;
  const own: readonly any[] = saidParts(parts, entry);
  if (own.length !== 1 || own[0]?.type !== "text") return undefined;
  // The first part is Pi Roam's own line with the sender's name.
  return {
    typed: String(own[0].text),
    rest: parts.slice(1).filter((one) => one !== own[0]),
  };
}
