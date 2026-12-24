// The vault where a chat is a conversation in a pi-durable store (Pi Roam, bb): kb_search, kb_read, kb_outline, the
// vault's overview as a message, and one sentence in the system prompt.
//
// ALL OF IT IS THE CLI'S EXTENSION (extensions/napkin-context), run once per call where the chat's tools run
// (context-tool.mjs): this file only spells its answers as pi-durable takes them, so a chat reads what a pi session does.
//
// THE OVERVIEW IS A MESSAGE, ONCE PER CHAT, placed as soon as it is built, as in the CLI: in the system prompt it would
// change with the vault, and the provider would read the whole chat again. A fork has its chat's copy already.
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
};

const DONE = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
// The time limits of env.exec are SECONDS.
const OVERVIEW_S = 330;
const CALL_S = 180;
/** A request of the chat waits for its sentence no longer than this. */
const PROMPT_S = 10;
/** When a failed overview is tried again: after a slice's start, a full disk or a vault that is being cloned. */
const RETRY_MS = [1, 5, 15, 60].map((minutes) => minutes * 60_000);

/** One call of the extension; an error's words when it gave no answer. */
export async function ask(
  env: Any,
  command: readonly string[],
  request: object,
  seconds: number,
  context: Any,
): Promise<Record<string, Any>> {
  let out = "";
  let err = "";
  const got = await env
    .exec(
      [...command, JSON.stringify(request)],
      {
        timeout: seconds,
        onOutput: (text: string, _context: Any, info: Any) => {
          if (info?.stream === "stderr") err = (err + text).slice(-2000);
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
    return {
      error:
        err.trim().split("\n").at(-1) ||
        String(got?.error?.message ?? "the vault's tools gave no answer"),
    };
  }
}

export function contextExtension(app: App) {
  /** Whether this chat has its overview, which a fork takes along, and else the chat whose task brings it: a fork has none. */
  const GivenDoc = {
    definition: {
      kind: app.name + ":given",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "current",
      initial: (): { given: boolean; by?: string } => ({ given: false }),
      checkpointWhen: () => true,
    },
  };
  const Bring: Any = {
    definition: {
      name: app.name + ":overview",
      version: 1,
      initial: () => ({ phase: "bring", failed: 0 }),
      phases: {
        bring: async (task: Any, runtime: Any, context: Any) => {
          const id = runtime.conversationId;
          const env = await runtime.env(context).catch((error: unknown) => {
            if (context?.abortSignal?.aborted) throw error;
          });
          const got =
            env === undefined
              ? { error: "the chat has no machine yet" }
              : await ask(
                  env,
                  app.command(),
                  { op: "message" },
                  OVERVIEW_S,
                  context,
                );
          const chat = await runtime.conversation(id, context);
          if (got.error !== undefined)
            app.log("overview of chat " + String(id) + ": " + got.error);
          await runtime.commit(async (tx: Any) => {
            if (got.error !== undefined) {
              const failed: number = task.state.checkpoint.failed;
              const wait = RETRY_MS[failed];
              if (wait !== undefined)
                return {
                  status: "sleeping",
                  until: runtime.now() + wait,
                  checkpoint: { phase: "bring", failed: failed + 1 },
                };
              // Given up until the app starts again, as a resumed pi session tries again.
              delete (await tx.doc(GivenDoc, id)).by;
              return DONE;
            }
            (await tx.doc(GivenDoc, id)).given = true;
            const texts: string[] = got.messages ?? [];
            // One entry for all of them: a commit can admit only one.
            if (texts.length > 0)
              await chat?.admit(tx, {
                type: "write",
                entry: {
                  kind: app.name + ":overview",
                  data: {},
                  model: texts.map((content) => ({
                    role: "user",
                    content,
                    timestamp: runtime.now(),
                  })),
                },
              });
            return DONE;
          }, context);
        },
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
    const doc = await tx.doc(GivenDoc, id);
    if (doc.given || doc.by === String(id)) return;
    doc.by = String(id);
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
    await done;
  };
  const sentences = new Map<string, string>();

  return {
    name: app.name,
    bring,
    start,
    tasks: [Bring],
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
                );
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
