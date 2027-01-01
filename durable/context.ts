// The vault where a chat is a conversation in a pi-durable store (Pi Roam, bb): kb_search, kb_read, kb_outline, the
// vault's overview as a message, and one sentence in the system prompt.
//
// ALL OF IT IS THE CLI'S EXTENSION (extensions/napkin-context), run once per call where the chat's tools run
// (context-tool.mjs): this file only spells its answers as pi-durable takes them, so a chat reads what a pi session does.
//
// THE OVERVIEW IS A MESSAGE, ONCE PER CHAT: in the system prompt it would change with the vault, and the provider would
// read the whole chat again. A fork keeps the copy of its chat, if it has one.
//
// NOTHING OF THIS REACHES THE MODEL IN THE MIDDLE OF A TASK. A write into a chat at work is placed behind the next round of
// tools, where it reads as the person's newest word, and a model has dropped its task for it. What the first request took
// along stands in front of the person's first words in every request of that run; what comes later waits for the chat to
// be idle, so the model has it from the person's next message on. (The CLI places a late overview after the turn.)
//
// WITHOUT A VAULT the model is told nothing: the tools say it when they are called.
//
// THE FOLDERS' NOTES ARE IN THE FIRST REQUEST, as in the CLI. An app may make a chat together with its first message, and
// what is written into a chat at work lands behind the answer: the first request waits for them and takes them along,
// and a second entry moves them in front of the person's first words in every request that reads the chat after that.
// Without it a copy's first request began with the person's words where the chat's began with the notes, and the provider
// read the whole prompt again (roam-memory-c, the reader of #6638).
//
// AFTER A REWIND the chat gets what has changed in the vault since what it still shows, right behind the rewind's summary
// (rewound). Nothing in front of the summary is touched, so the provider's cache still fits it.
//
// PLAIN OBJECTS, NO PACKAGE IMPORTS: Pi Roam's worker and bb's durable half load the same built file
// (scripts/build-context.mjs), and the half has no node_modules to import from.
import { isOurs, refresh } from "../extensions/shared/context-refresh.ts";
import { lateEntry } from "../extensions/shared/late-context.ts";

type Any = any;

/** What an app brings: everything the two harnesses do not spell the same. */
export type App = {
  /** The prefix of this app's names ("pc.napkin"). */
  readonly name: string;
  /** The command that runs context-tool.mjs in a chat's environment; the request is added as its last argument. */
  command(): readonly string[];
  /** The tools as the extension declares them; the build asks it. */
  readonly tools: readonly {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  }[];
  /** A commit of the host's own, to start the task that brings the overview; undefined while the store isn't open. */
  commit(
    change: (tx: Any) => Promise<unknown>,
    context: Any,
  ): Promise<unknown> | undefined;
  /** A chat from outside its tasks, and the environment its tools run in; an app whose chats never go back leaves it out. */
  chat?(
    id: unknown,
    context: Any,
  ): Promise<{ readonly env: Any; readonly conversation: Any } | undefined>;
  log(message: string): void;
  /** Said instead of ELSEWHERE_LINE; such a chat's requests then go without the sentence, and that is no failure. */
  readonly elsewhere?: string;
  /** Where the app draws no entry of a plugin (bb): says the line itself. */
  told?(conversation: unknown, line: string): void;
};

/** What a chat says when its notes don't come. The reason is the log's, and in Pi Roam the line's title. */
export const FAILED_LINE =
  "Your notes could not be read when this chat started. It is tried again by itself.";

/** The same for a chat on another machine: no later try can bring its notes, so none is promised. */
export const ELSEWHERE_LINE =
  "The program that reads the notes isn't on the machine this chat runs on. A chat on the piercloud itself has it.";

