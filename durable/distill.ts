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
// PLAIN OBJECTS, NO PACKAGE LEFT TO IMPORT: Pi Roam's worker and bb's durable half load the same built file
// (scripts/build-durable.mjs), and the half has no node_modules to import from. What differs per app comes in as App.
import {
  AGENT_FILE_REASON,
  MAIN_NOTE,
  opsProblems,
} from "../extensions/steering/note-rules.ts";
import { chatName } from "../shared/distill/chat-name.ts";
import {
  type KeptPaths,
  keptNoteProblems,
  withoutQuotes,
  writesKeptNote,
} from "../shared/distill/folder-note-ops.ts";
import { parseAnswer, parseResolved } from "../shared/distill/ops.ts";
import {
  describeKeptNotes,
  describePreviousBoundary,
  fill,
  type PreviousDistill,
  paragraph,
  promptFor,
} from "../shared/distill/prompt.ts";
import {
  afterOps,
  mainOps,
  sizeOf,
  tooLong,
} from "../shared/distill/waiting.ts";
import {
  type DistillWait,
  distillWait,
  dueAt,
  latestAt,
} from "../shared/distill/when.ts";

import { type Asks, mainNoteTasks } from "./main-note.ts";

type Any = any;

/** What an app brings: everything the two harnesses do not spell the same. */
export type App = {
  /** The prefix of this app's names ("pc.distill"). */
  readonly name: string;
  /** The landing step in the zone, and how it finds the vault: ["/usr/.../pc-distill-land", "--docs", "/home/x/docs"]. */
  land(): readonly string[];
  /**
   * The command that says which notes a chat gets, and which of them a run keeps: context-tool.mjs or one that answers
   * {"op":"notes"} like it. Without it, or when it fails, a run isn't told about them and may not write into NAPKIN.md.
   */
  notes?(): readonly string[];
  /** How long a chat must be quiet; only a sandbox says it, the rest take the model's cache time (shared/distill/when.ts). */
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
  /**
   * Whether somebody besides the owner may write in this chat just now: `why` it isn't the owner's alone, or `since` when
   * it is. The notes are the owner's, so such a chat isn't saved: asked after each run, before the fork and before the
   * save. `lasting`: the app can't tell later who wrote what, so the chat stays out of the notes for good. Without it the
   * app only can't say so now, and is asked again.
   */
  others?(
    conversationId: unknown,
    store: Any,
    context: Any,
  ): Promise<{ why?: string; lasting?: boolean; since?: number } | undefined>;
  /** The chats' store, for an app that has to be asked before a run's first request too: one that fails has no end here. */
  store?(): Any;
  /** Whether this chat is a helper's, for an app whose helpers' chats have no owner in the store (bb). */
  helper?(conversationId: unknown): Promise<boolean>;
  /**
   * What the person typed in an entry of theirs, and what else their message holds: attached files, other people's
   * words, a filled-in template. Without it, or when it can't tell, nothing in the message counts as their word.
   */
  typed?(entry: Any): { typed: string; rest: readonly Any[] } | undefined;
  /** The chat's name and address, for the notes. */
  chat(conversationId: unknown): { readonly name: string; readonly id: string };
  /** After a line about the notes is in the chat, for an app that shows its lines in a way of its own (bb). */
  told?(conversationId: unknown, line: Any): void;
  /**
   * The task that copies the chat and asks the copy, for an app without the subagent engine: the same input and result as
   * pc.subagents.chat-fork. The app registers it.
   */
  readonly fork?: Any;
  /** Whether this person is the one the notes belong to: only they can allow a vault nobody allowed yet. */
  owner?(person: string, context: Any): Promise<boolean>;
  /** Has a change of NAPKIN.md asked, which then waits for the owner's yes. Without it such a change is saved as any other. */
  readonly asks?: Asks;
  /** Said to the person who asks for a run in a chat whose machine doesn't have the landing step. */
  readonly elsewhere?: string;
  log(message: string): void;
};

/**
 * The names one save wrote into the owner's vault, and where they landed. THE OWNER'S, and never in the chat's entries: a
 * chat can be shared with somebody who reads it and is not the owner, and what travels in an entry's data reaches every
 * browser that shows the chat. The entries carry the state of a save (when, and whether it failed); these are answered to
 * the owner alone, from the chat's own document (roam/distill/worker.ts).
 */
export type SavedNote = {
  at: number;
  paths: string[];
  days?: string[];
  starts?: string[];
  sha?: string;
  root?: string;
};

/** How many saves' names a chat keeps: the owner's page shows the one its line is about, and the older lines after it. */
const SAVED_KEPT = 50;

/** What a chat remembers of its notes. A chat a person forks takes it along: what was saved is saved. */
type Kept = {
  through: number;
  /** When the last run of the distill ended. */
  doneAt: number;
  /** When the agent last answered, and when its last request started: from there the prompt cache counts. */
  ranAt: number;
  activeAt: number;
  /** The vault's distill.intervalMinutes, as the landing step said it at the last run. */
  every?: number;
  landed?: { commit: string; through: number };
  /** Whether a person turned the automatic distill off in this chat; one asked for by hand still runs. */
  off?: boolean;
  /** Somebody besides the owner may have written here: never saved, also after they left. A fork takes it along. */
  others?: boolean;
  /** Somebody wrote here when the app couldn't say whether the owner is alone: the first time, until it can. */
  unsure?: number;
  /** The vault a person was asked about here, before anything is written into it, and when. */
  asked?: { root: string; at: number; chat: string };
  /** Why the last run saved nothing, as the chat was told; the same words are not said twice in a row. */
  failed?: string;
  /** Runs in a row that saved nothing though they should have, and the person's newest message at the last of them. */
  failures?: { count: number; heard: number };
  /**
   * The last run read the chat while it was still working on the person's message with this entry id: what the work comes
   * to is worth a run of its own, though nobody said anything new.
   */
  cut?: number;
  /** The names of the last few saves, newest last: the owner's line reads them here, never from the chat's entries. */
  recent?: SavedNote[];
  /**
   * The words of the last few lines, which the chat's own lines do not carry: a landing step's sentence can hold the
   * vault's folder and the note's path, and the chat's entries reach every browser that shows it. The owner's line reads
   * them from here, by the instant its own line carries.
   */
  words?: { at: number; words: string }[];
};

/** How many lines' words a chat keeps: the owner reads them by the instant the line in the chat carries. */
const WORDS_KEPT = 20;

/**
 * One run: its fork (none yet: ""), the entry it reads up to, the person's newest message in it, and how much of the
 * time its fork may take is left.
 */
type Run = {
  fork: string;
  at: number;
  heard: number;
  startedAt: number;
  leftMs: number;
  round: number;
  /** The vault --check named for this run, when it did: every call of the run lands there. */
  vault?: string;
  /** The notes chats start with that this run keeps, when the fork was told about them, and which were too long then. */
  kept?: KeptPaths;
  /** Where the vault is, and what NAPKIN.md would say after the yes this waits for. */
  home?: string;
  waits?: { was: string; to: string };
  /** What the fork's first request paid again of the chat's cached prompt, as the engine measured it. */
  miss?: Any;
  /** The run's own limit in minutes, as the vault sets it (`--check`'s max): what its line says when the time comes. */
  cap?: number;
};
type State =
  | { phase: "wait"; held?: number }
  | (Run & { phase: "ask"; problems: string[] })
  | (Run & { phase: "merge"; ops: string; id: string; conflicts: string })
  | (Run & {
      phase: "answer";
      asked: number;
      /** The run's own time as a task beside the wait, and when it is due: see `askFork`. */
      due?: number;
      dueAt?: number;
      merge?: { ops: string; id: string };
    })
  | (Run & {
      phase: "land";
      ops: string;
      /** The land's own id: a settled conflict goes on with the same one, new ops get a new one. */
      id: string;
      resolved?: string;
      /** Times somebody was writing, and times it could not be saved at all. */
      tries: number;
      late: number;
      /** Times the chat could not be saved because it may not be the owner's just now. */
      held?: number;
    })
  | (Run & { phase: "end"; saved: Any; keep: boolean; failed?: string });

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

/** Asked for again so soon after the question, it is the same press and no answer to it. */
const PRESS_MS = 2_000;

