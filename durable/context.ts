// The vault where a chat is a conversation in a pi-durable store (Pi Roam, bb): kb_search, kb_read, kb_outline, the
// vault's overview as a message, and one sentence in the system prompt.
//
// ALL OF IT IS THE CLI'S EXTENSION (extensions/napkin-context), run once per call where the chat's tools run
// (context-tool.mjs): this file only spells its answers as pi-durable takes them, so a chat reads what a pi session does.
//
// THE OVERVIEW IS A MESSAGE, ONCE PER CHAT, placed as soon as it is built, as in the CLI: in the system prompt it would
// change with the vault, and the provider would read the whole chat again. A fork keeps the copy of its chat, if it has one.
//
// THE FOLDERS' NOTES ARE IN THE FIRST REQUEST, as in the CLI. An app may make a chat together with its first message, and
// what is written into a chat at work lands behind the answer: the first request waits for them and takes them along,
// and a second entry moves them in front of the person's first words in every request that reads the chat after that.
// Without it a copy's first request began with the person's words where the chat's began with the notes, and the provider
// read the whole prompt again (roam-memory-c, the reader of #6638).
//
// PLAIN OBJECTS, NO PACKAGE IMPORTS: Pi Roam's worker and bb's durable half load the same built file
// (scripts/build-context.mjs), and the half has no node_modules to import from.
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
/** So many chats' first notes are kept for a request that is sent again. */
const FIRST_KEPT = 50;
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

