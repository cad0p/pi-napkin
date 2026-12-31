// A change of a note that chats start with waits for the owner's yes (shared/distill/waiting.ts says what becomes of it): of
// NAPKIN.md and of the folders' notes. Later chats follow them, so a distill proposes and the owner decides; the other notes are
// saved as before.
//
// Two stored tasks, so nothing is lost or done twice through a restart:
//   propose   made in the commit that ends the distill's run. It reads the note as it is now and hands the change to the app,
//             which keeps the one waiting change of each note and has it asked.
//   write     made by the app after the yes, once per question. It lands exactly the text that was approved, on exactly the note
//             that text was a change of; when that note was written meanwhile, it writes nothing and proposes anew.
import { MAIN_NOTE } from "../extensions/steering/note-rules.ts";
import {
  bothOf,
  landOps,
  moved,
  plainEnds,
} from "../shared/distill/waiting.ts";

type Any = any;

/** `to`: what a run made out of the note that said `was`. `note`: its path in the vault; without it NAPKIN.md. */
export type Proposal = {
  readonly vault: string;
  readonly note?: string;
  readonly run: string;
  readonly was: string;
  readonly to: string;
};
/** Nothing new: the app only hears what the note says now, so that its card shows the change against that. */
export type Look = {
  readonly vault: string;
  readonly note?: string;
  readonly look: true;
};
/** `id`: the question's. `text`: what the owner approved, a change of the note that says `now`. */
export type Approved = {
  readonly id: string;
  /** The one `vault` is on. */
  readonly machine: string;
  readonly vault: string;
  readonly note?: string;
  readonly now: string;
  readonly text: string;
};
/** "here": it waits, and the app has said so in this chat. "no": nothing of it waits, as they said no to it before. */
export type Waits = "here" | "no";

export type Asks = {
  /** Asked again with the same run it comes to the same answer. Throws when nobody can be asked now. */
  propose(
    change: {
      readonly machine: string;
      readonly vault: string;
      readonly note: string;
      readonly run: string;
      readonly now: string;
      readonly to: string;
    },
    chat: unknown,
    context: Any,
  ): Promise<Waits>;
};

type Host = {
  readonly name: string;
  readonly asks: Asks;
  read(env: Any, file: string, context: Any): Promise<string>;
  land(
    env: Any,
    vault: string,
    chat: unknown,
    /** Without ops only what else changed is saved, and what GitHub has comes in; of a note in conflict both texts stay. */
    what: { readonly run: string; readonly ops: string } | undefined,
    context: Any,
  ): Promise<{ readonly [field: string]: string }>;
  tell(
    tx: Any,
    chat: Any,
    runtime: Any,
    about: string,
    line: Any,
  ): Promise<unknown>;
  log(message: string): void;
};

