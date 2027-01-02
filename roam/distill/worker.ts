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
import { DistillControl, DistillState, NotesKind } from "./contract.ts";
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

/** The run's own task (durable/distill.ts: app.name + ":distill"), the one a save is made by. */
const DISTILL_TASK = "pc.distill:distill";
/** The line a run leaves in the chat when it saved, or when it couldn't (durable/distill.ts, `tell`). */
const DISTILL_SAVED = "pc.distill:saved";
/** How many entries back the newest state line is looked for: a chat writes many entries between two saves, and a run
 *  that saves nothing writes a line of its own. */
const LAST_PAGE = 200;
/** A task the scheduler has awake: what it can be doing now. One that sleeps waits for the chat to be quiet or for its
 *  next try, which is not a save under way. */
const AWAKE = new Set(["running", "pending", "waiting", "completing"]);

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
  /** The names of a chat's last saves and the words of its last failure (durable/distill.ts, `kept`). */
  let byKept: ((tx: unknown, chat: unknown) => Promise<unknown>) | undefined;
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
    byKept = (extension as { kept?: typeof byKept }).kept;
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
  // WHAT ANYBODY WHO MAY READ THE CHAT IS TOLD OF ITS NOTES: that a save runs now, when the last one saved, or that it
  // couldn't — STATE ONLY. A guest of a shared chat reads the chat, and the notes a save would name stand in the owner's
  // vault, so no name, path or link is answered to anybody but the owner (`saved`, gated on this side through the notes
  // thing: the same question the press asks). The state itself is the page's line under the message box (web.tsx).
  host.serve(
    DistillState,
    ({ conversation }, principal, _admitted, self) => {
      const harness = self.registry(SessionHarness);
      const worked = self.registry(WorkerRuntime);
      /** The session's own store, asked at the call that needs it: a chat that is still starting has none yet. */
      const store = () => {
        const open = harness.value;
        if (open === undefined || open.durable === undefined)
          throw new Error("The chat is still starting. Try again in a moment.");
        return open.durable;
      };
      const chatOf = async (ctx: any) => {
        const chat = await store().conversation(
          conversationId(conversation),
          ctx,
        );
        if (chat === undefined) throw new Error("This chat is gone.");
        return chat;
      };
      return {
        said: async (_args: unknown, ctx: any) => {
          const chat = await chatOf(ctx);
          const durable = store();
          // A run of its own, awake, in THIS conversation: another chat's save is not this chat's news.
          const runs = (await durable.inspect(ctx)).tasks.some(
            (one: any) =>
              one.record.kind === DISTILL_TASK &&
              one.record.conversationId === chat.id &&
              AWAKE.has(one.state.kind),
          );
          // The newest STATE line of a save: one that carries when it was. A run's own sentence ("Distill already
          // running.") and an approved change of NAPKIN.md say nothing of a save's time and are passed over.
          const last = await durable.commit(async (tx: any) => {
            const page = await tx.scanEntries(
              { conversationId: chat.id, order: "descending" },
              LAST_PAGE,
            );
            return (
              page.items.find(
                (one: any) =>
                  one?.kind === DISTILL_SAVED &&
                  typeof one?.data?.at === "number" &&
                  // A line that only says something ("Distill already running.", a note that moved) carries `said`: it
                  // is no save of its own to time.
                  one?.data?.said === undefined,
              ) ?? undefined
            );
          }, ctx);
          const data = (last?.data ?? {}) as Record<string, unknown>;
          return {
            runs,
            ...(typeof data.at === "number" ? { at: data.at } : {}),
            ...(data.failed === true || typeof data.failed === "string"
              ? { failed: true }
              : {}),
          };
        },
        saved: async (_args: unknown, ctx: any) => {
          // THE NAMES ARE THE OWNER'S, and the question is about the PERSON who asks, not about the chat: `inPress` asks
          // as the chat's own worker (whose `mayUse` is always yes), so it would answer a guest who reads the chat as well
          // as the owner. Asked of the notes thing, Pi Roam's own answer to "is this person the owner of this Pi Roam".
          const who =
            principal.kind === "person" ? String(principal.person) : "";
          if (byKept === undefined || who === "")
            return { recent: [] as never[] };
          const asking = inPress(worked.value.host, ctx);
          // A throw is an ERROR on purpose: the owner isn't told yet (a chat still starting has no notes thing in hand),
          // and the page asks again rather than keeping an empty answer for good. Only a real "not the owner" is empty.
          if ((await isOwner(who, asking)) !== true)
            return { recent: [] as never[] };
          const chat = await chatOf(ctx);
          const kept = await store().commit(
            (tx: any) => byKept?.(tx, chat) ?? { recent: [], words: undefined },
            ctx,
          );
          const answer = (kept ?? {}) as {
            recent?: unknown[];
            words?: { at: number; words: string }[];
          };
          return {
            recent: (answer.recent ?? []) as never[],
            ...(answer.words === undefined ? {} : { words: answer.words }),
          };
        },
      };
    },
    { admit: admitBySessionAccess(DistillState) },
  );
});