/** What folding a chat's notes finds: nothing to move, the entry that carries them not in the chat yet, or the edit. */
type Standing =
  | { readonly kind: "done" }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "move";
      /** The entry carrying the notes, and the entry with the person's first words. */
      readonly carrying: number;
      readonly person: number;
      readonly notes: readonly Any[];
      readonly said: readonly Any[];
    };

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
  /** The notes on their way into a new chat, by chat: none when there are none, or when they failed. */
  const first = new Map<
    string,
    { notes: Promise<Any[]>; came(notes: Any[]): void }
  >();
  const expectNotes = (id: unknown) => {
    const key = String(id);
    const known = first.get(key);
    if (known !== undefined) return known;
    let came: (notes: Any[]) => void = () => {};
    const notes = new Promise<Any[]>((resolve) => {
      came = resolve;
    });
    const made = { notes, came };
    first.set(key, made);
    for (const old of first.keys()) {
      if (first.size <= FIRST_KEPT) break;
      first.delete(old);
    }
    return made;
  };
  /** Whether the chat holds this text: a fork has those of before its point. */
  const holds = async (op: string, runtime: Any, context: Any) => {
    let cursor: Any;
    do {
      const page = await runtime.entries(
        { order: "ascending" },
        200,
        cursor,
        context,
      );
      // An entry of an older version names no text: it has both.
      for (const { kind, data } of page.items)
        if (kind === app.name + ":overview" && (data?.op ?? op) === op)
          return true;
      cursor = page.next;
    } while (cursor !== undefined);
    return false;
  };
  /**
   * The folders' notes in front of the chat's first words in every request that reads the chat, as the CLI has them.
   * The entry that carries them lands behind the answer (a chat is busy while it works) while the first request puts
   * them in front of what the person wrote: an edit moves them where that request has them, and leaves the carrying
   * entry itself out of the context, as the edit holds its text. A copy of the chat, and the chat's own next turns,
   * read the same messages, so the provider's cache still fits them.
   *
   * READS ONLY: the phase that asks it commits the edit it finds, together with the state the task goes to next
   * (pi-durable faults a phase that returns without writing one, and the retry would go with the fault).
   */
  const standing = async (runtime: Any, context: Any): Promise<Standing> => {
    let person = 0;
    let carrying = 0;
    let done = false;
    let notes: readonly Any[] = [];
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
        if (String(entry.conversationId) !== String(runtime.conversationId))
          continue;
        const mine =
          entry.kind === app.name + ":overview" ||
          entry.kind === app.name + ":order";
        if (entry.kind === app.name + ":order" && entry.data?.op === "notes")
          done = true;
        if (
          entry.kind === app.name + ":overview" &&
          entry.data?.op === "notes"
        ) {
          carrying = Number(entry.id);
          notes = entry.model ?? [];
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
    // Done, or nothing to move: the notes are already in front of the first words, or no words were written yet.
    if (done || person === 0 || (carrying > 0 && person > carrying))
      return { kind: "done" };
    // The notes' entry is placed behind the answer (a chat is busy while it works), so it may not be in the chat yet.
    if (carrying === 0) return { kind: "waiting" };
    return { kind: "move", carrying, person, notes, said };
  };
  /** One of the two texts: asked for, written into the chat, and tried again when it fails. */
  const phase =
    (op: "notes" | "message") =>
    async (task: Any, runtime: Any, context: Any) => {
      const id = runtime.conversationId;
      let got: Record<string, Any> = {};
      if (!(await holds(op, runtime, context))) {
        let broken: string | undefined;
        const env = await runtime.env(context).catch((error: unknown) => {
          if (context?.abortSignal?.aborted) throw error;
          broken = String((error as Error)?.message ?? error);
        });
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
      // Said once, when the second try failed too: a slice that has just started is ready a minute later.
      const say: string =
        got.error !== undefined && task.state.checkpoint.failed === 1
          ? (got.line ?? FAILED_LINE)
          : "";
      await runtime.commit(async (tx: Any) => {
        if (got.error !== undefined) {
          const failed: number = task.state.checkpoint.failed;
          const wait = RETRY_MS[failed];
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
              checkpoint: { phase: op, failed: failed + 1 },
            };
          // Given up until the app starts again, as a resumed pi session tries again.
          delete (await tx.doc(ByDoc, id)).by;
          return DONE;
        }
        // One entry for all of them: a commit can admit only one.
        if (model.length > 0)
          await chat?.admit(tx, {
            type: "write",
            entry: {
              kind: app.name + ":overview",
              data: { op },
              model,
            },
          });
        return op === "notes"
          ? {
              status: "running",
              checkpoint: { phase: "message", failed: 0 },
            }
          : {
              status: "running",
              checkpoint: { phase: "fold", failed: 0, fold: 0 },
            };
      }, context);
      if (say !== "") app.told?.(id, say);
      if (op === "notes") first.get(String(id))?.came(model);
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
          let found = await standing(runtime, context);
          if (found.kind === "waiting") {
            // The entry that carries the notes is placed at the end of a run, because a write that changes what the model
            // sees waits while the chat works. A run can take an hour: the wait is the chat going idle, not a clock.
            const idle = await runtime.conversation(
              runtime.conversationId,
              context,
            );
            await idle?.waitForIdle(context);
            found = await standing(runtime, context);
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
                    { target: move.carrying, action: "omit" },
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
                checkpoint: { phase: "fold", failed: 0, fold: tried + 1 },
              };
            return DONE;
          }, context);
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
  const asked = new Set<string>();
  /** The same inside a commit that is open already: the one that makes the chat, where the host has it (bb). */
  const start = async (tx: Any, id: unknown): Promise<void> => {
    const doc = await tx.doc(ByDoc, id);
    if (doc.by === String(id)) return first.get(String(id))?.came([]);
    doc.by = String(id);
    expectNotes(id);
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
    asked.add(key);
    expectNotes(id);
    await done;
  };
  const sentences = new Map<string, string>();

  return {
    name: app.name,
    bring,
    start,
    tasks: [Bring],
    hooks: [
      {
        task: GENERATION,
        handlers: {
          async beforeRequest({ messages }: Any, api: Any, context: Any) {
            const key = String(api.conversationId);
            const coming = first.get(key);
            if (coming === undefined) return;
            // Later ones have them from the chat.
            if (messages.some((message: Any) => message.role === "assistant")) {
              first.delete(key);
              return;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const signal: AbortSignal | undefined = context?.abortSignal;
            const notes = await Promise.race([
              coming.notes,
              new Promise<Any[]>((resolve) => {
                timer = setTimeout(resolve, PROMPT_S * 1000, []);
                signal?.addEventListener("abort", () => resolve([]), {
                  once: true,
                });
              }),
            ]);
            clearTimeout(timer);
            const has = (note: Any) =>
              messages.some((message: Any) => message.content === note.content);
            const missing = notes.filter((note) => !has(note));
            if (missing.length === 0) return;
            const at = messages.findIndex(
              (message: Any) => message.role === "user",
            );
            return {
              messages: messages.toSpliced(Math.max(at, 0), 0, ...missing),
            };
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
