// What the notes say about the chat they came from: its name and its id, as two lines of the commit
// (Distill-Chat, Distill-Chat-Id). napkin land writes them, from NAPKIN_DISTILL_CHAT and NAPKIN_DISTILL_CHAT_ID;
// every host of the distill takes the name from here. Docs shows it beside the text.
//
// A commit stays when a note is corrected, so a name that looks like it holds a secret isn't used. A chat without a
// name gives its id alone: its first words can say anything ("the wifi password is ..."), and no check finds it all.
import { titleHoldsSecret } from "../../extensions/steering/note-rules.ts";

/** One line, no path sign, nothing that starts like an option, and "" when nothing is left or it may be a secret. */
function plainName(name: string, max: number): string {
  const plain = name
    .replace(/[^\p{L}\p{N} .,:()_-]+/gu, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/^[\s-]+|\s+$/g, "")
    .slice(0, max)
    .trimEnd();
  return titleHoldsSecret(name) || titleHoldsSecret(plain) ? "" : plain;
}

/** From here on a name holds a path of this machine or a web address, in the usual spellings. A path can have spaces, so where it ends is unknown. */
const PLACE =
  /(?:^|[^\p{L}\p{N}])(?:~|\$[a-z_]\w*\/|www\.|\/|\\\\|[a-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/)[^\s].*$/isu;

/** The name a chat was given, as a reader may see it: up to a path or a web address, without mail addresses; else "". */
export function chatName(name: string | undefined, max = 60): string {
  const own = name ?? "";
  if (titleHoldsSecret(own)) return "";
  return plainName(
    own
      .slice(0, 500)
      .replace(PLACE, "")
      .replace(/\S*@\S*/g, " "),
    max,
  );
}
