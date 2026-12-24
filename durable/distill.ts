// Distill where a chat is a conversation in a pi-durable store and not a terminal session (Pi Roam, bb).
// The pi CLI forks the session file and starts a second pi on it; here a fork of the conversation is asked
// the same prompt (extensions/distill/distill-prompt-ops.md), and this task checks its ops and lands them.
//
// THE FORK IS THE SUBAGENT ENGINE'S (pi-subagents-tintinweb, its task pc.subagents.chat-fork): the same
// model and the same tools, so the provider reads the whole chat from its prompt cache; one of the
// chat's helpers to the person, named and openable; and held to the tools named in ALLOW.
//
// ONE TASK PER CHAT, stored: a restart resumes it. It runs only after a person said something new, and
// never in a subagent's chat or in one only agents wrote in.
//
// PLAIN OBJECTS, NO PACKAGE IMPORTS: Pi Roam's worker and bb's durable half load the same built file
// (scripts/build-durable.mjs), and the half has no node_modules to import from. What differs per app comes in as App.
import { parseAnswer, parseResolved } from "../shared/distill/ops.ts";
import {
  describePreviousBoundary,
  fill,
  type PreviousDistill,
  promptFor,
} from "../shared/distill/prompt.ts";

type Any = any;

/** What an app brings: everything the two harnesses do not spell the same. */
export type App = {
  /** The prefix of this app's names ("pc.distill"). */
  readonly name: string;
  /** The landing step in the zone, and how it finds the vault: ["/usr/.../pc-distill-land", "--docs", "/home/x/docs"]. */
  land(): readonly string[];
  /** How long a chat must be quiet (three minutes; a sandbox says less). */
  readonly quietMs?: number;
  /** The prompt every host shares, as text. */
  readonly template: string;
  /** The vault's folder, as the prompt names it. */
  readonly vaultPath: string;
  /** One sentence: how the fork calls kb_search, kb_read and kb_outline here. */
  readonly tools: string;
  /** The tools the fork may call, by name. */
  readonly allow: readonly string[];
  /** Whether a person wrote this entry. */
  person(entry: Any): boolean;
  /** The chat's name and address, for the notes. */
  chat(conversationId: unknown): { readonly name: string; readonly id: string };
  log(message: string): void;
};

/** What a chat remembers of its notes. */
type Kept = {
  through: number;
  doneAt: number;
  ranAt: number;
  landed?: { commit: string; through: number };
};

type State =
  | { phase: "wait" }
  | {
      phase: "ask";
      fork: string;
      at: number;
      startedAt: number;
      round: number;
      problems: string[];
    }
  | {
      phase: "merge";
      fork: string;
      at: number;
      startedAt: number;
      round: number;
      ops: string;
      run: string;
      conflicts: string;
    }
  | {
      phase: "answer";
      asked: number;
      at?: number;
      startedAt: number;
      round: number;
      merge?: { ops: string; run: string };
    }
  | {
      phase: "land";
      fork: string;
      at: number;
      startedAt: number;
      round: number;
      ops: string;
      tries: number;
      run?: string;
      resolved?: string;
    }
  | {
      phase: "end";
      fork: string;
      at: number;
      startedAt: number;
      saved: Any;
      keep: boolean;
    };

/** The subagent engine's own task, asked for by name: a chat's extensions share one registry. */
const ChatFork = {
  definition: {
    name: "pc.subagents.chat-fork",
    version: 1,
    initial: (input: Any) =>
      input.to === undefined
        ? { phase: "make" }
        : {
            phase: input.archive === true ? "archive" : "send",
            fork: input.to,
          },
  },
};
/** The fork's name in the chat's list of subagents. */
export const FORK_NAME = "distill";

export const QUIET_MS = 3 * 60_000;
const BUSY_MS = 60_000;
const BUSY_TRIES = 30;
const ROUNDS = 3;

const DONE = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
const go = (checkpoint: State) => ({ status: "running", checkpoint }) as const;

/** A message's words. */
function wordsOf(message: Any): string {
  if (message === undefined || message === null) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .map((part: Any) =>
      part?.type === "text"
        ? String(part.text)
        : part?.type === "toolCall"
          ? JSON.stringify(part.arguments ?? {})
          : "",
    )
    .join("\n");
}

const words = (entry: Any): string =>
  (entry?.model ?? []).map(wordsOf).join("\n");