const DONE = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
// The time limits of env.exec are SECONDS.
const OVERVIEW_S = 330;
const CALL_S = 180;
/** How long a chat is looked at for the entry that carries its notes, a second apart, after its run went idle. */
const FOLD_TRIES = 5;
/** A request of the chat waits for its sentence no longer than this. */
const PROMPT_S = 10;
/** The hooks around a request belong to this task of pi-durable. */
const GENERATION = "pi.generation";
/** The first request, and a rewind, wait so much longer for the overview: what the CLI's rewind waits for it (REWIND_OVERVIEW_MS). */
const OVERVIEW_WAIT_MS = 2000;
/** So many chats' first messages are kept until the chat holds them in front of its first words. */
const FIRST_KEPT = 500;
/** How long a kept overview is looked at again. Napkin answers from its cache at once when the vault did not change in
 * between; a vault that did change is rebuilt on this ask, which is 6 to 15 s of CPU on a vault of 64,000 files (pier,
 * 2027-01-01: 14.8 s, 14.5 s, 8.5 s, 5.8 s from the entries of its own chats). Ten minutes is therefore long enough not
 * to rebuild a big vault all day, and short enough that a chat opened after a change rarely waits for one. */
const KEEP_MS = 10 * 60_000;
/** A chat the keeper of a vault still works for: one that asked for something within this long. */
const USED_MS = 60 * 60_000;
/** When each chat last asked for its notes, the overview, or a tool: a keeper stops for a chat nobody uses. */
const used = new Map<string, number>();
/** The vaults this process keeps the overview of ready, one keeper each. */
const keeping = new Set<string>();
/** After so many entries of a chat's own, what its first request took along is in it, or never comes. */
const OWN_LOOKED_AT = 300;
/** When a failed overview is tried again: after a slice's start, a full disk or a vault that is being cloned. */
const RETRY_MS = [1, 5, 15, 60].map((minutes) => minutes * 60_000);

/** The line that says what went wrong. A crashed node ends with its stack and its version, which name nothing. */
export function errorLine(stderr: string): string | undefined {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/^Node\.js v\d/.test(line));
  return lines.findLast((line) => /^\w*Error\b.*: /.test(line)) ?? lines.at(-1);
}

/** What goes in front of a new chat's first words, on its way there. */
type First = {
  /** Resolved when the texts are there, or won't be. */
  readonly notes: Promise<void>;
  readonly overview: Promise<void>;
  /** The two texts, while the first request can still take them along. */
  readonly given: Record<Op, readonly Any[]>;
  /** Whether the first request takes it along, or did; "came" says that nothing more is coming. */
  give(op: Op, model: readonly Any[], answered: boolean): boolean;
  came(op: Op): void;
  /** What the first request took along; from then on each request of the chat has these in front. */
  taken?: readonly Any[];
  /** The commit that says whose texts these are: a copy takes over those of its chat there. */
  ready?: Promise<unknown>;
  /** The chat's own entries hold them in front now, or never will: no request needs to put them there. */
  folded?: boolean;
};
type Op = "notes" | "message";

/** What folding a chat's notes finds: nothing to move, an entry that carries them not in the chat yet, or the edit. */
type Standing =
  | { readonly kind: "done" }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "move";
      /** The entries carrying the notes and the overview, and the entry with the person's first words. */
      readonly carrying: readonly number[];
      readonly person: number;
      readonly notes: readonly Any[];
      readonly said: readonly Any[];
    };

/** Waits for `what`, no longer than `ms` and not past an abort. */
async function within(
  what: Promise<unknown>,
  ms: number,
  context: Any,
): Promise<void> {
  const signal: AbortSignal | undefined = context?.abortSignal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => {};
  await Promise.race([
    what,
    new Promise<void>((resolve) => {
      stop = resolve;
      timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) resolve();
    }),
  ]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", stop);
}

/** One call of the extension; an error's words when it gave no answer. */
export async function ask(
  env: Any,
  command: readonly string[],
  request: object,
  seconds: number,
  context: Any,
  elsewhere?: string,
): Promise<Record<string, Any>> {
  let out = "";
  let err = "";
  const got = await env
    .exec(
      [...command, JSON.stringify(request)],
      {
        timeout: seconds,
        onOutput: (text: string, _context: Any, info: Any) => {
          if (info?.stream === "stderr") err = (err + text).slice(-8000);
          else out += text;
        },
      },
      context,
    )
    .catch((error: unknown) => {
      if (context?.abortSignal?.aborted) throw error;
      return { error };
    });
  try {
    return JSON.parse(out.trim().split("\n").at(-1) ?? "");
  } catch {
    // The vault and its command are on the slice; a chat may run on another machine, over ssh.
    if (
      got?.value?.exitCode === 127 ||
      /ENOENT|not[ _]found/i.test(String(got?.error?.message ?? "")) ||
      (elsewhere !== undefined && err.includes("Cannot find module"))
    ) {
      const line = elsewhere ?? ELSEWHERE_LINE;
      return { error: line, line };
    }
    return {
      error:
        errorLine(err) ||
        String(got?.error?.message ?? "the vault's tools gave no answer"),
    };
  }
}

