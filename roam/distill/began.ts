// WHO BEGAN A CHAT, read off its entries: Pi Roam writes a message's sender from their sign-in, so it is no word of the
// agent's. The first message counts, also one that people wrote only to each other (it reaches the agent with the next
// one). A chat that was branched off began twice: where it came from, and with the first message after the branch.
import { drawnInput, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";

const PAGE = 50;

/** `person` is "" when no person sent it (a timer, another chat's agent). `sure`: they sent it themselves; a plugin can
 *  also write in the name of whoever pressed something in it. */
export type Sender = { person: string; sure: boolean };

/** Who sent this entry; undefined when it is no message. */
function sender(entry: any): Sender | undefined {
  const author: any = ChatEntry.is(entry)
    ? (entry.data as { author?: unknown }).author
    : inputAuthor(entry);
  if (author === undefined)
    return entry?.model?.[0]?.role === "user"
      ? { person: "", sure: false }
      : undefined;
  return author.kind === "person"
    ? {
        person: String(author.person),
        sure: drawnInput(entry) === undefined,
      }
    : { person: "", sure: false };
}

/** Everybody who began the chat `id`. Throws when that can't be read. */
export async function beganBy(
  store: any,
  id: unknown,
  context: unknown,
): Promise<readonly Sender[]> {
  const all: Sender[] = [];
  // It writes nothing. A task's commit answers nothing either, so what was found is kept out here.
  await store.commit(async (tx: any) => {
    all.length = 0;
    let one: unknown = id;
    let upTo: { maxEntryId?: number } = {};
    while (one !== undefined) {
      const chat = await tx.conversation(one);
      if (chat === undefined) throw new Error("the chat is not there");
      const { parent } = chat;
      const query = {
        conversationId: one,
        order: "ascending",
        ...(parent === undefined ? {} : { minEntryId: Number(parent.at) + 1 }),
        ...upTo,
      };
      let page = await tx.scanEntries(query, PAGE);
      for (;;) {
        const first = page.items
          .map(sender)
          .find((who: Sender | undefined) => who !== undefined);
        if (first !== undefined) all.push(first);
        if (first !== undefined || page.next === undefined) break;
        page = await tx.scanEntries(query, PAGE, page.next);
      }
      one = parent?.conversationId;
      // A branch of a branch may stand on an entry its parent had from further up.
      if (parent !== undefined)
        upTo = {
          maxEntryId: Math.min(
            Number(parent.at),
            upTo.maxEntryId ?? Number.POSITIVE_INFINITY,
          ),
        };
    }
    return undefined;
  }, context);
  if (all.length === 0) throw new Error("it has no message");
  return all;
}