/** One command in the chat's environment, its two streams apart. */
async function run(
  env: Any,
  argv: readonly string[],
  context: Any,
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const got = await env.exec(
    argv,
    {
      timeout: 180, // seconds
      onOutput: (text: string, _context: Any, info: Any) => {
        if (info?.stream === "stderr") err = (err + text).slice(-4000);
        else out = (out + text).slice(-400_000);
      },
    },
    context,
  );
  return got?.ok === true
    ? { code: Number(got.value?.exitCode ?? 1), out, err }
    : {
        code: 127,
        out,
        err: String(got?.error?.message ?? "it could not start"),
      };
}

/** The landing step's one line, as its fields. */
export function landed(out: string): Record<string, string> {
  const line = out
    .split("\n")
    .find((one) => one.startsWith("pc-distill-land "));
  if (line === undefined)
    return { outcome: "failed", say: "the landing step said nothing" };
  const say = /(?:^| )say=([\s\S]*)$/.exec(line);
  const fields: Record<string, string> = {
    ...(say === null ? {} : { say: (say[1] ?? "").trim() }),
  };
  for (const token of (say === null ? line : line.slice(0, say.index))
    .split(" ")
    .slice(1)) {
    const at = token.indexOf("=");
    if (at > 0) fields[token.slice(0, at)] = token.slice(at + 1);
  }
  return fields;
}

/** When the fork may start: quiet for three minutes, and not more often than his own setting. */
export function dueAt(
  kept: { ranAt: number; doneAt: number },
  everyMs: number,
  quietMs = QUIET_MS,
): number {
  return Math.max(kept.ranAt + quietMs, kept.doneAt + everyMs);
}

/** Asked again, once per round, with what was wrong and never the secret itself. */
export function againPrompt(problems: readonly string[]): string {
  return (
    "Nothing was written yet. Fix this and answer with the whole JSON object again:\n" +
    problems
      .slice(0, 12)
      .map((one) => "- " + one)
      .join("\n")
  );
}

/** The CLI prompt's own rule for a merge conflict, with the sides in the message: this fork reads no files. */
export function mergePrompt(conflicts: string): string {
  return (
    "Nothing was written yet: a note changed in two places since it was last saved. Below is each such note with both sides between conflict markers. Union both sides' lines unless they truly contradict; use the conversation to decide. " +
    'Answer with nothing but {"resolved": [{"path": "<vault-relative>.md", "text": "<the whole note, without markers>"}]}.\n\n' +
    conflicts
  );
}

const text64 = (value: string): string =>
  new TextDecoder().decode(
    Uint8Array.from(atob(value), (one) => one.charCodeAt(0)),
  );

/** The vault's own distill.model ("provider/id"), as in the pi CLI; "-" is none, and then the chat's. */
export function modelOf(said: string | undefined): {
  model?: { provider: string; model: string };
} {
  const at = (said ?? "").indexOf("/");
  return at < 1
    ? {}
    : {
        model: {
          provider: String(said).slice(0, at),
          model: String(said).slice(at + 1),
        },
      };
}

/** btoa over UTF-8: neither app's loader promises Buffer. */
function base64(text: string): string {
  let bytes = "";
  for (const byte of new TextEncoder().encode(text))
    bytes += String.fromCharCode(byte);
  return btoa(bytes);
}

/** Every entry the conversation shows from first on, oldest first (bounded). */
async function read(runtime: Any, first: number, context: Any): Promise<Any[]> {
  const all: Any[] = [];
  let cursor: Any;
  do {
    const page: Any = await runtime.entries(
      { order: "ascending", ...(first > 0 ? { minEntryId: first } : {}) },
      500,
      cursor,
      context,
    );
    all.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined && all.length < 20_000);
  return all;
}

