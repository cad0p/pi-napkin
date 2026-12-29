// The copy of a chat that writes the notes, in a Pi Roam without pi-subagents-tintinweb: what that package's
// pc.subagents.chat-fork does, on Pi Roam's own list of a chat's helpers. Same input, same result (durable/distill.ts).
//
// IT IS ONE OF THE CHAT'S HELPERS: it has a row and a name, so a person sees it in the same list, opens it and stops it.
//
// WHAT IT MAY DO: the tools in `allow`. The others stay in its request, since leaving one out would make the provider
// read the whole chat again; a call of one is refused when it is made, also from inside a script. The list is written
// in the commit that makes the copy, so it can't run a moment without it.
import { AssistantEntry, withTicks } from "@earendil-works/pi-roam/v1";
import {
  conversationKey,
  inputDraft,
} from "@earendil-works/pi-roam/v1/harness";
import {
  chord,
  defineExtension,
  hook,
  SubmissionSettled,
  ToolTask,
} from "@earendil-works/pi-roam/v1/worker";

type Any = any;

/** The session as the worker has it now: its open harness and its settings. */
export type SessionNow = () => { harness: Any; settings: Any };

const KEY = "settled-1";
const PAGE = 50;
/** How long the session may take to list a new helper. */
const ROW_MS = 60_000;
const ended = (result: object) =>
  ({ status: "terminal", outcome: { status: "completed", result } }) as const;
const go = (checkpoint: object) => ({ status: "running", checkpoint }) as const;