/** After so many runs in a row that failed, a chat waits for the person's next message: each costs a model's work. */
const FAILURES = 3;
/** The harness's own task that is a chat's run, from its first request to its last. */
const GENERATION = "pi.generation";
/** How often a chat in the middle of its work is looked after. */
const ARM_MS = 5 * 60_000;
const BUSY_MS = 60_000;
const BUSY_TRIES = 30;
/** The same for a save without a note of this chat: the next save carries those edits anyway. */
const CARRY_TRIES = 3;
/** How often a chat that isn't the owner's just now is asked about again: after a restart the app may not know yet. */
const HELD_TRIES = 5;
const ROUNDS = 3;
/** How long a copy stopped by the run's own time is waited for before the run goes on: its mark is durable, so it ends when it can. */
const ABORT_MS = 30_000;
/** How long past the run's own limit its copy is given: a copy that keeps its own limit stops itself, and says its own words, before this. */
const DUE_GRACE_MS = 2 * 60_000;
/** A save that fails is tried again after 5, 10, 20, 40 and then every 60 minutes, for a day. */
const LATE_TRIES = 26;
export const lateMs = (late: number): number =>
  Math.min(60, 5 * 2 ** late) * 60_000;

const DONE = {
  status: "terminal",
  outcome: { status: "completed", result: null },
} as const;
/** The harness reads an answer from a task asked for in the middle of a run: an empty one lets the run go on. */
const ARMED = {
  status: "terminal",
  outcome: { status: "completed", result: {} },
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

/** The landing step's one line, as its fields; what it said instead, when there is none. */
export function landed(out: string, err = ""): Record<string, string> {
  const line = out
    .split("\n")
    .find((one) => one.startsWith("pc-distill-land "));
  if (line === undefined) {
    const why = err.trim().split("\n").at(-1)?.slice(0, 200) ?? "";
    return {
      outcome: "failed",
      say: "the landing step said nothing" + (why === "" ? "" : ": " + why),
    };
  }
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

/** The vault that --check found for this chat: the line's last word, to its end, because a path can have spaces. */
export function vaultOf(out: string): string | undefined {
  return /^pc-distill-land .*? vault=(\/.*)$/m.exec(out)?.[1];
}

/** The notes this chat's run keeps, when the vault it reads is the one the run saves into. */
async function keptOf(
  env: Any,
  command: readonly string[] | undefined,
  vault: string,
  context: Any,
): Promise<
  | {
      notes: { path: string; exists: boolean }[];
      long: string[];
      texts: Record<string, string>;
    }
  | undefined
> {
  if (command === undefined) return undefined;
  const { out } = await run(env, [...command, '{"op":"notes"}'], context);
  try {
    const { kept } = JSON.parse(out.trim().split("\n").at(-1) ?? "");
    return kept?.vault === vault
      ? {
          notes: kept.notes.map((one: Any) => ({
            path: String(one.path),
            exists: one.exists === true,
          })),
          long: kept.long.map(String),
          texts: kept.texts ?? {},
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The landing step's call for this run: the vault --check named, when it named one, as a positional argument. */
function withVault(
  land: readonly string[],
  vault: string | undefined,
  args: readonly string[],
): string[] {
  return [...land, ...(vault === undefined ? [] : [vault]), ...args];
}

/** When the last request of these entries (newest first) started; `now` when none of them says. */
export function lastRequestAt(entries: readonly Any[], now: number): number {
  for (const entry of entries)
    for (const one of [...(entry.model ?? [])].reverse())
      if (one.role === "assistant" && one.timestamp > 0)
        return Math.min(Number(one.timestamp), now);
  return now;
}

/** When the first request of these entries (oldest first) started; 0 when none of them says. */
export function firstRequestAt(entries: readonly Any[]): number {
  for (const entry of entries)
    for (const one of entry.model ?? [])
      if (one.role === "assistant" && one.timestamp > 0)
        return Number(one.timestamp);
  return 0;
}

/**
 * Whether the chat was still working at the newest of these entries (newest first), and on which message of the person:
 * its entry id, 0 when it had answered, none when older entries must say (`begun` goes with them). A request cut off is
 * not an answer.
 */
export function workingOn(
  entries: readonly Any[],
  person: (entry: Any) => boolean,
  begun = false,
): { id?: number; begun: boolean } {
  let working = begun;
  for (const entry of entries) {
    if (person(entry)) return { id: Number(entry.id), begun: true };
    if (working) continue;
    for (const one of [...(entry.model ?? [])].reverse()) {
      if (one.role === "toolResult") working = true;
      if (one.role !== "assistant") continue;
      if (one.stopReason === "aborted" || one.stopReason === "error") continue;
      const calls =
        Array.isArray(one.content) &&
        one.content.some((part: Any) => part?.type === "toolCall");
      if (!calls) return { id: 0, begun: false };
      working = true;
    }
  }
  return { begun: working };
}

/** These entries (oldest first) up to the last request, when a tool call of it has no result yet. */
export function wholeRounds(entries: readonly Any[]): readonly Any[] {
  const results = new Set<unknown>();
  for (let at = entries.length - 1; at >= 0; at--)
    for (const one of entries[at].model ?? []) {
      if (one.role === "toolResult") results.add(one.toolCallId);
      if (one.role !== "assistant") continue;
      if (one.stopReason === "aborted" || one.stopReason === "error") continue;
      const open =
        Array.isArray(one.content) &&
        one.content.some(
          (part: Any) => part?.type === "toolCall" && !results.has(part.id),
        );
      return open ? entries.slice(0, at) : entries;
    }
  return entries;
}

/**
 * Whether there is something to read: a new message of the person (`heard`, 0 for none), and after too many failures
 * in a row one that is newer than the last of them.
 */
export function mayRun(
  kept: { failures?: { count: number; heard: number } },
  heard: number,
): boolean {
  if (heard === 0) return false;
  return (kept.failures?.count ?? 0) < FAILURES
    ? true
    : heard > (kept.failures?.heard ?? 0);
}

/**
 * A run's name in its vault, which several chats of several sessions share: conversation numbers start anew in each. The
 * session's id is whole: the commit carries this name, and from it Docs says which chat a line of a note came from.
 */
export const runName = (
  session: string,
  conversation: unknown,
  task: unknown,
): string =>
  [
    "chat",
    session.replace(/[^A-Za-z0-9-]+/g, "").slice(-36),
    conversation,
    task,
  ].join("-");

/**
 * The day's notes a landed run wrote, inside the vault: napkin names them by the vault's own settings, so they are read
 * from its commit. They are what the commit changed and no op named. None when the commit isn't this run's.
 */
export function dayNotes(
  ops: readonly { op?: string; path?: string; namespace?: string }[],
  land: string,
  shown: string,
): string[] {
  const [run = "", ...files] = shown.split("\n").map((one) => one.trim());
  if (run !== land) return [];
  const named = new Set(ops.map((op) => op.path));
  const folders = ops
    .filter((op) => op.op === "daily")
    .map((op) => op.namespace + "/");
  return files.filter(
    (file) =>
      file.endsWith(".md") &&
      !named.has(file) &&
      folders.some((folder) => file.startsWith(folder)),
  );
}

/**
 * Which of the notes that new chats start with a landed run changed. An op alone doesn't say it: napkin adds no line that
 * is there already, and `work/Shop.md` is another note than `work/shop.md`. A vault that is a folder of its repository has
 * its notes further down in the commit.
 */
export function startNotes(
  ops: readonly { path?: string }[],
  notes: readonly string[],
  land: string,
  shown: string,
): string[] {
  const [run = "", ...files] = shown.split("\n").map((one) => one.trim());
  if (run !== land) return [];
  return notes.filter(
    (note) =>
      ops.some((op) => op.path === note) &&
      files.some((file) => file === note || file.endsWith(`/${note}`)),
  );
}

/** Whether this path in a repository, whose folder the vault can be, is one of these notes. */
const isOneOf = (notes: readonly string[], path: string): boolean =>
  notes.some((note) =>
    `/${path}`.toLowerCase().endsWith(`/${note}`.toLowerCase()),
  );

/** Whether a landing stopped at a conflict in one of these notes. A note's own line can look like a note's name there: then it counts as one. */
export const inConflict = (
  got: { readonly [field: string]: string },
  notes: readonly string[],
): boolean =>
  got.outcome === "merge" &&
  text64(String(got.conflicts ?? ""))
    .split("\n")
    .some((line) => line.startsWith("=== ") && isOneOf(notes, line.slice(4)));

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

/** The landing step with texts it reads from files: an argument has a size limit that a few notes reach. */
async function landWith(
  env: Any,
  argv: readonly string[],
  files: Readonly<Record<string, string | undefined>>,
  context: Any,
): Promise<Record<string, string>> {
  const made: string[] = [];
  try {
    const more: string[] = [];
    for (const [flag, text] of Object.entries(files)) {
      if (text === undefined) continue;
      const file = await env.createTempFile({ prefix: "pc-distill-" }, context);
      if (file?.ok !== true)
        return { outcome: "failed", say: "no room for a file" };
      made.push(file.value);
      const wrote = await env.writeFile(file.value, text, context);
      if (wrote?.ok !== true)
        return { outcome: "failed", say: "no room for a file" };
      more.push(flag, file.value);
    }
    const { out, err } = await run(env, [...argv, ...more], context);
    return landed(out, err);
  } finally {
    for (const file of made) await env.remove(file, { force: true }, context);
  }
}

/** A chat's name as napkin takes a label: one line, no path sign, no secret: a commit's title holds it. */
export function labelOf(name: string, id: string): string {
  return chatName(name, 80) || "chat " + id;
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
  const Fork = app.fork ?? ChatFork;
  /** The person's message whose work was not done at the entry `at`, up to which a run read; 0 when it was. */
  const cutAt = async (runtime: Any, at: number, context: Any) => {
    let cursor: Any;
    let begun = false;
    do {
      const page: Any = await runtime.entries(
        { order: "descending", maxEntryId: at },
        200,
        cursor,
        context,
      );
      const on = workingOn(page.items, app.person, begun);
      if (on.id !== undefined) return on.id;
      begun = on.begun;
      cursor = page.next;
    } while (cursor !== undefined);
    return 0;
  };
  /** What a conversation remembers; a fork starts with nothing. */
  const KeptDoc = {
    definition: {
      kind: app.name + ":distilled",
      version: 1,
      scope: "conversation",
      history: "latest",
      fork: "current",
      initial: (): Kept => ({ through: 0, doneAt: 0, ranAt: 0, activeAt: 0 }),
      checkpointWhen: () => true,
    },
  };
  /**
   * Asks the engine for a fork, or for one more answer of it, and parks until that is there — or until this run's own
   * time is over, whichever comes first. The copy's own time is the fork's (`forMs`); this is the run's, and it is what
   * a copy that never settles can no longer take away.
   */
  const askFork = async (
    tx: Any,
    runtime: Any,
    input: Any,
    one: Run,
    merge?: { ops: string; id: string; both?: string },
  ) => {
    const id = await tx.createTask(
      Fork,
      { ...input, forMs: one.leftMs },
      {
        ownership: { kind: "task", taskId: runtime.taskId },
        conversationId: runtime.conversationId,
      },
    );
    // A join of both, so the run wakes the moment either is there: policy "any", never "allSettled" (which would need
    // the parked one too).
    const due = await armDue(
      tx,
      runtime,
      runtime.now() + Math.max(1, one.leftMs) + DUE_GRACE_MS,
    );
    return {
      status: "waiting",
      on: [id, due.on],
      policy: "any",
      checkpoint: {
        ...one,
        phase: "answer",
        asked: Number(id),
        due: due.task,
        dueAt: due.at,
        ...(merge === undefined ? {} : { merge }),
      },
    };
  };
  /** How long this chat must be quiet, by its own model, and the least and the longest time between two runs. */
  const waitOf = async (
    runtime: Any,
    intervalMinutes: number | undefined,
    context: Any,
  ): Promise<DistillWait> => {
    let model: Any;
    try {
      const named = (await runtime.agent(context))?.model;
      model = runtime.models?.getModel?.(named?.provider, named?.modelId);
    } catch (error) {
      app.log("notes: this chat's model is not known: " + String(error));
    }
    const wait = distillWait({ cwd: "/", model, intervalMinutes });
    return app.quietMs === undefined ? wait : { ...wait, quietMs: app.quietMs };
  };
  /** Whether this chat must stay out of the notes: just now, or for good because it may hold somebody else's words. */
  const barred = async (
    store: Any,
    context: Any,
    id: unknown = store.conversationId,
    /** When the message was written that a request is about to carry. */
    written?: number,
  ): Promise<"now" | "ever" | undefined> => {
    const kept: Kept | undefined = await store.snapshot(KeptDoc, id, context);
    if (kept?.others === true) return "ever";
    const { why, lasting, since } =
      (await app.others?.(id, store, context)) ?? {};
    const set = (change: (doc: Any) => void) =>
      store.commit(async (tx: Any) => {
        change(await tx.doc(KeptDoc, id));
        return undefined;
      }, context);
    const unsure = kept?.unsure;
    if (why !== undefined && lasting !== true) {
      if (written !== undefined && unsure === undefined)
        await set((doc) => {
          doc.unsure = written;
        });
      return "now";
    }
    if (why === undefined) {
      if (unsure === undefined) return undefined;
      // Alone now, and nobody came or went since that message: then it was the owner's too.
      if (since !== undefined && since < unsure) {
        await set((doc) => {
          delete doc.unsure;
        });
        return undefined;
      }
    }
    await set((doc) => {
      doc.others = true;
    });
    app.log(
      "notes: chat " +
        String(id) +
        " stays out of them: " +
        (why ?? "somebody else may have written in it"),
    );
    return "ever";
  };
  /** The run's own name: its place among the runs that may go at once, and its trailer in the commit. */
  const idOf = (runtime: Any): string =>
    runName(
      app.chat(runtime.conversationId).id,
      runtime.conversationId,
      runtime.taskId,
    );
  /**
   * The key a line is written under. A store takes one submission per request id and writes nothing for a
   * repeat, so two different sentences must not come under one key: the second would be dropped while the
   * chat remembered it as told.
   */
  const keyOf = (text: string): string => {
    let hash = 0;
    for (let at = 0; at < text.length; at++)
      hash = (hash * 31 + text.charCodeAt(at)) | 0;
    return "late:" + (hash >>> 0).toString(36);
  };
  /** The line in the chat: what was saved, or why nothing was. */
  const tell = async (
    tx: Any,
    chat: Any,
    runtime: Any,
    key: string,
    data: Any,
  ) =>
    chat?.admit(tx, {
      type: "write",
      entry: { kind: app.name + ":saved", data },
      requestId: "pc-notes:" + String(runtime.taskId) + ":" + key,
    });

  /** The names a save wrote, into the chat's own document: a line in the chat carries state only (SavedNote). */
  const keepNames = async (
    tx: Any,
    chat: Any,
    names: SavedNote,
  ): Promise<void> => {
    const doc = await tx.doc(KeptDoc, chat.id);
    doc.recent = [...(doc.recent ?? []), names].slice(-SAVED_KEPT);
  };
  /** What a line said, into the document: its words can name the vault's folder or a note, and an entry reaches every
   *  browser that shows the chat. The owner's line reads them back by the instant it carries. */
  const keepWords = (doc: Any, at: number, words: string): void => {
    doc.words = [
      ...(doc.words ?? []),
      { at, words: String(words).slice(0, 400) },
    ].slice(-WORDS_KEPT);
  };
  const main =
    app.asks === undefined
      ? undefined
      : mainNoteTasks({
          name: app.name,
          asks: app.asks,
          log: (message) => app.log(message),
          tell,
          // An approved change of NAPKIN.md is a save like any other: its line says so, its note and path stay in the
          // chat's document (SavedNote).
          keep: (tx: Any, chat: Any, names: Any) => keepNames(tx, chat, names),
          // The same for what a line said: the words can name a note, so they stay in the chat's document.
          word: async (tx: Any, chat: Any, at: number, words: string) => {
            keepWords(await tx.doc(KeptDoc, chat.id), at, words);
          },
          read: async (env, file, context) => {
            const got = await run(
              env,
              ["sh", "-c", 'if [ -e "$1" ]; then cat -- "$1"; fi', "sh", file],
              context,
            );
            if (got.code !== 0) throw new Error("the note can't be read");
            return got.out;
          },
          land: (env, vault, id, what, context) => {
            const land = app.land();
            return landWith(
              env,
              // One that looks for the vault itself takes no path.
              withVault(land, land.includes("--docs") ? undefined : vault, [
                "--label",
                labelOf(app.chat(id).name, String(id)),
                ...(what === undefined
                  ? []
                  : ["--run", what.run, "--through", String(id) + "-0"]),
              ]),
              { "--ops-file": what?.ops },
              context,
            ).then(({ root, conflicts, ...got }) => ({
              ...got,
              root: text64(root ?? ""),
              conflicts: text64(conflicts ?? ""),
            }));
          },
        });

  /**
   * A RUN THIS CHAT STILL OWES: its notes were promised and not written yet. The marker is in the task's own INPUT, the
   * durable record a harness reads, so a harness that ends a session can end this run through its own abort handler
   * instead of leaving it parked, and it names no plugin of its own. A job that ends, or has nothing in hand, ends
   * silently: only a run under way has words to say.
   */
  const OWED = { owed: true } as const;
  /**
   * What an ended run says in its chat, when it had work in hand: those notes were never written, and nobody is going
   * to. The words are the run's, not the harness's, so the harness names no plugin.
   */
  const ENDED_WORDS = "writing them did not finish";
  /**
   * A run a harness ends says its line, then ends. It says nothing when it has nothing in hand: still waiting for its
   * turn (`wait`), or already written — the notes are landed by the end phase's own command BEFORE it commits `saved`,
   * so this checkpoint can carry notes that are in the vault, and those are never called unsaved. The line is false in no
   * case the handler can reach; that is what lets it be written without knowing whether the chat was archived.
   */
  const endRun = async (
    task: Any,
    runtime: Any,
    context: Any,
  ): Promise<void> => {
    const busy =
      task.state?.checkpoint?.phase !== "wait" &&
      task.state?.checkpoint?.saved == null;
    const chat = busy
      ? await runtime.conversation(runtime.conversationId, context)
      : undefined;
    await runtime.commit(async (tx: Any) => {
      // The line first: a submission cannot follow a table written in the same commit.
      if (chat !== undefined) {
        const at = Date.now();
        // State in the chat, the words in its document: the same shape every other line of this plugin has.
        await tell(tx, chat, runtime, keyOf(ENDED_WORDS), {
          at,
          failed: true,
        });
        keepWords(
          await tx.doc(KeptDoc, runtime.conversationId),
          at,
          ENDED_WORDS,
        );
      }
      return { status: "terminal", outcome: { status: "aborted" } };
    }, context);
    if (chat !== undefined)
      app.told?.(runtime.conversationId, { failed: ENDED_WORDS });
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
          activeAt: 0,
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
        const wait = await waitOf(runtime, kept.every, context);
        // The first entries no run has read: a run that failed leaves them unread.
        const unread = await runtime.entries(
          { order: "ascending", minEntryId: kept.through + 1 },
          50,
          undefined,
          context,
        );
        // What the chat asked since the last run ended counts too: one that works for an hour is not quiet meanwhile.
        const newest = await runtime.entries(
          { order: "descending" },
          50,
          undefined,
          context,
        );
        const times = {
          activeAt: Math.max(
            kept.activeAt,
            Math.min(now, firstRequestAt(newest.items)),
          ),
          ranAt: kept.doneAt,
          triedAt: kept.doneAt,
          unsavedAt: firstRequestAt(unread.items),
        };
        const due = dueAt(times, wait);
        // Asked for by hand: at once, whatever was said and by whom, as /distill does in the pi CLI.
        const asked = task.input?.now === true;
        if (kept.off === true && !asked)
          return runtime.commit(() => DONE, context);
        if (!asked && now < due) return sleep(due);
        // A chat that works is not quiet, however long its tool takes: it is read at the interval's end, as in the pi CLI.
        let working = false;
        await runtime.commit(async (tx: Any) => {
          working = (await alive(tx, id, GENERATION)).length > 0;
          return undefined;
        }, context);
        const latest = latestAt(times, wait);
        if (!asked && working && now < latest)
          return sleep(Math.min(latest, now + BUSY_MS));
        const bar = await barred(runtime, context);
        const held = Number(task.state.checkpoint.held ?? 0) + 1;
        if (bar === "ever" || (bar === "now" && held > HELD_TRIES))
          return runtime.commit(() => DONE, context);
        if (bar === "now")
          return runtime.commit(
            () => ({
              status: "sleeping",
              until: now + BUSY_MS,
              checkpoint: { phase: "wait", held },
            }),
            context,
          );
        const fresh = await read(runtime, kept.through + 1, context);
        // The fork starts before a round whose calls have no result, so that round alone is nothing to read: not yet in
        // a chat that works, never in one whose answer was cut off there.
        const readable = wholeRounds(fresh);
        const heard =
          Number(readable.filter(app.person).at(-1)?.id ?? 0) ||
          (firstRequestAt(readable) > 0 ? (kept.cut ?? 0) : 0);
        if (!asked && heard === 0 && working && readable.length < fresh.length)
          return sleep(now + BUSY_MS);
        if (!asked && !mayRun(kept, heard))
          return runtime.commit(() => DONE, context);
        const env = await runtime.env(context);
        if (env === undefined) return runtime.commit(() => DONE, context);
        const look = await run(env, [...app.land(), "--check"], context);
        let check = landed(look.out, look.err);
        if (
          app.elsewhere !== undefined &&
          (look.code === 127 || look.err.includes("Cannot find module"))
        )
          check = { outcome: "refused", say: app.elsewhere };
        // The vault's own switch: off, a run comes only by hand. A landing step that doesn't say has looked itself.
        if (!asked && check.auto === "no")
          return runtime.commit(() => DONE, context);
        if (check.outcome === "ask") {
          // Nobody allowed this vault yet: the person is told what a run does there, and asking for one again allows it.
          const root = text64(String(check.root ?? ""));
          const pressed = Number(task.input?.at ?? 0);
          const by = String(task.input?.by ?? "");
          if (
            asked &&
            (by === "" || (await app.owner?.(by, context)) !== true)
          ) {
            const chat = await runtime.conversation(id, context);
            return runtime.commit(async (tx: Any) => {
              await say(
                tx,
                chat,
                "Distill has not written into these notes yet, and only the owner of this Pi can allow it.",
              );
              return DONE;
            }, context);
          }
          if (
            asked &&
            // A branch takes the question along, also when it starts before it: there nobody read it.
            kept.asked?.chat === String(id) &&
            kept.asked.root === root &&
            pressed > kept.asked.at + PRESS_MS
          ) {
            const allow = await run(env, [...app.land(), "--allow"], context);
            check = landed(allow.out, allow.err);
          } else {
            const tells = asked || check.told !== "yes";
            const words = String(check.say ?? "");
            const chat = tells
              ? await runtime.conversation(id, context)
              : undefined;
            if (tells) await run(env, [...app.land(), "--told"], context);
            return runtime.commit(async (tx: Any) => {
              if (tells) {
                await say(tx, chat, words);
                (await tx.doc(KeptDoc, id)).asked = {
                  root,
                  at: runtime.now(),
                  chat: String(id),
                };
              }
              return DONE;
            }, context);
          }
        }
        // A CHECK THAT REFUSES IS A SAVE THAT DID NOT HAPPEN (#9023). The landing step's own sentence
        // goes into the chat it belongs to through the line every other refusal uses, and the try comes
        // again on the interval. Until this, a save nobody pressed only wrote a log line, and a person
        // lost notes without being told.
        if (check.outcome === "refused" && check.repo === "1" && !asked) {
          const words = String(check.say ?? check.outcome);
          const chat = await runtime.conversation(id, context);
          app.log("notes: chat " + String(id) + " not saved: " + words);
          let line: Any;
          let worded: Any;
          await runtime.commit(async (tx: Any) => {
            const kept1 = await tx.doc(KeptDoc, id);
            // Once per refusal, not once per try: the same words twice would be a pile.
            if (kept1.failed !== words) {
              const at = Date.now();
              // The line says it failed, the document keeps why (the words name the vault and the note).
              line = { at, failed: true, again: true };
              await tell(tx, chat, runtime, keyOf(words), line);
              kept1.failed = words;
              keepWords(kept1, at, words);
              // What an app that keeps a line of its own says (bb): it is not in the chat, so it may carry the words.
              worded = { at, failed: words, again: true };
            }
            return undefined;
          }, context);
          if (worded !== undefined) app.told?.(id, worded);
          // The try is the vault interval, and this task keeps it: the line says "tried again by
          // itself", so the task sleeps until then rather than ending and hoping for a later run.
          return sleep(now + wait.latestMs);
        }
        if (check.outcome !== "on") {
          const chat = asked
            ? await runtime.conversation(id, context)
            : undefined;
          app.log(
            "notes: chat " +
              String(id) +
              ": nothing to do, " +
              String(check.outcome) +
              " " +
              String(check.say ?? ""),
          );
          return runtime.commit(async (tx: Any) => {
            if (asked)
              await say(
                tx,
                chat,
                "Distill can't run here: " +
                  String(check.say ?? check.outcome) +
                  ".",
              );
            return DONE;
          }, context);
        }
        // One run of a chat at a time: one asked for by hand may be under way.
        let other = false;
        await runtime.commit(async (tx: Any) => {
          other = await underWay(tx, id);
          return undefined;
        }, context);
        if (other) return sleep(now + BUSY_MS);
        // A landing step that answers with root finds the vault by itself and takes no path.
        const vault = check.root === undefined ? vaultOf(look.out) : undefined;
        // At most so many at once in this vault, as in the pi CLI (distill.maxParallel).
        const claim = await run(
          env,
          withVault(app.land(), vault, ["--claim", idOf(runtime)]),
          context,
        );
        if (landed(claim.out, claim.err).outcome === "busy")
          return sleep(now + BUSY_MS);
        const vaultPath =
          check.root === undefined
            ? (vaultOf(look.out) ?? app.vaultPath)
            : text64(check.root);
        const notes = await keptOf(env, app.notes?.(), vaultPath, context);
        const prompt = fill(promptFor(app.template, "chat"), [
          [
            "{{previousBoundary}}",
            describePreviousBoundary(await previous(runtime, kept, context)),
          ],
          paragraph("{{keptNotes}}", describeKeptNotes(notes)),
          ["{{tools}}", app.tools],
          ["{{vaultPath}}", vaultPath],
        ]);
        let late = false;
        await runtime.commit(async (tx: Any) => {
          // Two that were due at once both came this far: the first one here has the chat.
          late = await underWay(tx, id);
          if (late) return undefined;
          const every = Number(check.every);
          if (every > 0) (await tx.doc(KeptDoc, id)).every = every;
          // While the chat works, the engine starts behind its last whole round of tool calls, and says where.
          const input = {
            name: FORK_NAME,
            description:
              "Writes what is worth keeping from this chat into your notes",
            allow: [...app.allow],
            prompt,
            ...modelOf(check.model),
          };
          return askFork(tx, runtime, input, {
            fork: "",
            at: 0,
            heard,
            startedAt: now,
            leftMs: Number(check.max ?? 10) * 60_000,
            cap: Number(check.max ?? 10),
            round: 1,
            home: vaultPath,
            ...(vault === undefined ? {} : { vault }),
            ...(notes === undefined
              ? {}
              : {
                  kept: {
                    notes: notes.notes.map(({ path }) => path),
                    long: notes.long,
                    texts: notes.texts,
                  },
                }),
          });
        }, context);
        if (!late) return;
        await run(
          env,
          withVault(app.land(), vault, ["--release", idOf(runtime)]),
          context,
        );
        return sleep(now + BUSY_MS);
      },
      ask: async (task: Any, runtime: Any, context: Any) => {
        const { problems, ...one } = task.state.checkpoint;
        await runtime.commit(
          (tx: Any) =>
            askFork(
              tx,
              runtime,
              { to: one.fork, prompt: againPrompt(problems) },
              one,
            ),
          context,
        );
      },
      // A note changed on both sides: the fork settles it, as the CLI's child does.
      merge: async (task: Any, runtime: Any, context: Any) => {
        const { ops, id, conflicts, ...one } = task.state.checkpoint;
        await runtime.commit(
          (tx: Any) =>
            askFork(
              tx,
              runtime,
              { to: one.fork, prompt: mergePrompt(conflicts) },
              one,
              { ops, id },
            ),
          context,
        );
      },
      answer: async (task: Any, runtime: Any, context: Any) => {
        const { asked, due, dueAt, merge, ...before } = task.state.checkpoint;
        // THE WAIT HAS TWO HALVES (`askFork`): the copy, and this run's own time. Whichever brought it here, the other is
        // done with: a copy still at work when the time is over is stopped, and the run is over either way. The copy's
        // own record is read either way: one stopped here has no result, and its record says where it worked.
        const copy = await runtime.getTask(asked, context);
        const done = copy?.state?.status === "terminal";
        const at = Number(dueAt ?? 0);
        /** The run's own time is over. A copy that keeps its own limit stops itself, and says so, before this. */
        const over = at > 0 && at <= runtime.now();
        const late = !done && over;
        if (late) {
          // A copy still at work here is stopped, and the wait for that is bounded too: one whose own abort is stuck
          // must not hold the run. The mark is durable, so the copy ends when it can.
          await Promise.race([
            runtime.abortOwned(asked, context),
            new Promise((reach) => runtime.setTimer(reach, ABORT_MS)),
          ]);
        }
        if (due !== undefined && (done || late))
          await runtime.abortOwned(due, context);
        // Its time's own task ended for a reason of its own while the copy works on: the same wait again, with what is
        // left of the time. Never a run that says its time is over when it isn't.
        if (!done && !late)
          return runtime.commit(async (tx: Any) => {
            const again = await armDue(
              tx,
              runtime,
              at > 0 ? at : runtime.now() + Math.max(1, before.leftMs),
            );
            return {
              status: "waiting",
              on: [asked, again.on],
              policy: "any",
              checkpoint: {
                ...task.state.checkpoint,
                due: again.task,
                dueAt: again.at,
              },
            };
          }, context);
        // One stopped above may not have ended yet: whether it did is read again here, never assumed.
        const ended =
          (await runtime.getTask(asked, context))?.state?.status === "terminal";
        const outcome = ended
          ? (await runtime.outcomes([asked], context))[0]
          : undefined;
        const said =
          outcome?.status === "completed"
            ? outcome.result
            : {
                conversation: "",
                state: "failed",
                text: String(
                  outcome?.error?.message ??
                    outcome?.status ??
                    "it was stopped",
                ),
              };
        // A copy stopped here has no result to say where it worked: both engines keep the copy's conversation in the
        // copy's own checkpoint, and the end needs it to put the copy away and to count what it spent.
        const there = copy?.state?.checkpoint ?? {};
        const one: Run = {
          ...before,
          fork: String(said.conversation || before.fork || there.fork || ""),
          at: Number(before.at || (said.at ?? 0) || (there.at ?? 0)),
          leftMs: Math.max(1, before.leftMs - Number(said.tookMs ?? 0)),
          ...(said.miss === undefined ? {} : { miss: said.miss }),
        };
        const { kept } = one;
        const { said: wrote, foreign } =
          kept !== undefined &&
          merge === undefined &&
          writesKeptNote(parseAnswer(String(said.text))?.ops, kept.notes)
            ? await whoSaid(runtime, Number(one.fork), one.at, context)
            : { said: [], foreign: [] };
        /** NAPKIN.md as this run read it, and its ops in it. */
        const was = kept?.texts?.[MAIN_NOTE] ?? "";
        const mainAfter = (ops: unknown[]) => {
          const [main] = mainOps(ops as Any[]);
          return app.asks === undefined || main.length === 0
            ? undefined
            : afterOps(was, main);
        };
        const mainProblems = (ops: unknown[]): string[] => {
          const after = mainAfter(ops);
          if (after === undefined) return [];
          if ("problem" in after) return [`${MAIN_NOTE}: ${after.problem}`];
          const { length, limit } = sizeOf(after.text);
          return tooLong(was, after.text)
            ? [
                `${MAIN_NOTE} would be ${length} characters and may have ${limit}: say less`,
              ]
            : [];
        };
        const problemsOf = (doc: { ops: unknown[]; summary?: unknown }) => [
          ...opsProblems(doc),
          ...mainProblems(doc.ops),
          ...(kept !== undefined
            ? keptNoteProblems(doc.ops, kept, wrote, foreign)
            : writesKeptNote(doc.ops, [MAIN_NOTE])
              ? [`${MAIN_NOTE}: ${AGENT_FILE_REASON}`]
              : []),
        ];
        await runtime.commit(() => {
          if (said.state !== "answered")
            return go({
              ...one,
              phase: "end",
              saved: null,
              keep: false,
              failed: whyNoAnswer(
                over && said.state !== "answered",
                Number(before.cap ?? 10),
                said.text,
              ),
            });
          // No usable answer is no resolution: the land says once more what is open, and the rounds end it.
          if (merge !== undefined) {
            return go({
              ...one,
              phase: "land",
              ...merge,
              // Never one that chats start with (issue #351): it wasn't asked about any (inConflict).
              resolved: JSON.stringify(
                parseResolved(said.text).filter(
                  ({ path }) => !isOneOf(kept?.notes ?? [MAIN_NOTE], path),
                ),
              ),
              tries: 0,
              late: 0,
            });
          }
          const doc = parseAnswer(said.text);
          if (doc === undefined)
            return one.round < ROUNDS
              ? go({
                  ...one,
                  phase: "ask",
                  round: one.round + 1,
                  problems: ["the answer was not the JSON object asked for"],
                })
              : go({
                  ...one,
                  phase: "end",
                  saved: null,
                  keep: false,
                  failed: "the agent that writes them gave no usable answer",
                });
          // The rules a distill's ops meet in the pi CLI as steering rules on its write (extensions/steering).
          const problems = problemsOf(doc);
          if (problems.length > 0) {
            app.log(
              "notes: chat " +
                String(runtime.conversationId) +
                " round " +
                one.round +
                ": " +
                problems.join("; "),
            );
            if (one.round < ROUNDS)
              return go({
                ...one,
                phase: "ask",
                round: one.round + 1,
                problems,
              });
            // What is still wrong after the last round is left out; the rest is saved.
            doc.ops = doc.ops.filter(
              (op) => problemsOf({ ops: [op] }).length === 0,
            );
            if (opsProblems({ ops: [], summary: doc.summary }).length > 0)
              doc.summary = "notes from a chat";
          }
          // Without a note of its own too, as the CLI's wrapper does: the land carries what else changed in the vault.
          const after = mainAfter(doc.ops);
          if (after !== undefined) [, doc.ops] = mainOps(doc.ops);
          return go({
            ...one,
            ...(after !== undefined && "text" in after && after.text !== was
              ? { waits: { was, to: after.text } }
              : {}),
            phase: "land",
            ops: JSON.stringify({ ...doc, ops: withoutQuotes(doc.ops) }),
            id: idOf(runtime) + "-" + one.startedAt + "-" + one.round,
            tries: 0,
            late: 0,
          });
        }, context);
      },
      land: async (task: Any, runtime: Any, context: Any) => {
        const {
          ops,
          id: land,
          resolved,
          tries,
          late,
          held = 0,
          ...one
        } = task.state.checkpoint;
        const id = runtime.conversationId;
        // Asked once more: somebody may have come in, or written here, while the notes were being made.
        const bar = await barred(runtime, context);
        if (bar !== undefined)
          return runtime.commit(
            () =>
              bar === "now" && held < HELD_TRIES
                ? {
                    status: "sleeping",
                    until: runtime.now() + BUSY_MS,
                    checkpoint: { ...task.state.checkpoint, held: held + 1 },
                  }
                : go({ ...one, phase: "end", saved: null, keep: false }),
            context,
          );
        const about = app.chat(id);
        const env = await runtime.env(context);
        const none = JSON.parse(ops).ops.length === 0;
        const kepts: readonly string[] = one.kept?.notes ?? [MAIN_NOTE];
        const save = (alone: boolean) =>
          landWith(
            env,
            withVault(app.land(), task.state.checkpoint.vault, [
              "--label",
              labelOf(about.name, String(id)),
              // Without notes there is no list: the landing step then settles a conflict itself, keeping both texts.
              ...(alone
                ? []
                : ["--run", land, "--through", String(id) + "-" + one.at]),
            ]),
            alone ? {} : { "--ops-file": ops, "--resolved-file": resolved },
            context,
          );
        let got =
          env === undefined
            ? { outcome: "failed", say: "the machine is not there" }
            : await save(none);
        // A note chats start with is never settled by the fork, whose answer nobody reads first (issue #351): both texts stay.
        if (inConflict(got, kepts)) {
          await save(true);
          got = await save(false);
          if (inConflict(got, kepts))
            got = { outcome: "busy", say: "these notes are being written" };
        }
        const say = String(got.say ?? got.outcome);
        const root = text64(String(got.root ?? ""));
        const { ops: changes } = JSON.parse(ops) as { ops: Any[] };
        const shown =
          env !== undefined &&
          got.outcome === "landed" &&
          root !== "" &&
          (changes.some((op) => op.op === "daily") ||
            writesKeptNote(changes, kepts))
            ? (
                await run(
                  env,
                  [
                    "git",
                    "-C",
                    root,
                    "-c",
                    "core.quotePath=false",
                    "log",
                    "-1",
                    "--relative",
                    "--name-only",
                    "--format=%(trailers:key=Distill-Run,valueonly,separator=%x20)",
                    String(got.sha ?? ""),
                    "--",
                  ],
                  context,
                )
              ).out
            : "";
        const days = dayNotes(changes, land, shown);
        // New chats start with these notes, so the person is told of each change to them.
        const starts = startNotes(changes, kepts, land, shown);
        const chat = await runtime.conversation(id, context);
        const kept: Kept | undefined = await runtime.snapshot(
          KeptDoc,
          id,
          context,
        );
        let line: Any;
        await runtime.commit(async (tx: Any) => {
          line = undefined;
          const again = (more: object, waitMs: number) => ({
            status: "sleeping",
            until: runtime.now() + waitMs,
            checkpoint: { ...task.state.checkpoint, ...more },
          });
          // Only the vault's other edits: nothing of this chat can be lost, so it says nothing, and the next save of
          // any chat takes along what stayed.
          if (none) {
            if (got.outcome === "busy" && tries < CARRY_TRIES)
              return again({ tries: tries + 1 }, BUSY_MS);
            if (got.outcome !== "landed" && got.outcome !== "nothing")
              app.log(
                "notes: chat " + String(id) + ": other edits not saved: " + say,
              );
            return go({ ...one, phase: "end", saved: null, keep: true });
          }
          if (got.outcome === "landed") {
            const doc = JSON.parse(ops);
            const paths = [
              ...new Set([
                ...doc.ops.flatMap((op: Any) =>
                  op.path !== undefined
                    ? [op.path]
                    : days.length > 0
                      ? []
                      : [op.namespace + "/daily"],
                ),
                ...days,
              ]),
            ];
            return go({
              ...one,
              phase: "end",
              keep: true,
              saved: {
                paths,
                ...(days.length === 0 ? {} : { days }),
                ...(starts.length === 0 ? {} : { starts }),
                sha: String(got.sha ?? ""),
                where: String(got.where ?? "github"),
                // The repository's real path: with the commit id, all a git view needs.
                root,
                summary: String(doc.summary ?? ""),
              },
            });
          }
          // With words it is no land with nothing new: the vault was gone or switched off, and these notes wait for it.
          if (got.outcome === "nothing" && !got.say)
            return go({ ...one, phase: "end", saved: null, keep: true });
          if (got.outcome === "busy" && tries < BUSY_TRIES)
            return again({ tries: tries + 1 }, BUSY_MS);
          if (got.outcome === "ops" || got.outcome === "merge") {
            const round = one.round + 1;
            // The notes chats start with have a limit and a change may never fit: then it alone is left out.
            const doc = JSON.parse(ops);
            const rest = doc.ops.filter(
              (op: Any) => !writesKeptNote([op], one.kept?.notes ?? []),
            );
            if (
              round > ROUNDS &&
              got.outcome === "ops" &&
              rest.length > 0 &&
              rest.length < doc.ops.length
            ) {
              app.log(
                "notes: chat " + String(id) + ": left out: " + one.kept?.notes,
              );
              return go({
                ...one,
                phase: "land",
                ops: JSON.stringify({ ...doc, ops: rest }),
                id: land + "-rest",
                tries: 0,
                late: 0,
              });
            }
            if (round > ROUNDS)
              return go({
                ...one,
                phase: "end",
                saved: null,
                keep: false,
                failed:
                  got.outcome === "ops"
                    ? // Not why: napkin quotes the note's text there.
                      "a change did not fit its note"
                    : "a note changed in two places and the two could not be put together",
              });
            return got.outcome === "ops"
              ? go({ ...one, phase: "ask", round, problems: [say] })
              : go({
                  ...one,
                  phase: "merge",
                  round,
                  ops,
                  id: land,
                  conflicts: text64(String(got.conflicts ?? "")),
                });
          }
          // The notes are written and only the save failed: they are kept here and tried again.
          app.log("notes: chat " + String(id) + " not saved: " + say);
          if (late >= LATE_TRIES)
            return go({
              ...one,
              phase: "end",
              saved: null,
              keep: false,
              failed: say,
            });
          if (late === 0 && kept?.failed !== say) {
            const at = Date.now();
            line = { at, failed: true, again: true };
            await tell(tx, chat, runtime, keyOf(say), line);
            const doc = await tx.doc(KeptDoc, id);
            doc.failed = say;
            keepWords(doc, at, say);
          }
          return again({ tries: 0, late: late + 1 }, lateMs(late));
        }, context);
        // The chat's line carries the state; an app's own line (bb) may carry the words.
        if (line !== undefined)
          app.told?.(
            id,
            typeof line.failed === "string"
              ? line
              : { ...line, failed: line.failed === true ? say : line.failed },
          );
      },
      end: async (task: Any, runtime: Any, context: Any) => {
        const { fork, at, heard, startedAt, miss, saved, keep, failed, vault } =
          task.state.checkpoint;
        // One that failed is run again as a whole, and finds this again.
        const waits: Run["waits"] = keep
          ? task.state.checkpoint.waits
          : undefined;
        const id = runtime.conversationId;
        const env = await runtime.env(context);
        // Its place goes to the next run; one that is never given back ends by its age.
        if (env !== undefined)
          await run(
            env,
            withVault(app.land(), vault, ["--release", idOf(runtime)]),
            context,
          );
        const spent =
          fork === ""
            ? {}
            : {
                ...(await spending(runtime, Number(fork), at, context)),
                ...(miss === undefined ? {} : { miss }),
              };
        app.log(
          "notes: chat " +
            String(id) +
            " " +
            JSON.stringify({ saved: saved?.paths ?? [], failed, ...spent }),
        );
        const chat = await runtime.conversation(id, context);
        const before: Kept | undefined = await runtime.snapshot(
          KeptDoc,
          id,
          context,
        );
        const cut = keep ? await cutAt(runtime, at, context) : 0;
        // When a line is written, the same instant goes into it and into the names kept beside it.
        const now = runtime.now();
        // The owner's names, kept in the chat's document and never in its entries (SavedNote).
        const names: SavedNote | undefined =
          saved === null || saved === undefined
            ? undefined
            : {
                at: now,
                paths: saved.paths ?? [],
                ...(saved.days === undefined ? {} : { days: saved.days }),
                ...(saved.starts === undefined ? {} : { starts: saved.starts }),
                ...(saved.sha === undefined ? {} : { sha: saved.sha }),
                ...(saved.root === undefined ? {} : { root: saved.root }),
              };
        // STATE ONLY: whether it saved, when, and why it didn't. What was written is the owner's (SavedNote): a chat can be
        // shared with somebody who reads it, and an entry's data reaches every browser that shows the chat.
        const line =
          saved !== null
            ? { at: now, fork, spent }
            : failed !== undefined &&
                (task.input?.now === true || failed !== before?.failed)
              ? { at: now, failed: true, fork }
              : undefined;
        // What an app that keeps a line of its own says (bb, which draws no entry of a plugin): it is not in the chat, so
        // it may name the notes, and a failure carries its reason there instead of the state the chat's own line has.
        const worded =
          names !== undefined
            ? { ...names, fork, spent }
            : line !== undefined && "failed" in line
              ? { ...line, failed }
              : line;
        await runtime.commit(async (tx: Any) => {
          // The line first: a submission can't be made after a table was written in the same commit.
          if (line !== undefined)
            await tell(
              tx,
              chat,
              runtime,
              saved !== null ? "saved" : "failed",
              line,
            );
          else if (
            failed === undefined &&
            waits === undefined &&
            task.input?.now === true
          )
            await sayWords(tx, chat, "Distill found nothing to save.");
          const kept = await tx.doc(KeptDoc, id);
          const further = keep && at > kept.through;
          if (keep) {
            kept.through = at;
            if (cut > 0) kept.cut = cut;
            else delete kept.cut;
          }
          // The owner's names, beside the state line and not in it (SAVED_KEPT lines back at most).
          if (names !== undefined)
            kept.recent = [...(kept.recent ?? []), names].slice(-SAVED_KEPT);
          if (saved !== null && saved.sha !== "")
            kept.landed = { commit: saved.sha, through: at };
          if (failed !== undefined) {
            kept.failed = failed;
            // Why it didn't save, beside the owner's line at the same instant: the chat's entry carries only that it
            // failed (words), and the owner's line reads the reason back from the chat's own document.
            if (line !== undefined) keepWords(kept, now, failed);
            kept.failures = {
              count: (kept.failures?.count ?? 0) + 1,
              heard: Math.max(heard, kept.failures?.heard ?? 0),
            };
          } else {
            delete kept.failed;
            delete kept.failures;
          }
          kept.doneAt = runtime.now();
          if (waits !== undefined)
            await main?.propose(tx, id, {
              vault: task.state.checkpoint.home ?? app.vaultPath,
              run: `${idOf(runtime)}-${startedAt}`,
              ...waits,
            });
          // Put away, so the list of subagents keeps what is running apart; its name is free for the next run.
          if (fork !== "")
            await tx.createTask(
              Fork,
              { to: fork, archive: true },
              {
                ownership: { kind: "conversation" },
                conversationId: id,
                background: true,
              },
            );
          // More was said while this ran, or the chat was not done yet: that has a run of its own coming, also when this
          // one failed, and also when the chat's work is stopped, which arms nothing. A run that got no further than the
          // one before it plans none.
          if (kept.ranAt > startedAt || (cut > 0 && further))
            await tx.createTask(
              Distill,
              { ...OWED },
              {
                ownership: { kind: "conversation" },
                conversationId: id,
                background: true,
              },
            );
          return DONE;
        }, context);
        if (worded !== undefined) app.told?.(id, worded);
      },
    },
    abort: endRun,
  };
  const Distill = { definition };

  /** This chat's tasks of one kind that aren't over: its distills, or the run that has it at work. */
  async function alive(
    tx: Any,
    id: unknown,
    kind: string = definition.name,
  ): Promise<Any[]> {
    const all: Any[] = [];
    for (const status of ["pending", "running", "sleeping", "waiting"])
      all.push(
        ...(await tx.scanTasks({ conversationId: id, kind, status }, 20)).items,
      );
    return all;
  }
  /** Whether one of them has its fork already. */
  const underWay = async (tx: Any, id: unknown): Promise<boolean> =>
    (await alive(tx, id)).some(
      (one) => (one.state?.checkpoint?.phase ?? "wait") !== "wait",
    );
  /**
   * A run's own time, as a task beside its wait. A WAITING JOIN CARRIES NO TIME (pi-durable's task states): a run that
   * waited for its copy in a join alone would wait for ever for one that never settles, however little time its own
   * limit left it. pi-durable answers the same hole its own way, a deadline task sleeping beside the wait
   * (pi-durable's `dist/codemode/deadline.js`); the shape is that one, and what differs is only how the task is ended
   * early: this half may import nothing (no package is left to import), so where that one sends itself a private
   * signal, the woken run ends this one with `abortOwned`.
   */
  const Due: Any = {
    definition: {
      name: app.name + ":due",
      version: 1,
      initial: () => ({ phase: "arm" }),
      phases: {
        // Its whole life: asleep until the run's time is over, or ended by the run that no longer waits on it.
        arm: (task: Any, runtime: Any, context: Any) =>
          runtime.commit(
            () => ({
              status: "sleeping",
              until: Number(task.input?.until),
              checkpoint: { phase: "end" },
            }),
            context,
          ),
        end: (_task: Any, runtime: Any, context: Any) =>
          runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "completed", result: null },
            }),
            context,
          ),
      },
      abort: (_task: Any, runtime: Any, context: Any) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    },
  };
  /**
   * Arms the run's own time at `at` as this run's own task, and says how to wait on it: `on` as the wait takes it,
   * `task` as the run reads and ends it again.
   */
  const armDue = async (
    tx: Any,
    runtime: Any,
    at: number,
  ): Promise<{ on: Any; task: number; at: number }> => {
    const on = await tx.createTask(
      Due,
      { until: at },
      {
        ownership: { kind: "task", taskId: runtime.taskId },
        conversationId: runtime.conversationId,
      },
    );
    return { on, task: Number(on), at };
  };
  /** Why a run got no answer, in plain words: the run's own time came first, or its copy stopped for a reason of its own. */
  const whyNoAnswer = (late: boolean, cap: number, text: string): string =>
    late
      ? "writing them took longer than the " +
        cap +
        (cap === 1 ? " minute" : " minutes") +
        " it may take"
      : "the agent that writes them stopped: " + text;

  /** A line in the chat that no agent reads. */
  /** A line in the chat that no agent reads: that something was said, and the words in the chat's own document (they can
   *  name the vault's folder or a note, and an entry reaches every browser that shows the chat). */
  const say = async (
    tx: Any,
    chat: Any,
    said: string,
    at = Date.now(),
  ): Promise<void> => {
    if (chat === undefined) return;
    await chat.admit(tx, {
      type: "write",
      entry: { kind: app.name + ":saved", data: { at, said: true } },
    });
    keepWords(await tx.doc(KeptDoc, chat.id), at, said);
  };
  /**
   * A COMMAND'S ANSWER GOES INTO ITS OWN LINE (2027-01-02, cad0p/pc-tenant#11833). A line whose words are only in the
   * chat's document needs a second read to be said at all, and one chat that asked and never got the answer drew a typed
   * "/distill-auto-this-session off" as NOTHING: a person believed the switch had not taken, and the notes said it had.
   * What a command answers names no note, no folder and no path, so it can stand in the chat itself: the words are the
   * app's own ("Auto-distill is off for this chat."), the same ones the pi CLI notifies. What can name the vault — a
   * landing step's sentence, a failed run's reason, an approved change of NAPKIN.md — still travels only in the chat's
   * document (keepWords, and say above).
   */
  const sayWords = async (
    tx: Any,
    chat: Any,
    said: string,
    at = Date.now(),
  ): Promise<void> => {
    if (chat === undefined) return;
    await chat.admit(tx, {
      type: "write",
      entry: {
        kind: app.name + ":saved",
        data: { at, said: String(said).slice(0, 400) },
      },
    });
    keepWords(await tx.doc(KeptDoc, chat.id), at, said);
  };
  const start = (tx: Any, id: unknown, input: object) =>
    tx.createTask(
      Distill,
      { ...input, ...OWED },
      {
        ownership: { kind: "conversation" },
        conversationId: id,
        background: true,
      },
    );
  /** What a person may do by hand; each in a commit of the host's, with the chat's own handle. */
  const byHand = {
    /** /distill: a run now, unless one is under way. `by` is the person who asks, where the app knows. */
    async run(tx: Any, chat: Any, _typed = "", by = ""): Promise<boolean> {
      if (await underWay(tx, chat.id)) {
        await sayWords(tx, chat, "Distill already running.");
        return false;
      }
      await start(tx, chat.id, { now: true, at: Date.now(), by });
      return true;
    },
    /** /distill-auto-this-session [on|off|status]: on again waits a full interval before the next run. */
    async auto(tx: Any, chat: Any, typed: string): Promise<boolean> {
      const kept = await tx.doc(KeptDoc, chat.id);
      const was = kept.off !== true;
      const to = typed.trim().toLowerCase();
      if (!["", "on", "off", "status"].includes(to)) {
        await sayWords(
          tx,
          chat,
          "Usage: /distill-auto-this-session [on|off|status]",
        );
        return was;
      }
      const on = to === "" ? !was : to === "status" ? was : to === "on";
      if (on && !was) {
        delete kept.off;
        kept.doneAt = Date.now();
      } else if (!on) kept.off = true;
      // A run under way is not stopped: the pi CLI's own note says so ("/distill-auto-this-session off does not
      // interrupt a distillation already in flight. It only suppresses future scheduled runs"), and this app keeps that
      // rule. The sentence says so, because a person who reads "off" and then sees a save a minute later has been told
      // something untrue.
      const running = !on && (await underWay(tx, chat.id));
      await sayWords(
        tx,
        chat,
        "Auto-distill is " +
          (on ? "on" : "off") +
          " for this chat." +
          (running ? " The run under way still finishes." : ""),
      );
      return on;
    },
  };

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
    const at = Number(last?.model?.[0]?.timestamp ?? 0);
    const userMessage = words(last).trim().split("\n")[0] ?? "";
    return {
      commit: landed.commit,
      through: String(landed.through),
      anchor: {
        userMessage,
        ...(at > 0 ? { at: new Date(at).toISOString() } : {}),
      },
    };
  }

  /**
   * What the owner of the notes typed in this chat, and what anything or anybody else put into it: tools, other agents,
   * guests, an attached file, and what the copy `fork` read itself after `at`. The agent's own words are neither, nor is
   * a summary, which holds words of both.
   */
  async function whoSaid(
    runtime: Any,
    fork: number,
    at: number,
    context: Any,
  ): Promise<{ said: string[]; foreign: string[] }> {
    const owners = new Map<string, boolean>();
    const byOwner = async (entry: Any): Promise<boolean> => {
      if (!app.person(entry)) return false;
      const person = String(entry.data?.author?.person ?? "");
      if (!owners.has(person))
        owners.set(
          person,
          app.owner === undefined ||
            (await app.owner(person, context).catch(() => false)),
        );
      return owners.get(person) === true;
    };
    const said: string[] = [];
    const foreign: string[] = [];
    for (const entry of await read(runtime, 0, context)) {
      if (/compact|rewind|rewound|summary/i.test(String(entry.kind))) continue;
      const own = (await byOwner(entry)) ? app.typed?.(entry) : undefined;
      if (own !== undefined) {
        said.push(own.typed);
        foreign.push(wordsOf({ content: own.rest }));
        continue;
      }
      for (const message of entry.model ?? [])
        if (message?.role !== "assistant") foreign.push(wordsOf(message));
    }
    for (const message of await forkSaid(runtime, fork, at, context))
      if (message.role === "toolResult") foreign.push(wordsOf(message));
    return { said, foreign };
  }

  /** What was said in the copy of the chat, after what it copied. */
  async function forkSaid(
    runtime: Any,
    fork: number,
    at: number,
    context: Any,
  ): Promise<Any[]> {
    let seen: Any[] = [];
    await runtime.commit(async (tx: Any) => {
      seen = (
        await tx.scanEntries(
          { conversationId: fork, minEntryId: at + 1, order: "ascending" },
          200,
        )
      ).items.flatMap((entry: Any) => entry.model ?? []);
      return undefined;
    }, context);
    return seen;
  }

  /** What the fork cost, as the provider counted it: its first request, and all of them. */
  async function spending(
    runtime: Any,
    fork: number,
    at: number,
    context: Any,
  ) {
    const seen = (await forkSaid(runtime, fork, at, context)).filter(
      (one) => one.role === "assistant" && one.usage !== undefined,
    );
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
  /** After a run that answered, and now and then in a long one: note the time, and have one task waiting. */
  const Arm: Any = {
    definition: {
      name: app.name + ":arm",
      version: 1,
      initial: () => ({ phase: "arm" }),
      phases: {
        arm: async (_task: Any, runtime: Any, context: Any) => {
          const id = runtime.conversationId;
          // A subagent's chat, and the forks made here, have an owner.
          let person = false;
          await runtime.commit(async (tx: Any) => {
            person = (await tx.conversation(id))?.owner === undefined;
            return undefined;
          }, context);
          if (
            !person ||
            (await app.helper?.(id)) === true ||
            (await barred(runtime, context)) === "ever"
          )
            return runtime.commit(() => ARMED, context);
          return runtime.commit(async (tx: Any) => {
            const kept = await tx.doc(KeptDoc, id);
            const now = runtime.now();
            const newest = await tx.scanEntries(
              { conversationId: id, order: "descending" },
              50,
            );
            kept.ranAt = now;
            kept.activeAt = lastRequestAt(newest.items, now);
            if ((await alive(tx, id)).length === 0) await start(tx, id, {});
            return ARMED;
          }, context);
        },
      },
      // No notes job and nothing promised: ended without words.
      abort: (_task: Any, runtime: Any, context: Any) =>
        runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          context,
        ),
    },
  };

  /** When each chat was last armed in the middle of its work; a restart only makes the next one come sooner. */
  const armed = new Map<unknown, number>();

  return {
    name: app.name + ":distill",
    byHand,
    /**
     * The names of the last few saves in a chat, newest last, in a commit of the host's, for the OWNER's line. They are
     * not in the chat's entries (SavedNote): whoever asks this of a chat whose notes aren't the caller's is answered
     * nothing, which is the caller's own gate (roam/distill/worker.ts) rather than this one's.
     */
    kept: async (
      tx: Any,
      chat: Any,
    ): Promise<{
      recent: SavedNote[];
      words?: { at: number; words: string }[];
    }> => {
      const doc = await tx.doc(KeptDoc, chat.id);
      // PLAIN COPIES, NEVER THE DRAFT'S OWN LIVE VALUES (2027-01-02, cad0p/pi-napkin#371). A draft's array and its
      // entries belong to the commit's overlay: once the commit settles, reading one throws TypeError "Cannot use a
      // settled overlay", and the answer is encoded after the commit. The answer travels to a page, so it is JSON
      // first: a line in a chat that asks for its words (roam/distill/web.tsx) answered nothing at all before this,
      // for good — a typed command looked like one that did not run.
      return JSON.parse(
        JSON.stringify({
          recent: doc.recent ?? [],
          ...(doc.words === undefined ? {} : { words: doc.words }),
        }),
      ) as { recent: SavedNote[]; words?: { at: number; words: string }[] };
    },
    /** The names a save wrote, into the chat's own document: a line in the chat carries state only (SavedNote). */
    keep: keepNames,
    tasks: [
      Distill,
      Arm,
      Due,
      ...(main === undefined ? [] : [main.Propose, main.Write]),
    ],
    /** The owner said yes: written once for each question, in a commit of the host's. False: it was made already. */
    approved: main?.approved,
    look: main?.look,
    hooks: [
      {
        task: GENERATION,
        handlers: {
          // A run that fails or is stopped has no afterRun, and its message stays in the chat.
          ...(app.store === undefined
            ? {}
            : {
                beforeRequest: async (
                  { messages }: Any,
                  api: Any,
                  context: Any,
                ) => {
                  const last = (role: string) =>
                    messages.findLastIndex((one: Any) => one.role === role);
                  const at = last("user");
                  if (at < last("assistant")) return;
                  const written = Number(messages[at]?.timestamp) || Date.now();
                  const id = api.conversationId;
                  // Never a reason for the chat to stop. The end of the run asks once more.
                  try {
                    if ((await app.helper?.(id)) !== true)
                      await barred(app.store?.(), context, id, written);
                  } catch (error) {
                    app.log(
                      "notes: chat " +
                        String(id) +
                        ": who writes was not asked: " +
                        String(error),
                    );
                  }
                },
              }),
          afterRun: () => ({ tasks: [{ task: Arm, input: {} }] }),
          // The chat waits for the task, which is one short commit; hence not after every round.
          afterTools: (_answer: Any, _results: Any, api: Any) => {
            const now = Date.now();
            if (now - (armed.get(api.conversationId) ?? 0) < ARM_MS) return;
            armed.set(api.conversationId, now);
            return { tasks: [{ task: Arm, input: {} }] };
          },
        },
      },
    ],
  };
}
