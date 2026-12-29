// What the notes say about the chat they came from: its name and its id, as two lines of the commit
// (Distill-Chat, Distill-Chat-Id). napkin land writes them, from NAPKIN_DISTILL_CHAT and NAPKIN_DISTILL_CHAT_ID;
// every host of the distill takes the name from here. Docs shows it beside the text.
//
// A commit stays when a note is corrected, so a name that looks like it holds a secret isn't used, and the first
// words of a nameless chat leave out every word with a path in it.
import { titleHoldsSecret } from "../../extensions/steering/note-rules.ts";

const NAME_MAX = 60;
const FIRST_WORDS = 8;

/** One line, no path sign, nothing that starts like an option, and "" when nothing is left or it may be a secret. */
export function plainName(name: string, max = 80): string {
  const plain = name
    .replace(/[^\p{L}\p{N} .,:()_-]+/gu, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/^[\s-]+|\s+$/g, "")
    .slice(0, max)
    .trimEnd();
  return titleHoldsSecret(name) || titleHoldsSecret(plain) ? "" : plain;
}

/** The chat's name for a reader: its own, else the first words a person wrote in it, else "". */
export function chatName(
  name: string | undefined,
  firstMessage?: string,
): string {
  const own = plainName(name ?? "", NAME_MAX);
  if (own !== "") return own;
  const words = (firstMessage ?? "")
    .slice(0, 2000)
    .split(/\s+/)
    .filter((word) => word !== "" && !/[/\\~@]/.test(word));
  const said = words.slice(0, FIRST_WORDS).join(" ");
  // The whole message is asked too: "the password is" may stand just behind the words that are shown.
  return titleHoldsSecret(words.slice(0, FIRST_WORDS * 3).join(" "))
    ? ""
    : plainName(said, NAME_MAX);
}