/** The newest entry a chat can go on from: no tool call up to it waits for its result. Only the last round can. */
async function newestWhole(tx: Any, chat: unknown): Promise<unknown> {
  const results = new Set<unknown>();
  let newest: unknown;
  let open = false;
  let cursor: Any;
  do {
    const page = await tx.scanEntries({ conversationId: chat }, PAGE, cursor);
    for (const entry of page.items) {
      if (open) return entry.id;
      newest ??= entry.id;
      for (const message of entry.model ?? []) {
        if (message.role === "toolResult") results.add(message.toolCallId);
        if (message.role !== "assistant") continue;
        // A request cut off half-way is left out of every later one, with its calls.
        if (message.stopReason === "aborted" || message.stopReason === "error")
          continue;
        const calls = Array.isArray(message.content)
          ? message.content.filter((part: Any) => part.type === "toolCall")
          : [];
        if (calls.every((call: Any) => results.has(call.id))) return newest;
        open = true;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return open ? undefined : newest;
}

export function plainFork(name: string, now: SessionNow) {
  /** What a copy may call; none is a chat like any other. A branch a person makes of the copy starts without it. */
  const Allowed = {
    definition: {
      kind: name + ":fork-allow",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "initial",
      initial: (): { allow?: string[] } => ({}),
      checkpointWhen: () => true,
    },
  } as Any;
  /** The session's agent, as its own agents may use it. */
  const agent = (tick: "spawn" | "archive" | "configure"): Any => {
    const held = now().harness?.objects?.agent;
    const may = held === undefined ? undefined : withTicks(held, tick as never);
    if (may === undefined)
      throw new Error("this chat's agents may not " + tick + " helpers");
    return may;
  };
  const rows = (): Any => now().settings?.conversations;
  const wait = async (
    test: () => boolean,
    signal: AbortSignal,
    what: string,
  ) => {
    const end = Date.now() + ROW_MS;
    while (!test()) {
      if (signal.aborted || Date.now() > end) throw new Error(what);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const requestOf = (taskId: unknown) => name + ":fork:" + String(taskId);

  const task: Any = {
    definition: {
      name: name + ":fork",
      version: 1,
      initial: (input: Any) =>
        input.to === undefined
          ? { phase: "make" }
          : {
              phase: input.archive === true ? "archive" : "send",
              fork: input.to,
            },
      phases: {
        make: (task: Any, runtime: Any, context: Any) =>
          runtime.commit(async (tx: Any) => {
            const chat = runtime.conversationId;
            const at = await newestWhole(tx, chat);
            if (at === undefined)
              return ended({
                conversation: "",
                state: "failed",
                text: "the chat is empty",
              });
            const made = await tx.forkConversation(chat, at, {
              ownership: { kind: "task", taskId: runtime.taskId },
            });
            (await tx.doc(Allowed, made.id)).allow = [
              ...(task.input.allow ?? []),
            ];
            return go({
              phase: "row",
              fork: String(made.id),
              at: Number(at),
            });
          }, context),
        row: async (task: Any, runtime: Any, context: Any) => {
          const { fork, at } = task.state.checkpoint;
          const { name: wanted = "fork", model } = task.input;
          const key = conversationKey(Number(fork) as never);
          await wait(
            () => rows() !== undefined && now().harness?.objects !== undefined,
            runtime.signal,
            "the session isn't ready",
          );
          // After a restart the session may have it already.
          if (rows().get(key) === undefined) {
            const taken = new Set(
              [...rows().values()]
                .filter((row: Any) => row.archived !== true)
                .map((row: Any) => row.name),
            );
            let free = wanted;
            for (let n = 2; taken.has(free); n++) free = wanted + "-" + n;
            // The vault may name a model this Pi doesn't have: then the chat's own writes the notes.
            const known =
              model !== undefined &&
              runtime.models.getModel(model.provider, model.model) !==
                undefined;
            await chord(
              (ctx: Any) =>
                agent("spawn").addAgent(
                  {
                    conversation: key,
                    name: free,
                    forkedAt: at,
                    ...(known ? { model } : {}),
                  },
                  ctx,
                ),
              context,
            );
          }
          await runtime.commit(() => go({ phase: "send", fork, at }), context);
        },
        send: async (task: Any, runtime: Any, context: Any) => {
          const { fork, at } = task.state.checkpoint;
          const id = Number(fork);
          const key = conversationKey(id as never);
          await wait(
            () => rows()?.get(key) !== undefined,
            runtime.signal,
            "the session never listed the copy of the chat",
          );
          await wait(
            () => now().harness !== undefined,
            runtime.signal,
            "the session isn't ready",
          );
          await now().harness.ready(context);
          const target = await runtime.conversation(id, context);
          if (target === undefined)
            return runtime.commit(
              () =>
                ended({
                  conversation: fork,
                  state: "failed",
                  text: "the copy of the chat is gone",
                }),
              context,
            );
          const author = {
            kind: "conversation",
            conversation: String(runtime.conversationId),
            name: "main",
          };
          await runtime.commit(async (tx: Any) => {
            await target.admit(tx, {
              ...inputDraft(
                author as never,
                String(task.input.prompt ?? ""),
                [],
              ),
              whenBusy: "steer",
              requestId: requestOf(runtime.taskId),
              notify: { taskId: runtime.taskId, key: KEY },
            } as never);
            const sentAt = runtime.now();
            const { forMs } = task.input;
            return {
              status: "sleeping",
              ...(forMs === undefined ? {} : { until: sentAt + forMs }),
              signals: [SubmissionSettled.key(KEY)],
              checkpoint: {
                phase: "settled",
                fork,
                sentAt,
                ...(at === undefined ? {} : { at }),
              },
            };
          }, context);
        },
        settled: async (task: Any, runtime: Any, context: Any) => {
          const { fork, at, sentAt } = task.state.checkpoint;
          const about = {
            conversation: fork,
            ...(at === undefined ? {} : { at }),
            tookMs: runtime.now() - sentAt,
          };
          const signal: Any = await runtime.readSignal(
            SubmissionSettled,
            KEY,
            context,
          );
          if (signal?.kind !== "value") {
            // Its time is over: what it runs ends with it, and its chat stays to be read.
            await (await runtime.conversation(Number(fork), context))?.abort(
              context,
            );
            return runtime.commit(
              () =>
                ended({
                  ...about,
                  state: "stopped",
                  text: "it took longer than it may",
                }),
              context,
            );
          }
          const settled = signal.value;
          await runtime.commit(async (tx: Any) => {
            if (settled.type !== "input" || settled.status !== "done") {
              const reason = settled.reason ?? "no answer";
              return ended({
                ...about,
                state: reason === "aborted" ? "stopped" : "failed",
                text: String(reason),
              });
            }
            const message: Any = (
              await tx.entry(AssistantEntry, settled.answer)
            )?.model?.[0];
            const parts = message?.role === "assistant" ? message.content : [];
            return ended({
              ...about,
              state: "answered",
              text: parts
                .flatMap((part: Any) =>
                  part.type === "text" ? [part.text] : [],
                )
                .join(""),
            });
          }, context);
        },
        archive: async (task: Any, runtime: Any, context: Any) => {
          const { fork } = task.state.checkpoint;
          const key = conversationKey(Number(fork) as never);
          if (rows()?.get(key)?.archived !== true)
            await chord(
              (ctx: Any) =>
                agent("archive").archiveAgent(
                  { conversation: key, archived: true },
                  ctx,
                ),
              context,
            );
          await runtime.commit(
            () => ended({ conversation: fork, state: "archived", text: "" }),
            context,
          );
        },
      },
      abort: async (task: Any, runtime: Any, context: Any) => {
        const { phase, fork } = task.state.checkpoint ?? {};
        if (phase === "settled")
          await (await runtime.conversation(Number(fork), context))?.abort(
            context,
          );
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        );
      },
    },
  };
  /** Registered beside the distill, never behind its question whose chat this is: a refusal must not depend on it. */
  const guard = defineExtension({
    name: name + ":fork-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call: Any, api: Any, context: Any) => {
          const allow = (
            await api.snapshot(Allowed, api.conversationId, context)
          )?.allow;
          return allow === undefined || allow.includes(call.name)
            ? undefined
            : {
                block:
                  "Not in this copy of the chat: it may call only " +
                  allow.join(", ") +
                  ".",
              };
        },
      }),
    ],
  } as never);
  return { task, guard };
}
