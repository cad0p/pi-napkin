// Distill in Pi Roam: what durable/distill.ts asks of an app, spelled for this one. The fork is the
// subagent engine's (@cad0p/pi-subagents-tintinweb, pc.subagents), so a chat lists it with its helpers.
//
// ONLY IN THE OWNER'S CHATS (contract.ts). The notes are the vault's and a piercloud's members share one home folder,
// so a member's chat that distilled would write into the owner's notes with nobody pressing: the CLI's automatic
// distill is ON in a chat until somebody turns it off. Every path that could start a run is therefore asked first: the
// two hooks that arm a run, and the two commands a person presses. A run under way asks again before it reads the chat
// and before it saves (durable/distill.ts, others), as in bb. Asked of Pi Roam, never of a word in a frame.
//
// A CHAT A MEMBER BEGAN in a project of the owner's isn't the owner's (began.ts): it stays out for good, also after the
// owner writes in it. So does a chat that a timer or another chat's agent began, which may be a member's, once it ran
// while other people are in this Pi Roam. While that can't be read nothing is saved either. The journal says each once.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
  admitBySessionAccess,
  chord,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
  getThingWith,
  HarnessPlugins,
  SessionHarness,
  SessionSettings,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { mainNoteDoor } from "./asks.ts";
import { beganBy } from "./began.ts";
import { DistillControl, NotesKind } from "./contract.ts";
import { distill } from "./distill.js";
import { distillPlugin, PATCHED } from "./plugin.ts";
import { typed } from "./typed.ts";

const env = (name: string): string => process.env[name] ?? "";

/** Said to the person who presses it in a chat that is not the owner's. Plain, and true of what happened: nothing. */
const NOT_THE_NOTES =
  "This chat is not the owner's, and the notes are theirs, so nothing was saved.";

/** The same in a chat the owner can press it in, because it is in a place of theirs. */
const NOT_BEGUN =
  "The owner didn't begin this chat, or that can't be read just now, so nothing was saved.";

/** The extension's own shape, as much of it as the gate below reads: hooks whose handlers schedule tasks. */
type Hooked = {
  hooks?: readonly {
    handlers?: Record<string, (...args: any[]) => unknown>;
  }[];
  [key: string]: unknown;
};

/** DROPS WHAT A CHAT THAT DOES NOT HAVE THE NOTES WOULD START. A hook that answers undefined schedules nothing, so no
 *  arm, no fork and no land ever run there; a hook of the owner's chat is called exactly as it was and stays sync. */
function ownerOnlyHooks(extension: Hooked, may: () => boolean): Hooked {
  return {
    ...extension,
    hooks: (extension.hooks ?? []).map((hook) => ({
      ...hook,
      handlers: Object.fromEntries(
        Object.entries(hook.handlers ?? {}).map(([name, run]) => [
          name,
          (...args: unknown[]) => (may() ? run(...args) : undefined),
        ]),
      ),
    })),
  };
}