export function contextExtension(app: App) {
  /**
   * The chat whose task brings its texts, or did. A fork's copy names the chat it comes from, so it has a task of its
   * own, which brings what the fork did not take along. A store refuses another `history` or `fork` for a kind it holds.
   */
  const ByDoc = {
    definition: {
      kind: app.name + ":given",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "current",
      initial: (): { by?: string } => ({}),
      checkpointWhen: () => true,
    },
  };
  /** What the person was told of a notes folder that can't be opened: each line is said once in a store. */
  const ToldDoc = {
    definition: {
      kind: app.name + ":told",
      version: 1,
      scope: "session",
      initial: (): { lines: string[] } => ({ lines: [] }),
      checkpointWhen: () => true,
    },
  };
  const first = new Map<string, First>();
  /** The chats whose task was started, or found, since the app started. */
  const asked = new Set<string>();
  const expectFirst = (id: unknown): First => {
    const key = String(id);
    const known = first.get(key);
    if (known !== undefined) return known;
    const done: Record<Op, () => void> = { notes: () => {}, message: () => {} };
    const given: Record<Op, readonly Any[]> = { notes: [], message: [] };
    const made: First = {
      notes: new Promise((resolve) => {
        done.notes = resolve;
      }),
      overview: new Promise((resolve) => {
        done.message = resolve;
      }),
      given,
      give(op, model, answered) {
        // The first request is under way: what it didn't take along is late.
        if (made.taken !== undefined) return given[op].length > 0;
        if (answered) return false;
        given[op] = model;
        return true;
      },
      came: (op) => done[op](),
    };
    first.set(key, made);
    for (const old of first.keys()) {
      if (first.size <= FIRST_KEPT) break;
      first.delete(old);
      // Its next request asks again, and finds in the entries what it began with.
      asked.delete(old);
    }
    return made;
  };
  /** Whether the chat holds this text (a fork has those of before its point), and whether its first request is long gone. */
  const look = async (op: Op, runtime: Any, context: Any) => {
    let answered = false;
    let cursor: Any;
    do {
      const page = await runtime.entries(
        { order: "ascending" },
        200,
        cursor,
        context,
      );
      // An entry of an older version names no text: it has both.
      for (const { kind, data, model } of page.items) {
        if (kind === app.name + ":overview" && (data?.op ?? op) === op)
          return { holds: true, answered: true };
        answered ||= (model ?? []).some((one: Any) => one.role === "assistant");
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return { holds: false, answered };
  };
  /**
   * The folders' notes, and an overview that came with them, in front of the chat's first words for good. The entries that
   * carry them land behind the first round of tools or the answer (a chat is busy while it works), while the requests of
   * the first run have them in front of what the person wrote: an edit moves them where those requests have them, and
   * leaves the carrying entries themselves out of the context, as the edit holds their text. A copy of the chat, and the
   * chat's own next turns, read the same messages, so the provider's cache still fits them.
   *
   * READS ONLY: the phase that asks it commits the edit it finds, together with the state the task goes to next
   * (pi-durable faults a phase that returns without writing one, and the retry would go with the fault).
   */
  const standing = async (
    runtime: Any,
    context: Any,
    expected: number | undefined,
  ): Promise<Standing> => {
    let person = 0;
    let copy = false;
    const carrying: number[] = [];
    let done = false;
    const notes: Any[] = [];
    let said: readonly Any[] = [];
    let cursor: Any;
    do {
      const page: Any = await runtime.entries(
        { order: "ascending" },
        500,
        cursor,
        context,
      );
      for (const entry of page.items) {
        // A fork's history holds entries of the chat it comes from: an edit of those is no business of this chat's.
        const mine =
          entry.kind === app.name + ":overview" ||
          entry.kind === app.name + ":order";
        if (String(entry.conversationId) !== String(runtime.conversationId)) {
          copy ||=
            !mine &&
            (entry.model ?? []).some((one: Any) => one.role === "user");
          continue;
        }
        if (entry.kind === app.name + ":order" && entry.data?.op === "notes")
          done = true;
        if (
          entry.kind === app.name + ":overview" &&
          // A task of an older version says no number, and its entries no "first": there it is the notes alone.
          (expected === undefined
            ? entry.data?.op === "notes"
            : entry.data?.first === true)
        ) {
          carrying.push(Number(entry.id));
          notes.push(...(entry.model ?? []));
        }
        if (person === 0 && !mine) {
          const word = (entry.model ?? []).find(
            (one: Any) => one.role === "user",
          );
          if (word !== undefined) {
            person = Number(entry.id);
            said = entry.model ?? [];
          }
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    // The first words are those of the chat it was copied from, not this one's to edit: each request puts the texts there.
    if (copy && expected !== undefined && expected > 0)
      return { kind: carrying.length < expected ? "waiting" : "done" };
    // Done, or nothing to move: no words were written yet, or they came after the notes.
    if (done || person === 0) return { kind: "done" };
    // Such an entry is placed when the chat's work allows it, so it may not be in the chat yet.
    if (carrying.length < (expected ?? 1)) return { kind: "waiting" };
    if (carrying.every((id) => id < person)) return { kind: "done" };
    return { kind: "move", carrying, person, notes, said };
  };
  /** One of the two texts: asked for, written into the chat, and tried again when it fails. */
  const phase = (op: Op) => async (task: Any, runtime: Any, context: Any) => {
    const id = runtime.conversationId;
    used.set(String(id), Date.now());
    let got: Record<string, Any> = {};
    let none = false;
    const { holds, answered } = await look(op, runtime, context);
    const coming = first.get(String(id));
    // A copy made before its chat held the text: the same words again, as its requests have them in front already.
    const begun = coming?.taken === undefined ? [] : coming.given[op];
    if (!holds && begun.length > 0)
      got = { messages: begun.map((one) => one.content) };
    else if (!holds) {
      let broken: string | undefined;
      const env = await runtime.env(context).catch((error: unknown) => {
        if (context?.abortSignal?.aborted) throw error;
        broken = String((error as Error)?.message ?? error);
      });
      none = broken === undefined && env === undefined;
      if (broken !== undefined) got = { error: broken };
      else
        got =
          env === undefined
            ? // Nothing failed: such a chat has no tools at all, so nothing is said in it.
              { error: "the chat has no machine yet", line: "" }
            : await ask(
                env,
                app.command(),
                { op },
                op === "notes" ? PROMPT_S : OVERVIEW_S,
                context,
                app.elsewhere,
              );
    }
    const chat = await runtime.conversation(id, context);
    if (got.error !== undefined)
      app.log(op + " of chat " + String(id) + ": " + got.error);
    for (const warning of (got.warnings ?? []) as string[])
      app.log(op + " of chat " + String(id) + ": " + warning);
    const model = ((got.messages ?? []) as string[]).map((content) => ({
      role: "user",
      content,
      timestamp: runtime.now(),
    }));
    // Nothing listed is nothing to say in the chat: a person whose vault is new and empty would read that line in every
    // chat, and a chat with no vault at all says it through its tools. The log keeps it findable.
    if (
      op === "message" &&
      got.error === undefined &&
      model.length === 0 &&
      !holds
    )
      app.log(
        "message of chat " +
          String(id) +
          ": no overview (no vault, or a vault with no folders)",
      );
    // Said once, when the second try failed too: a slice that has just started is ready a minute later.
    const say: string =
      got.error !== undefined && task.state.checkpoint.failed === 1
        ? (got.line ?? FAILED_LINE)
        : "";
    // A task of an older version wrote its notes without a number: its fold moves those alone.
    const old =
      op === "message" && task.state.checkpoint.expected === undefined;
    // An answer means that the first request is gone.
    const early =
      !old && model.length > 0 && (coming?.give(op, model, answered) ?? false);
    coming?.came(op);
    // A late text goes where the pi CLI puts it (extensions/shared/late-context.ts): admitted now, placed by pi-durable
    // at the chat's next boundary — behind the answer's tool results, never between a tool's call and its result — and at
    // the run's final boundary if the run ends first. Nothing waits for the chat to be idle: that wait is what left an
    // overview ready at 14:41:45 in the chat only at 14:42:08, under the whole answer (pier, 2027-01-01, #361).
    // A notes folder that is set and can't be opened: the person's to know, once, and never the model's.
    let tell = "";
    let gone = false;
    const expected = old
      ? {}
      : { expected: (task.state.checkpoint.expected ?? 0) + (early ? 1 : 0) };
    await runtime.commit(async (tx: Any) => {
      if (got.error !== undefined) {
        const failed: number = task.state.checkpoint.failed;
        // A chat without a machine may get one any time, or never: one more try, then its next request asks again. A sleep
        // that comes back for hours would start the chat's process each time, with nobody there.
        const wait = none && failed > 0 ? undefined : RETRY_MS[failed];
        // Without a model message: the chat's agent never reads it, and the provider's cache stays whole.
        if (say !== "")
          await chat?.admit(tx, {
            type: "write",
            entry: {
              kind: app.name + ":failed",
              data: { line: say, reason: String(got.error) },
            },
            requestId: app.name + ":" + String(runtime.taskId) + ":" + op,
          });
        if (wait !== undefined)
          return {
            status: "sleeping",
            until: runtime.now() + wait,
            checkpoint: {
              phase: op,
              failed: failed + 1,
              ...(op === "message" ? expected : {}),
            },
          };
        // Given up until the app starts again, as a resumed pi session tries again.
        delete (await tx.doc(ByDoc, id)).by;
        gone = none;
        return DONE;
      }
      // One entry for all of them: a commit can admit only one.
      if (model.length > 0)
        await chat?.admit(tx, {
          type: "write",
          entry: {
            kind: app.name + ":overview",
            data: early ? { op, first: true } : { op },
            model,
          },
        });
      else if (typeof got.person === "string") {
        const told = await tx.doc(ToldDoc);
        tell = told.lines.includes(got.person) ? "" : got.person;
        if (tell !== "") {
          told.lines.push(tell);
          await chat?.admit(tx, {
            type: "write",
            entry: { kind: app.name + ":failed", data: { line: tell } },
          });
        }
      }
      return op === "notes"
        ? {
            status: "running",
            checkpoint: { phase: "message", failed: 0, ...expected },
          }
        : {
            status: "running",
            checkpoint: { phase: "fold", failed: 0, fold: 0, ...expected },
          };
    }, context);
    if (gone) asked.delete(String(id));
    if (say !== "" || tell !== "") app.told?.(id, say || tell);
  };
  /**
   * The overview of a vault, kept ready: the same request the chat's first one waits 2 s for, asked again every KEEP_MS
   * so that napkin's own cache beside the vault is fresh when a new chat opens. That cache is the whole of the memory here:
   * the answer is thrown away, never held (a vault of 54,000 notes keeps a text of ~9 kB, and this process only spawns the
   * tool). One keeper per vault per process, and it ends with its chat.
   */
  const Keep: Any = {
    definition: {
      name: app.name + ":keep",
      version: 1,
      initial: () => ({ phase: "keep" }),
      phases: {
        keep: async (task: Any, runtime: Any, context: Any) => {
          const known = String(task.state.checkpoint.vault ?? "");
          const chat = await app.chat?.(runtime.conversationId, context);
          const vault = String(chat?.env?.cwd ?? "");
          // Another folder, or no chat any more: this keeper is done. (A chat that moves is kept by its new self.)
          const end =
            chat === undefined ||
            (known !== "" && vault !== known) ||
            Date.now() - (used.get(String(runtime.conversationId)) ?? 0) >
              USED_MS;
          if (!end && vault !== "") {
            const got = await ask(
              chat?.env,
              app.command(),
              { op: "message" },
              OVERVIEW_S,
              context,
              app.elsewhere,
            );
            if (got.error !== undefined)
              app.log(
                "kept overview of chat " +
                  String(runtime.conversationId) +
                  ": " +
                  got.error,
              );
          }
          await runtime.commit(
            () =>
              end
                ? {
                    status: "terminal",
                    outcome: { status: "completed", result: null },
                  }
                : {
                    status: "sleeping",
                    until: runtime.now() + KEEP_MS,
                    checkpoint: { phase: "keep", vault },
                  },
            context,
          );
          if (end) keeping.delete(known === "" ? vault : known);
        },
      },
      abort: (_task: Any, runtime: Any, context: Any) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    },
  };
  const Bring: Any = {
    definition: {
      name: app.name + ":overview",
      version: 1,
      initial: () => ({ phase: "notes", failed: 0 }),
      // The notes are there at once; the overview can take many seconds to build.
      phases: {
        notes: phase("notes"),
        message: phase("message"),
        // After both, so that the chat's own next turns and a copy of it begin as its first request did.
        fold: async (task: Any, runtime: Any, context: Any) => {
          const expected: number | undefined = task.state.checkpoint.expected;
          let found = await standing(runtime, context, expected);
          if (found.kind === "waiting") {
            // A write that changes what the model sees waits while the chat works. A run can take an hour: the wait is the
            // chat going idle, not a clock.
            const idle = await runtime.conversation(
              runtime.conversationId,
              context,
            );
            await idle?.waitForIdle(context);
            found = await standing(runtime, context, expected);
          }
          const move = found.kind === "move" ? found : undefined;
          const waiting = found.kind === "waiting";
          // The try's number is the task's own, asked for only where it is used: a chat with nothing to move reads none.
          const tried: number = waiting ? (task.state.checkpoint.fold ?? 0) : 0;
          // The placement is queued at that boundary: a second more while it is not in the chat, and then the chat keeps
          // the order it had, as an app that refused the write never places it.
          const again = waiting && tried < FOLD_TRIES;
          const chat =
            move === undefined
              ? undefined
              : await runtime.conversation(runtime.conversationId, context);
          // THE PHASE'S ONE COMMIT: the edit it found, and the state the task goes to next. pi-durable faults a phase
          // that returns without writing one ("returned without durable progress"), and the fault would take the retry
          // with it — the notes would stay behind the chat's first words in every request after the first.
          await runtime.commit(async (tx: Any) => {
            if (move !== undefined)
              await chat?.admit(tx, {
                type: "write",
                entry: {
                  kind: app.name + ":order",
                  data: { op: "notes" },
                  edits: [
                    ...move.carrying.map((target) => ({
                      target,
                      action: "omit",
                    })),
                    {
                      target: move.person,
                      action: "replace",
                      messages: [...move.notes, ...move.said],
                    },
                  ],
                },
              });
            if (again)
              return {
                status: "sleeping",
                until: runtime.now() + 1000,
                checkpoint: {
                  phase: "fold",
                  failed: 0,
                  fold: tried + 1,
                  ...(expected === undefined ? {} : { expected }),
                },
              };
            return DONE;
          }, context);
          const coming = first.get(String(runtime.conversationId));
          if (!again && coming !== undefined) coming.folded = true;
        },
        // A task of an older version, from before the notes had a step of their own.
        bring: phase("notes"),
      },
      abort: (_task: Any, runtime: Any, context: Any) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    },
  };
  /** The same inside a commit that is open already: the one that makes the chat, where the host has it (bb). */
  const start = async (tx: Any, id: unknown): Promise<void> => {
    const doc = await tx.doc(ByDoc, id);
    if (doc.by === String(id)) {
      const coming = first.get(String(id));
      coming?.came("notes");
      coming?.came("message");
      return;
    }
    // A copy: what its chat's first request took along may not be in the entries yet, and stands in front here too.
    const from = doc.by === undefined ? undefined : first.get(doc.by);
    doc.by = String(id);
    const made = expectFirst(id);
    if (from?.taken?.length && !from.folded) {
      made.given.notes = from.given.notes;
      made.given.message = from.given.message;
      made.taken = from.taken;
    }
    await tx.createTask(
      Bring,
      {},
      {
        ownership: { kind: "conversation" },
        conversationId: id,
        background: true,
      },
    );
  };
  /** Has the overview brought to a chat that has none: when it opens, else before its first request. */
  const bring = async (id: unknown, context: Any): Promise<void> => {
    const key = String(id);
    if (asked.has(key)) return;
    const done = app.commit((tx: Any) => start(tx, id), context);
    if (done === undefined) return;
    expectFirst(id).ready = done.catch(() => {});
    asked.add(key);
    await done;
    // From here on this vault is kept warm, so the next chat of it waits for nothing.
    keep(id, context).catch((error) =>
      app.log("kept overview of chat " + key + ": " + String(error)),
    );
  };
  /** Arms the keeper of this chat's vault, once per vault in this process. */
  const keep = async (id: unknown, context: Any): Promise<void> => {
    if (app.chat === undefined) return;
    const chat = await app.chat(id, context);
    const vault = String(chat?.env?.cwd ?? "");
    if (vault === "" || keeping.has(vault)) return;
    keeping.add(vault);
    const done = app.commit(
      async (tx: Any) =>
        tx.createTask(
          Keep,
          {},
          {
            ownership: { kind: "conversation" },
            conversationId: id,
            background: true,
          },
        ),
      context,
    );
    if (done === undefined) keeping.delete(vault);
    else void (done as Promise<unknown>).catch(() => keeping.delete(vault));
  };
  /**
   * The same read from the entries, for a chat whose first request this process didn't see: taken along, not moved yet.
   * Undefined once nothing can come: moved, or so many entries of the chat without one that its first run is long over.
   */
  const begunWith = async (
    api: Any,
    context: Any,
  ): Promise<readonly Any[] | undefined> => {
    const taken: Any[] = [];
    let own = 0;
    let cursor: Any;
    do {
      const page: Any = await api.entries(
        { order: "ascending" },
        500,
        cursor,
        context,
      );
      for (const { kind, data, model, conversationId } of page.items) {
        if (kind === app.name + ":order") return undefined;
        if (kind === app.name + ":overview" && data?.first === true)
          taken.push(...(model ?? []));
        if (String(conversationId) === String(api.conversationId)) own++;
      }
      if (own > OWN_LOOKED_AT) return taken.length > 0 ? taken : undefined;
      cursor = page.next;
    } while (cursor !== undefined);
    return taken;
  };
  /** The chats whose overview is still being built after a rewind, with this package's texts each shows now. */
  const building = new Map<string, readonly string[]>();
  /**
   * What a rewound chat has to be told: the vault's changes since `shown`, the texts it still has. Undefined when there are
   * none. An overview that takes longer comes when the chat is idle, as in the CLI after the turn; an app that stops
   * before that loses it, and the next rewind brings it.
   */
  const rewound = async (
    id: unknown,
    shown: readonly string[],
    context: Any,
  ): Promise<string | undefined> => {
    const key = String(id);
    const chat = await app.chat?.(id, context);
    if (chat === undefined) return undefined;
    const call = async (op: Op, seconds: number) => {
      const got = await ask(
        chat.env,
        app.command(),
        { op },
        seconds,
        context,
        app.elsewhere,
      );
      const older = op === "notes" && got.notes === undefined;
      const why =
        got.error ??
        (older && got.messages?.length
          ? "the context tool is older than this plugin, so changed notes aren't told"
          : undefined);
      if (why !== undefined)
        app.log(op + " of chat " + key + " after a rewind: " + why);
      return got;
    };
    // In the first run the texts stand in front of the person's words, and in no entry yet.
    const given = first.get(key)?.given;
    const had = [
      ...[...(given?.notes ?? []), ...(given?.message ?? [])].map(
        (one) => one.content as string,
      ),
      ...shown,
    ].filter(isOurs);
    const read = () => call("notes", PROMPT_S);
    const reading = read();
    const news = (
      texts: readonly string[],
      { notes }: Awaited<typeof reading>,
      overview?: string,
    ) => {
      // No vault, or no answer.
      if (notes === undefined) return undefined;
      const now = texts.map((text) => ({ id: key, text }));
      return refresh(now, notes, overview, false).add;
    };
    let overview: string | undefined;
    if (!building.has(key)) {
      building.set(key, had);
      let late = false;
      const build = call("message", OVERVIEW_S)
        .then(async ({ messages }) => {
          overview = messages?.[0];
          if (!late || overview === undefined) return;
          // The notes too can have changed since.
          const notes = await read();
          const content = news(building.get(key) ?? had, notes, overview);
          if (content === undefined) return;
          // At the chat's next boundary, as in the CLI; never waiting for it to be idle (extensions/shared/late-context.ts).
          await chat.conversation.submit(
            {
              type: "write",
              entry: lateEntry(app.name, { op: "changes" }, content),
            },
            context,
          );
        })
        .catch((error: unknown) =>
          app.log("overview of chat " + key + ": " + String(error)),
        )
        .finally(() => building.delete(key));
      await within(build, OVERVIEW_WAIT_MS, context);
      late = true;
    }
    const notes = await reading;
    const add = news(had, notes, overview);
    if (building.has(key))
      building.set(key, add === undefined ? had : [...had, add]);
    return add;
  };
  const sentences = new Map<string, string>();

  return {
    name: app.name,
    bring,
    start,
    rewound,
    tasks: [Bring, Keep],
    hooks: [
      {
        task: GENERATION,
        handlers: {
          async beforeRequest({ messages }: Any, api: Any, context: Any) {
            const key = String(api.conversationId);
            const coming = first.get(key);
            if (coming === undefined) return;
            if (coming.ready !== undefined)
              await within(coming.ready, PROMPT_S * 1000, context);
            if (coming.taken === undefined) {
              if (
                !messages.some((message: Any) => message.role === "assistant")
              ) {
                await within(coming.notes, PROMPT_S * 1000, context);
                await within(coming.overview, OVERVIEW_WAIT_MS, context);
              }
              coming.taken ??= [...coming.given.notes, ...coming.given.message];
            }
            // Nothing taken along here: a copy of a chat, or the app was started again. An entry from before may still be
            // placed behind the next round of tools, so each request looks until nothing can come.
            const own = coming.taken.length > 0;
            const taken = own ? coming.taken : await begunWith(api, context);
            if (taken === undefined || (taken.length === 0 && coming.folded))
              first.delete(key);
            if (taken === undefined || taken.length === 0) return;
            // Placed behind a round of tools in the meantime, they still stand in front, where the request before had them.
            const others = messages.filter(
              (message: Any) =>
                !taken.some((one) => one.content === message.content),
            );
            // Read from the entries and not in the request: a compaction has cut them.
            if (!own && others.length === messages.length) return;
            const at = others.findIndex(
              (message: Any) => message.role === "user",
            );
            const placed = others.toSpliced(Math.max(at, 0), 0, ...taken);
            const same =
              placed.length === messages.length &&
              placed.every(
                (one: Any, index: number) =>
                  one.content === messages[index].content,
              );
            // In front by themselves, or cut by a compaction: the chat's own entries say it from here on.
            if (coming.folded && (same || others.length === messages.length))
              first.delete(key);
            else if (!same) return { messages: placed };
          },
        },
      },
    ],
    tools: app.tools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
      async execute(params: Any, api: Any, context: Any) {
        const got =
          api.env === undefined
            ? { error: "This chat has no machine, so its notes can't be read." }
            : await ask(
                api.env,
                app.command(),
                { op: "call", tool: name, params },
                CALL_S,
                context,
                app.elsewhere,
              );
        return got.error === undefined
          ? { output: got.content }
          : { output: [{ type: "text", text: got.error }], isError: true };
      },
    })),
    sections: [
      {
        key: "napkin",
        async render(input: Any, context: Any): Promise<string | undefined> {
          const id = input.conversationId;
          used.set(String(id), Date.now());
          void bring(id, context).catch((error) =>
            app.log("overview of chat " + String(id) + ": " + String(error)),
          );
          const folder = String(input.env?.cwd ?? "");
          // The sentence names the vault of the chat's folder: asked until there is one, then kept for the folder.
          const known = sentences.get(folder);
          if (known !== undefined) return known;
          const shown = input.shown?.napkin !== undefined;
          if (input.env === undefined && !shown) return undefined;
          const got =
            input.env === undefined
              ? { error: "the chat has no machine yet" }
              : await ask(
                  input.env,
                  app.command(),
                  { op: "prompt" },
                  PROMPT_S,
                  context,
                  app.elsewhere,
                );
          if (
            app.elsewhere !== undefined &&
            got.line === app.elsewhere &&
            !shown
          )
            return undefined;
          if (got.section) {
            sentences.set(folder, String(got.section));
            return String(got.section);
          }
          // A section that throws keeps the text the chat has, its tag included: returned here, it would be tagged again.
          if (got.error !== undefined || shown)
            throw new Error(
              "the vault's sentence: " + (got.error ?? "no vault now"),
            );
          return undefined;
        },
      },
    ],
  };
}
