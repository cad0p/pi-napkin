// WHO BEGAN A CHAT, read off its entries: Pi Roam writes a message's sender from their sign-in, so it is no word of the
// agent's. The first message counts, also one that people wrote only to each other (it reaches the agent with the next
// one). A chat that was branched off began twice: where it came from, and with the first message after the branch.
import { drawnInput, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { ChatEntry } from "@earendil-works/pi-roam/v1/sessions";

const PAGE = 50;

/** Who sent this entry: their id, "" when it is no person's (a timer, another chat's agent) or a plugin wrote it in
 *  somebody's name; undefined when it is no message. */
function sender(entry: any): string | undefined {
  const author: any = ChatEntry.is(entry)
    ? (entry.data as { author?: unknown }).author
    : inputAuthor(entry);
  if (author === undefined)
    return entry?.model?.[0]?.role === "user" ? "" : undefined;
  return author.kind === "person" && drawnInput(entry) === undefined
    ? String(author.person)
    : "";
}

/** Everybody who began the chat `id`. Throws when that can't be read. */
export async function beganBy(
  store: any,
  id: unknown,
  context: unknown,
): Promise<ReadonlySet<string>> {
  const all = new Set<string>();
  // It writes nothing. A task's commit answers nothing either, so what was found is kept out here.
  await store.commit(async (tx: any) => {
    all.clear();
    let one: unknown = id;
    let upTo: { maxEntryId?: unknown } = {};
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
          .find((who: string | undefined) => who !== undefined);
        if (first !== undefined) all.add(first);
        if (first !== undefined || page.next === undefined) break;
        page = await tx.scanEntries(query, PAGE, page.next);
      }
      one = parent?.conversationId;
      upTo = parent === undefined ? {} : { maxEntryId: parent.at };
    }
    return undefined;
  }, context);
  if (all.size === 0) throw new Error("it has no message");
  return all;
}