export function distillExtension(app: App) {
  /** What a conversation remembers; a fork starts with nothing. */
  const KeptDoc = {
    definition: {
      kind: app.name + ":distilled",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "initial",
      initial: (): Kept => ({ through: 0, doneAt: 0, ranAt: 0 }),
      checkpointWhen: () => true,
    },
  };
  /** Asks the engine for a fork, or for one more answer of it, and parks until that is there. */
  const askFork = async (
    tx: Any,
    runtime: Any,
    input: Any,
    next: {
      at?: number;
      startedAt: number;
      round: number;
      merge?: { ops: string; run: string };
    },
  ) => {
    const id = await tx.createTask(ChatFork, input, {
      ownership: { kind: "task", taskId: runtime.taskId },
      conversationId: runtime.conversationId,
    });
    return {
      status: "waiting",
      on: [id],
      policy: "allSettled",
      checkpoint: { phase: "answer", asked: Number(id), ...next },
    };
  };

  const definition: Any = {
    name: app.name + ":distill",
    version: 1,
    initial: (): State => ({ phase: "wait" }),
    phases: {
      // Quiet, the switch, somebody's new words; then the fork, at the chat's newest entry.
      wait: async (task: Any, runtime: Any, context: Any) => {
        const id = runtime.conversationId;
        const kept: Kept = (await runtime.snapshot(KeptDoc, id, context)) ?? {
          through: 0,
          doneAt: 0,
          ranAt: 0,
        };
        const now = runtime.now();
        const sleep = (until: number) =>
          runtime.commit(
            () => ({
              status: "sleeping",
              until,
              checkpoint: { phase: "wait" },
            }),
            context,
          );
        const quiet = app.quietMs ?? QUIET_MS;
        if (now < kept.ranAt + quiet) return sleep(kept.ranAt + quiet);
        const env = await runtime.env(context);
        if (env === undefined) return runtime.commit(() => DONE, context);
        const check = landed(
          (await run(env, [...app.land(), "--check"], context)).out,
        );
        if (check.outcome !== "on") {
          app.log(
            "notes: chat " +
              String(id) +
              ": nothing to do, " +
              String(check.outcome) +
              " " +
              String(check.say ?? ""),
          );
          return runtime.commit(() => DONE, context);
        }
        const due = dueAt(kept, Number(check.every ?? 60) * 60_000, quiet);
        if (now < due) return sleep(due);
        const fresh = await read(runtime, kept.through + 1, context);
        if (!fresh.some(app.person)) return runtime.commit(() => DONE, context);
        const prompt = fill(promptFor(app.template, "chat"), [
          [
            "{{previousBoundary}}",
            describePreviousBoundary(await previous(runtime, kept, context)),
          ],
          ["{{tools}}", app.tools],
          ["{{vaultPath}}", app.vaultPath],
        ]);
        return runtime.commit(async (tx: Any) => {
          // While a run is under way the engine waits with the fork, and says where it started.
          const input = {
            name: FORK_NAME,
            description:
              "Writes what is worth keeping from this chat into your notes",
            allow: [...app.allow],
            prompt,
            ...modelOf(check.model),
          };
          return askFork(tx, runtime, input, { startedAt: now, round: 1 });
        }, context);
      },
      ask: async (task: Any, runtime: Any, context: Any) => {
        const { fork, at, startedAt, round, problems } = task.state.checkpoint;
        await runtime.commit(
          (tx: Any) =>
            askFork(
              tx,
              runtime,
              { to: fork, prompt: againPrompt(problems) },
              { at, startedAt, round },
            ),
          context,
        );
      },
      // A note changed on both sides: the fork settles it, as the CLI's child does.
      merge: async (task: Any, runtime: Any, context: Any) => {
        const { fork, at, startedAt, round, ops, run, conflicts } =
          task.state.checkpoint;
        await runtime.commit(
          (tx: Any) =>
            askFork(
              tx,
              runtime,
              { to: fork, prompt: mergePrompt(conflicts) },
              { at, startedAt, round, merge: { ops, run } },
            ),
          context,
        );
      },
      answer: async (task: Any, runtime: Any, context: Any) => {
        const { asked, startedAt, round, merge } = task.state.checkpoint;
        const outcome = (await runtime.outcomes([asked], context))[0];
        const said =
          outcome?.status === "completed"
            ? outcome.result
            : {
                conversation: "",
                state: "failed",
                text: String(outcome?.error?.message ?? outcome?.status),
              };
        const fork = String(said.conversation);
        const at = Number(task.state.checkpoint.at ?? said.at ?? 0);
        await runtime.commit(() => {
          if (said.state !== "answered") {
            app.log(
              "notes: the fork of chat " +
                String(runtime.conversationId) +
                " gave nothing: " +
                said.state +
                " " +
                said.text,
            );
            return go({
              phase: "end",
              fork,
              at,
              startedAt,
              saved: null,
              keep: false,
            });
          }
          // No usable answer is no resolution: the land says once more what is open, and the rounds end it.
          if (merge !== undefined)
            return go({
              phase: "land",
              fork,
              at,
              startedAt,
              round,
              ops: merge.ops,
              tries: 0,
              run: merge.run,
              resolved: JSON.stringify(parseResolved(said.text)),
            });
          const doc = parseAnswer(said.text);
          if (doc === undefined && round < ROUNDS)
            return go({
              phase: "ask",
              fork,
              at,
              startedAt,
              round: round + 1,
              problems: ["the answer was not the JSON object asked for"],
            });
          if (doc === undefined || doc.ops.length === 0)
            return go({
              phase: "end",
              fork,
              at,
              startedAt,
              saved: null,
              keep: doc !== undefined,
            });
          return go({
            phase: "land",
            fork,
            at,
            startedAt,
            round,
            ops: JSON.stringify(doc),
            tries: 0,
          });
        }, context);
      },
      land: async (task: Any, runtime: Any, context: Any) => {
        const { fork, at, startedAt, round, ops, tries, resolved } =
          task.state.checkpoint;
        const env = await runtime.env(context);
        const id =
          task.state.checkpoint.run ??
          "chat-" +
            String(runtime.conversationId) +
            "-" +
            String(runtime.taskId) +
            "-" +
            round;
        const got =
          env === undefined
            ? { outcome: "failed", say: "no environment" }
            : landed(
                (
                  await run(
                    env,
                    [
                      ...app.land(),
                      "--label",
                      app.name.replace(/[^\w.-]/g, "") +
                        "-chat-" +
                        String(runtime.conversationId),
                      "--run",
                      id,
                      "--ops-b64",
                      base64(ops),
                      ...(resolved === undefined
                        ? []
                        : ["--resolved-b64", base64(resolved)]),
                    ],
                    context,
                  )
                ).out,
              );
        await runtime.commit(() => {
          if (got.outcome === "busy" && tries < BUSY_TRIES)
            return {
              status: "sleeping",
              until: runtime.now() + BUSY_MS,
              checkpoint: {
                phase: "land",
                fork,
                at,
                startedAt,
                round,
                ops,
                tries: tries + 1,
                run: id,
                ...(resolved === undefined ? {} : { resolved }),
              },
            };
          if (got.outcome === "ops" && round < ROUNDS)
            return go({
              phase: "ask",
              fork,
              at,
              startedAt,
              round: round + 1,
              problems: [String(got.say ?? "an op does not fit the note")],
            });
          if (got.outcome === "merge" && round < ROUNDS)
            return go({
              phase: "merge",
              fork,
              at,
              startedAt,
              round: round + 1,
              ops,
              run: id,
              conflicts: text64(String(got.conflicts ?? "")),
            });
          const good = got.outcome === "landed";
          if (!good)
            app.log(
              "notes: chat " +
                String(runtime.conversationId) +
                " not landed: " +
                String(got.outcome) +
                " " +
                String(got.say ?? ""),
            );
          const doc = JSON.parse(ops);
          const paths = [
            ...new Set(
              doc.ops.map((op: Any) => op.path ?? op.namespace + "/daily"),
            ),
          ];
          return go({
            phase: "end",
            fork,
            at,
            startedAt,
            keep: good || got.outcome === "nothing",
            saved: good
              ? {
                  paths,
                  sha: String(got.sha ?? ""),
                  where: String(got.where ?? "github"),
                  summary: String(doc.summary ?? ""),
                }
              : null,
          });
        }, context);
      },
      end: async (task: Any, runtime: Any, context: Any) => {
        const { fork, at, startedAt, saved, keep } = task.state.checkpoint;
        const id = runtime.conversationId;
        const spent =
          fork === "" ? {} : await spending(runtime, Number(fork), at, context);
        app.log(
          "notes: chat " +
            String(id) +
            " " +
            JSON.stringify({ saved: saved?.paths ?? [], ...spent }),
        );
        const chat = await runtime.conversation(id, context);
        await runtime.commit(async (tx: Any) => {
          const kept = await tx.doc(KeptDoc, id);
          if (keep) kept.through = at;
          if (saved !== null && saved.sha !== "")
            kept.landed = { commit: saved.sha, through: at };
          kept.doneAt = runtime.now();
          // The line first: a submission can't be made after a task was written in the same commit.
          if (saved !== null && chat !== undefined)
            await chat.admit(tx, {
              type: "write",
              entry: {
                kind: app.name + ":saved",
                data: { ...saved, fork, spent },
              },
              requestId: "pc-notes:" + String(runtime.taskId) + ":saved",
            });
          // Put away, so the list of subagents keeps what is running apart; its name is free for the next run.
          if (fork !== "")
            await tx.createTask(
              ChatFork,
              { to: fork, archive: true },
              {
                ownership: { kind: "conversation" },
                conversationId: id,
                background: true,
              },
            );
          // More was said while this ran: it has a run of its own coming.
          if (keep && kept.ranAt > startedAt)
            await tx.createTask(
              Distill,
              {},
              {
                ownership: { kind: "conversation" },
                conversationId: id,
                background: true,
              },
            );
          return DONE;
        }, context);
      },
    },
    abort: (_task: Any, runtime: Any, context: Any) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  };
  const Distill = { definition };

  /** The last run of this chat that landed, by the message its boundary follows (issue #195: ids are not in the text). */
  async function previous(
    runtime: Any,
    kept: Kept,
    context: Any,
  ): Promise<PreviousDistill | undefined> {
    const landed = kept.landed;
    if (landed === undefined) return undefined;
    const last = (await read(runtime, 0, context))
      .filter(
        (entry) => Number(entry.id) <= landed.through && app.person(entry),
      )
      .at(-1);
    const userMessage = words(last).trim().split("\n")[0] ?? "";
    return {
      commit: landed.commit,
      through: String(landed.through),
      anchor: { userMessage },
    };
  }

  /** What the fork cost, as the provider counted it: its first request, and all of them. */
  async function spending(
    runtime: Any,
    fork: number,
    at: number,
    context: Any,
  ) {
    let seen: Any[] = [];
    await runtime.commit(async (tx: Any) => {
      const items = (
        await tx.scanEntries(
          { conversationId: fork, minEntryId: at + 1, order: "ascending" },
          200,
        )
      ).items;
      seen = items.flatMap((entry: Any) =>
        (entry.model ?? [])
          .filter(
            (one: Any) => one.role === "assistant" && one.usage !== undefined,
          )
          .map((one: Any) => ({ model: one.model, usage: one.usage })),
      );
      return undefined;
    }, context);
    const first = seen[0]?.usage;
    const sum = (key: string) =>
      seen.reduce((all, one) => all + Number(one.usage?.[key] ?? 0), 0);
    return {
      model: String(seen[0]?.model ?? ""),
      requests: seen.length,
      first:
        first === undefined
          ? null
          : {
              input: first.input ?? 0,
              cacheRead: first.cacheRead ?? 0,
              cacheWrite: first.cacheWrite ?? 0,
            },
      all: {
        input: sum("input"),
        cacheRead: sum("cacheRead"),
        cacheWrite: sum("cacheWrite"),
        output: sum("output"),
      },
      cost: seen.reduce(
        (all, one) => all + Number(one.usage?.cost?.total ?? 0),
        0,
      ),
    };
  }
  /** After a run that answered: note the time, and have one task waiting. */
  const Arm: Any = {
    definition: {
      name: app.name + ":arm",
      version: 1,
      initial: () => ({ phase: "arm" }),
      phases: {
        arm: (_task: Any, runtime: Any, context: Any) =>
          runtime.commit(async (tx: Any) => {
            const id = runtime.conversationId;
            // A subagent's chat, and the forks made here, have an owner.
            if ((await tx.conversation(id))?.owner !== undefined) return DONE;
            const kept = await tx.doc(KeptDoc, id);
            kept.ranAt = runtime.now();
            for (const status of [
              "pending",
              "running",
              "sleeping",
              "waiting",
            ]) {
              if (
                (
                  await tx.scanTasks(
                    { conversationId: id, kind: definition.name, status },
                    1,
                  )
                ).items.length > 0
              )
                return DONE;
            }
            await tx.createTask(
              Distill,
              {},
              {
                ownership: { kind: "conversation" },
                conversationId: id,
                background: true,
              },
            );
            return DONE;
          }, context),
      },
      abort: definition.abort,
    },
  };

  return {
    name: app.name + ":distill",
    tasks: [Distill, Arm],
    hooks: [
      {
        task: "pi.generation",
        handlers: { afterRun: () => ({ tasks: [{ task: Arm, input: {} }] }) },
      },
    ],
  };
}