const DONE = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
/** After a try that failed: 1, 2, 4 and then every 30 minutes, until it is done: a change the owner said nothing about isn't dropped. */
const againMs = (tries: number): number => Math.min(30, 2 ** tries) * 60_000;
const idOf = (env: Any): string => String(env.id ?? "");
const said = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function mainNoteTasks(host: Host) {
  const noteOf = ({ note = MAIN_NOTE }: { readonly note?: string }): string =>
    note;
  const abort = (_task: Any, runtime: Any, context: Any) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    );
  /** One try; what it throws is written down once per task, and it is tried again. */
  const trying =
    (what: string, run: (task: Any, runtime: Any, context: Any) => Any) =>
    async (task: Any, runtime: Any, context: Any) => {
      try {
        return await run(task, runtime, context);
      } catch (error) {
        if (runtime.signal?.aborted === true) throw error;
        const { tries, ...more } = task.state.checkpoint;
        if (tries === 0)
          host.log(
            "notes: chat " +
              String(runtime.conversationId) +
              ": " +
              noteOf(task.input) +
              " " +
              what +
              ": " +
              said(error),
          );
        return runtime.commit(
          () => ({
            status: "sleeping",
            until: runtime.now() + againMs(tries),
            checkpoint: { ...more, tries: tries + 1 },
          }),
          context,
        );
      }
    };
  const machine = async (runtime: Any, context: Any) => {
    const env = await runtime.env(context);
    if (env === undefined) throw new Error("the machine is not there");
    return env;
  };

  const Propose: Any = {
    definition: {
      name: host.name + ":propose",
      version: 1,
      initial: () => ({ phase: "propose", tries: 0 }),
      phases: {
        propose: trying("not asked for yet", async (task, runtime, context) => {
          const { vault } = task.input as Proposal | Look;
          const note = noteOf(task.input);
          const env = await machine(runtime, context);
          const now = plainEnds(
            await host.read(env, vault + "/" + note, context),
          );
          const id = runtime.conversationId;
          if ("look" in task.input) {
            const run = "look-" + String(runtime.taskId);
            await host.asks.propose(
              { machine: idOf(env), vault, note, run, now, to: now },
              id,
              context,
            );
            return runtime.commit(() => DONE, context);
          }
          const { run, was, to } = task.input as Proposal;
          const wanted = bothOf(plainEnds(was), now, plainEnds(to));
          if (wanted !== now)
            await host.asks.propose(
              { machine: idOf(env), vault, note, run, now, to: wanted },
              id,
              context,
            );
          return runtime.commit(() => DONE, context);
        }),
      },
      abort,
    },
  };
  const propose = (tx: Any, id: unknown, input: Proposal | Look) =>
    tx.createTask(Propose, input, {
      ownership: { kind: "conversation" },
      conversationId: id,
      background: true,
    });

  const Write: Any = {
    definition: {
      name: host.name + ":write",
      version: 1,
      initial: () => ({ phase: "write", tries: 0 }),
      phases: {
        write: trying("not saved yet", async (task, runtime, context) => {
          const {
            id: question,
            machine: where,
            vault,
            now,
            text,
          } = task.input as Approved;
          const note = noteOf(task.input);
          const file = vault + "/" + note;
          const env = await machine(runtime, context);
          // The chat was moved to another machine since: the note is on that one, and may be only there.
          if (idOf(env) !== where)
            throw new Error("the chat is on another machine now");
          const id = runtime.conversationId;
          const chat = await runtime.conversation(id, context);
          const run =
            "yes-" + question.replace(/[^A-Za-z0-9-]+/g, "").slice(-60);
          const land = (what?: { run: string; ops: string }) =>
            host.land(env, vault, id, what, context);
          const saved = (got: { readonly [field: string]: string }) =>
            runtime.commit(async (tx: Any) => {
              await host.tell(tx, chat, runtime, "saved", {
                paths: [note],
                starts: [note],
                sha: String(got.sha ?? ""),
                where: String(got.where ?? "github"),
                root: String(got.root ?? ""),
                summary: "",
              });
              return DONE;
            }, context);
          const raw = await host.read(env, file, context);
          let is = plainEnds(raw);
          // A landing of this task whose answer was lost, or somebody wrote the same.
          if (is === text) return saved({});
          if (is === now) {
            const ops = JSON.stringify({
              version: 1,
              summary: "a change of " + note + " its owner approved",
              ops: landOps(raw, text, note),
            });
            let got = await land({ run, ops });
            // Some note has other lines on GitHub in the same place: they are the owner's as well, so both stay.
            if (got.outcome === "merge") {
              await land();
              got = await land({ run, ops });
            }
            if (got.outcome === "landed") return saved(got);
            if (got.outcome !== "ops")
              throw new Error(String(got.say ?? got.outcome));
            // It doesn't fit the note as GitHub has it: that one comes in first.
            await land();
            is = plainEnds(await host.read(env, file, context));
            if (is === now) throw new Error(String(got.say));
          }
          // Written by somebody meanwhile: what the owner approved was a change of another text.
          const left = moved({ now, text }, is);
          await runtime.commit(async (tx: Any) => {
            await host.tell(tx, chat, runtime, "moved", {
              said:
                note +
                " was written by somebody else after your yes, so nothing was written over it. " +
                (left === undefined
                  ? "Nothing is left of the change."
                  : "What is left of the change is asked again."),
            });
            if (left !== undefined)
              await propose(tx, id, {
                vault,
                note,
                run,
                was: is,
                to: left.text,
              });
            return DONE;
          }, context);
        }),
      },
      abort,
    },
  };
  /** One landing for each question, however often the app says that it was approved. */
  const approved = async (tx: Any, id: unknown, input: Approved) => {
    for (const status of [
      "pending",
      "running",
      "sleeping",
      "waiting",
      "terminal",
    ])
      for (const one of (
        await tx.scanTasks(
          { conversationId: id, kind: Write.definition.name, status },
          100,
        )
      ).items)
        if (one.input?.id === input.id) return false;
    await tx.createTask(Write, input, {
      ownership: { kind: "conversation" },
      conversationId: id,
      background: true,
    });
    return true;
  };
  /** Asked for by a card that is opened; one look at a note at a time. */
  const look = async (
    tx: Any,
    id: unknown,
    vault: string,
    note: string = MAIN_NOTE,
  ) => {
    for (const status of ["pending", "running"])
      for (const one of (
        await tx.scanTasks(
          { conversationId: id, kind: Propose.definition.name, status },
          20,
        )
      ).items)
        if (one.input?.look === true && noteOf(one.input) === note) return;
    await propose(tx, id, { vault, note, look: true });
  };
  return { Propose, Write, propose, approved, look };
}