export default defineFacet((host, worker) => {
  /** The notes as this chat has them, or none. Pi Roam says so again whenever that changes, and refuses it anyway. */
  let held: string | undefined;
  thingHarness(worker, NotesKind, (things) => {
    const one = things.at(-1);
    held = one === undefined ? undefined : String(one.thing);
    return {};
  });
  /** Asks the thing as this chat's worker: refused in a chat it does not come down to. A press comes with a context of
   *  its own, which doesn't carry the worker. */
  type Asking = <T>(ask: (ctx: any) => Promise<T>) => Promise<T>;
  const inTask =
    (context: unknown): Asking =>
    (ask) =>
      chord(ask, context as never);
  const inPress =
    (host: { root: any }, ctx: unknown): Asking =>
    (ask) =>
      host.root(ask, ctx);
  const notes = (ctx: any) =>
    getThingWith(NotesKind, held as never, "use", ctx);
  const may = async (asking: Asking): Promise<boolean> => {
    if (!holding()) return false;
    try {
      return await asking(async (ctx) => (await notes(ctx)).mayUse({}, ctx));
    } catch (error) {
      console.log("pc.distill: the notes can't be asked for: " + String(error));
      return false;
    }
  };
  /** Whether `person` is the owner, or with nobody named: whether the owner is alone here. Throws when that can't be read. */
  const isOwner = (person: string, asking: Asking): Promise<boolean> =>
    asking(async (ctx) =>
      (await notes(ctx)).isOwner(person === "" ? {} : { person }, ctx),
    );
  /** What the journal was told already: once per chat and reason. */
  const told = new Set<string>();
  /** Why this chat isn't the owner's, or undefined when it is. */
  const notTheirs = async (
    conversation: unknown,
    store: unknown,
    context: unknown,
    asking = inTask(context),
  ): Promise<{ why: string; lasting: boolean } | undefined> => {
    // Not lasting: Pi Roam says it again whenever it changes, and right after a start it may not have said it yet.
    if (!holding())
      return { why: "Pi Roam doesn't give it the notes", lasting: false };
    try {
      for (const { person, sure } of await beganBy(
        store,
        conversation,
        context,
      )) {
        if (person !== "" && !(await isOwner(person, asking)))
          return { why: "a member began it", lasting: true };
        // For good: once those people are gone, nobody can tell any more whose agent it was.
        if (!sure && !(await isOwner("", asking)))
          return {
            why: "no person began it by hand, and other people are here",
            lasting: true,
          };
      }
      return undefined;
    } catch (error) {
      const why = "who began it can't be read: " + String(error);
      const line = "notes: chat " + String(conversation) + " not saved: " + why;
      if (!told.has(line)) console.log("pc.distill: " + line);
      told.add(line);
      return { why, lasting: false };
    }
  };
  /** The same question, asked where nothing can be awaited (a hook's handler, which must answer now). */
  const holding = () => held !== undefined;
  /** The commands by hand, over the extension the harness was given. */
  let byHand:
    | Record<
        "run" | "auto",
        (
          tx: unknown,
          chat: unknown,
          typed: string,
          by: string,
        ) => Promise<boolean>
      >
    | undefined;
  contribute(host, distillPlugin.id("task"), (self) => {
    const harness = self.registry(SessionHarness);
    const settings = self.registry(SessionSettings);
    const session = String(self.registry(WorkerRuntime).value.session);
    const docs =
      env("PC_VAULT_DIR") || (env("PC_PERSON_HOME") || env("HOME")) + "/docs";
    const extension = distill({
      name: "pc.distill",
      vaultPath: docs,
      land: () => [
        env("PC_DISTILL_LAND") || "/usr/local/lib/pc-distill/pc-distill-land",
        "--docs",
        docs,
      ],
      // What tells a chat its notes (roam/context/worker.ts): it knows which one is the chat's own folder's.
      notes: () => [
        env("PC_NAPKIN_CONTEXT") ||
          "/usr/local/lib/pc-distill/pc-napkin-context",
        "--docs",
        docs,
      ],
      quietMs: Number(env("PC_NOTES_QUIET_MS")) || undefined,
      person: (entry: any) => entry?.data?.author?.kind === "person",
      typed,
      others: notTheirs,
      chat: () => {
        const here = harness.value?.objects?.here as
          | { info?: { value?: { name?: string } } }
          | undefined;
        return { name: String(here?.info?.value?.name ?? ""), id: session };
      },
      // For a build that makes the copy of the chat itself (roam/plain/fork.ts); the subagent engine's asks nothing here.
      session: () => ({ harness: harness.value, settings: settings.value }),
      owner: (person: string, context: unknown) =>
        isOwner(person, inTask(context)),
      ...(PATCHED
        ? {
            asks: {
              propose: (change, conversation, context) => {
                const { propose } = mainNoteDoor();
                if (propose === undefined)
                  throw new Error("nobody can be asked for it yet");
                return propose(change, conversation, context);
              },
            },
          }
        : {}),
      log: (message: string) => console.log("pc.distill: " + message),
    });
    byHand = extension.byHand;
    // Asked for from outside a run: the store may still be opening then, and the caller comes again.
    const store = () => {
      const open = harness.value?.durable;
      if (open === undefined) throw new Error("the chat is still starting");
      return open;
    };
    Object.assign(mainNoteDoor(), {
      approved: (conversation, yes, context) =>
        store().commit(
          (tx: any) => extension.approved?.(tx, conversation, yes) ?? false,
          context,
        ),
      look: (conversation, vault, context) =>
        store().commit(
          (tx: any) => extension.look?.(tx, conversation, vault),
          context,
        ),
    } satisfies ReturnType<typeof mainNoteDoor>);
    self.contribute(HarnessPlugins, [
      ownerOnlyHooks(extension as never, holding) as never,
      // Never behind that question: the limits of a copy hold in every chat.
      ...((extension as { also?: readonly never[] }).also ?? []),
    ]);
  });
  host.serve(
    DistillControl,
    ({ conversation }, principal, _admitted, self) => {
      const by = principal.kind === "person" ? String(principal.person) : "";
      const harness = self.registry(SessionHarness);
      const worked = self.registry(WorkerRuntime);
      const ask = async (what: "run" | "auto", typed: string, ctx: any) => {
        // The notes are the owner's, and this chat is not theirs: the press is refused in words, and nothing is started.
        const asking = inPress(worked.value.host, ctx);
        if (!(await may(asking))) throw new Error(NOT_THE_NOTES);
        const open = harness.value;
        if (open === undefined || byHand === undefined)
          throw new Error("The chat is still starting. Try again in a moment.");
        const chat = await open.durable.conversation(
          conversationId(conversation),
          ctx,
        );
        if (chat === undefined) throw new Error("This chat is gone.");
        if ((await notTheirs(chat.id, open.durable, ctx, asking)) !== undefined)
          throw new Error(NOT_BEGUN);
        const act = byHand[what];
        return open.durable.commit((tx) => act(tx, chat, typed, by), ctx);
      };
      return {
        run: async (_args, ctx) => ({ started: await ask("run", "", ctx) }),
        auto: async ({ to }, ctx) => ({ on: await ask("auto", to, ctx) }),
      };
    },
    { admit: admitBySessionAccess(DistillControl) },
  );
});
