/**
 * The changes that wait for the person's yes, and where they lie: of NAPKIN.md and of the folders' notes. Chats start with them
 * and follow them, so a distill only proposes a change of one. Pi Roam's server keeps one such store for a piercloud, the pi CLI one for a computer.
 *
 * THE TEXT ITSELF IS ONE FILE, <texts>/<id>/NAPKIN.md: the whole note as it would be after a yes, with what the person has
 * made of it so far, and nothing else in it, so that any editor of notes can open it. All the rest is in main-note.json: which
 * note it is (the file is always called NAPKIN.md), what that note said when this was worked out (`now`), and what was proposed (`text`). Both lie outside every
 * vault and every repository: what others may read, or what is sent to GitHub, never has a text nobody said yes to.
 *
 * One change waits for each note, whichever chats it comes from, always as a change of the note as it is now (waiting.ts).
 * A yes is written down here before anything is done with it, and stays until somebody has taken it.
 *
 * Every call reads what is there, does its part and writes it whole, one process at a time: on a computer several pi run
 * beside each other. IT IMPORTS ONLY node's own and waiting.ts, which are laid beside each other where a slice has it.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  type FSWatcher,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  bothOf,
  declinedBy,
  moved,
  plainEnds,
  proposed,
  sizeOf,
  tooLong,
  type Waiting,
} from "./waiting.ts";

/** Who proposed, for whoever carries the yes out: the CLI has no use for it. */
export type Chat = { readonly session: string; readonly conversation: string };
/** `note`: a folder's note, by its path in the vault; without it the vault's NAPKIN.md. */
type Place = {
  readonly machine: string;
  readonly vault: string;
  readonly note?: string;
};
/** `stamp`: a new one with every change of `now` or `text`, so that a yes is for exactly what was shown. */
export type Waits = Place &
  Waiting & {
    readonly id: string;
    readonly stamp: string;
    readonly at: number;
    readonly chats: readonly Chat[];
  };
/** `draft`: what the person has made of the text, where that is something else. */
export type Shown = Waits & { readonly draft?: string };
/** `by`: who is landing it now, where more than one process could. */
export type Approved = Omit<Waits, "stamp"> & {
  readonly by?: { readonly pid: number; readonly at: number };
};
/** "gone": nothing was left of it, because the note says it already or says something else there. */
export type How = "yes" | "no" | "gone";
type Held = {
  readonly waiting: readonly Waits[];
  /** Not taken yet. */
  readonly approved: readonly Approved[];
  readonly ended: readonly { readonly id: string; readonly how: How }[];
  /** What the person said no to, by note: not proposed again. */
  readonly declined: readonly { readonly note: string; readonly key: string }[];
  /** What was proposed already: who didn't hear the answer asks the same again. */
  readonly runs: readonly { readonly run: string; readonly id: string }[];
};
const NOTHING: Held = {
  waiting: [],
  approved: [],
  ended: [],
  declined: [],
  runs: [],
};
export type Said = {
  readonly ok: boolean;
  readonly code: "" | "over" | "changed" | "long" | "same";
  readonly text: string;
};

/** Each list has an end; the newest stay. */
const MOST = 300;
/** Notes that can have a change waiting at the same time. */
const NOTES = 20;
const CHATS = 10;
/** What a note can have at most here. napkin's own limit is far below it, but a person can raise that one. */
export const NOTE_MAX = 200_000;
/** How often the texts nobody waits for are taken away while somebody watches: an editor that is still open writes one again. */
const SWEEP_MS = 60_000;
/** Longer than any of these calls takes: who holds it longer was stopped in the middle. */
const HELD_MS = 10_000;
const MAIN = "NAPKIN.md";
const AN_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

const OK: Said = { ok: true, code: "", text: "" };
const no = (code: Said["code"], text: string): Said => ({
  ok: false,
  code,
  text,
});
const OVER = no("over", "This change doesn't wait any more.");
const CHANGED = no(
  "changed",
  "One more change came in since you looked, so nothing was saved. Look again, then approve.",
);

const noteOf = ({ machine, vault, note }: Place): string =>
  JSON.stringify([machine, vault, ...(note === undefined ? [] : [note])]);
const withChat = (chats: readonly Chat[], chat: Chat | undefined): Chat[] =>
  chat === undefined
    ? [...chats]
    : [
        chat,
        ...chats.filter(
          (one) =>
            one.session !== chat.session ||
            one.conversation !== chat.conversation,
        ),
      ].slice(0, CHATS);
/** Longer than any landing takes. */
const LANDS_MS = 30 * 60_000;
function busy({ pid, at }: { readonly pid: number; readonly at: number }) {
  if (Date.now() - at > LANDS_MS) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Somebody else's process is one too.
    return codeOf(error) === "EPERM";
  }
}
/** What a yes says of the text it is for: the sha256 of its bytes, in hex. */
export const shaOf = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");
const codeOf = (error: unknown): unknown =>
  (error as { readonly code?: unknown }).code;

export type NoteStore = ReturnType<typeof noteStore>;

/**
 * `folder`: for main-note.json. `texts`: a folder for the texts that another user's editor opens too, with a group both are in;
 * without it they lie beside main-note.json, for one user alone. `log`: for what a person can't mend.
 */
export function noteStore({
  folder,
  texts,
  log = (message) => console.error(message),
}: {
  readonly folder: string;
  readonly texts?: string;
  readonly log?: (message: string) => void;
}) {
  const file = join(folder, "main-note.json");
  const own = join(folder, "waiting");
  const shared =
    texts !== undefined &&
    texts !== "" &&
    resolve(texts) !== resolve(own) &&
    existsSync(texts);
  const place = shared ? texts : own;
  const watchers = new Set<() => void>();

  function read(): Held {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (codeOf(error) === "ENOENT") return NOTHING;
      throw error;
    }
    try {
      return { ...NOTHING, ...(JSON.parse(text) as Partial<Held>) };
    } catch (error) {
      // Kept beside the new one, never written over.
      log(`the changes of notes that wait can't be read: ${String(error)}`);
      renameSync(file, `${file}.${Date.now()}.unreadable`);
      return NOTHING;
    }
  }

  /** One process at a time, from the reading to the writing. */
  function alone<T>(run: () => T): T {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const lock = join(folder, "lock");
    const mine = join(lock, randomUUID());
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if (codeOf(error) !== "EEXIST") throw error;
        try {
          if (Date.now() - statSync(lock).mtimeMs > HELD_MS)
            rmSync(lock, { recursive: true });
          else Atomics.wait(pause, 0, 0, 20);
        } catch (gone) {
          if (codeOf(gone) !== "ENOENT") throw gone;
        }
      }
    }
    writeFileSync(mine, "");
    try {
      return run();
    } finally {
      // Not the next one's, when this one took too long.
      if (existsSync(mine)) rmSync(lock, { recursive: true, force: true });
    }
  }

  function save(held: Held, next: Partial<Held>): void {
    const all = { ...held, ...next };
    writeFileSync(`${file}.new`, `${JSON.stringify(all)}\n`, {
      mode: 0o600,
    });
    renameSync(`${file}.new`, file);
    for (const { id } of held.waiting)
      if (!all.waiting.some((one) => one.id === id))
        rmSync(join(place, id), { recursive: true, force: true });
    if (watchers.size === 0) return;
    follow(all);
    for (const tell of watchers) tell();
  }

  const textFile = (id: string): string => join(place, id, "NAPKIN.md");
  /** What the file says now, whoever wrote it last; undefined for none. Of one that is far too long only that it is. */
  function typedOf(id: string, file = textFile(id)): string | undefined {
    let open: number;
    try {
      // No link: the text is the person's own, never another file's.
      open = openSync(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (codeOf(error) === "ENOENT") return undefined;
      throw error;
    }
    try {
      return fstatSync(open).size > NOTE_MAX * 4
        ? " ".repeat(NOTE_MAX + 1)
        : plainEnds(readFileSync(open, "utf8"));
    } finally {
      closeSync(open);
    }
  }
  /** The same to show it: one that can't be read shows as it was proposed. */
  function shownOf(id: string, file?: string): string | undefined {
    try {
      return typedOf(id, file);
    } catch (error) {
      log(`the text of a change that waits can't be read: ${String(error)}`);
      return undefined;
    }
  }

  /** Whole or not at all, also for somebody who has it open. */
  function keepText(id: string, text: string): void {
    // Its group comes from the folder. The mode is given as it is made: Pi Roam's service may not set that kind afterwards.
    const before = shared ? process.umask(0o007) : undefined;
    try {
      mkdirSync(join(place, id), {
        recursive: true,
        mode: shared ? 0o770 : 0o700,
      });
      const next = join(place, `.${id}.new`);
      rmSync(next, { force: true });
      writeFileSync(next, text, { mode: shared ? 0o660 : 0o600, flag: "wx" });
      renameSync(next, textFile(id));
    } finally {
      if (before !== undefined) process.umask(before);
    }
  }

  /** The texts that are followed, with what each said when somebody was told last. */
  const followed = new Map<
    string,
    { readonly eyes: FSWatcher; said: string | undefined }
  >();
  function follow({ waiting }: Held): void {
    for (const [id, { eyes }] of followed)
      if (watchers.size === 0 || !waiting.some((one) => one.id === id)) {
        eyes.close();
        followed.delete(id);
      }
    if (watchers.size === 0) return;
    for (const { id } of waiting) {
      const there = followed.get(id);
      if (there !== undefined) {
        there.said = shownOf(id);
        continue;
      }
      let soon: ReturnType<typeof setTimeout> | undefined;
      const look = () => {
        const one = followed.get(id);
        const said = one === undefined ? undefined : shownOf(id);
        if (one === undefined || said === one.said) return;
        one.said = said;
        for (const tell of watchers) tell();
      };
      const eyes = watch(join(place, id), { persistent: false }, () => {
        // A save can be more than one step.
        clearTimeout(soon);
        soon = setTimeout(look, 50);
        soon.unref();
      });
      eyes.on("error", (error) =>
        log(
          `the text of a change that waits isn't followed any more: ${error.message}`,
        ),
      );
      followed.set(id, { eyes, said: shownOf(id) });
    }
  }

  const without = ({ waiting }: Held, id: string) =>
    waiting.filter((one) => one.id !== id);
  const ending = ({ ended }: Held, id: string, how: How) =>
    [...ended, { id, how }].slice(-MOST);

  /** The waiting change as it is after `next`. What the person has typed so far stays in the text. */
  function become(was: Waits, next: Waiting): Waits {
    if (was.now === next.now && was.text === next.text) return was;
    const typed = typedOf(was.id) || was.text;
    if (typed.length > NOTE_MAX)
      throw new Error("the text that waits is too long to add to");
    // First: a stop after this asks again, and the same lines aren't added twice. The other way round they would look taken out.
    keepText(was.id, bothOf(was.text, typed, next.text));
    return { ...was, now: next.now, text: next.text, stamp: randomUUID() };
  }

  const waitsFor = (
    held: Held,
    { id, stamp }: { readonly id: string; readonly stamp: string },
  ): Waits | Said => {
    const was = held.waiting.find((one) => one.id === id);
    return was === undefined ? OVER : was.stamp === stamp ? was : CHANGED;
  };

  function sweep({ waiting }: Held): void {
    for (const name of existsSync(place) ? readdirSync(place) : [])
      if (AN_ID.test(name) && !waiting.some(({ id }) => id === name))
        rmSync(join(place, name), { recursive: true, force: true });
  }
  let sweeps: ReturnType<typeof setInterval> | undefined;

  /** A stop in the middle leaves a text nobody waits for, or none for one that waits. */
  alone(() => {
    const held = read();
    sweep(held);
    for (const { id, text } of held.waiting)
      if (shownOf(id) === undefined)
        // They lie here before there is a folder for them, and in a backup.
        keepText(
          id,
          (shared ? shownOf(id, join(own, id, "NAPKIN.md")) : undefined) ??
            text,
        );
    if (shared) rmSync(own, { recursive: true, force: true });
  });

  return {
    /** Where the text of a change lies, for an editor. */
    textFile,

    /** All that is kept. */
    all(): Omit<Held, "waiting"> & { readonly waiting: readonly Shown[] } {
      const held = read();
      return {
        ...held,
        waiting: held.waiting.map((one) => {
          const draft = shownOf(one.id) ?? "";
          return draft === "" || draft === one.text ? one : { ...one, draft };
        }),
      };
    },

    /** Tells of every change by this process, and of every save of a text by anybody. */
    watch(tell: () => void): () => void {
      watchers.add(tell);
      follow(read());
      sweeps ??= setInterval(() => {
        try {
          alone(() => sweep(read()));
        } catch (error) {
          log(`old texts of changes can't be taken away: ${String(error)}`);
        }
      }, SWEEP_MS).unref();
      return () => {
        watchers.delete(tell);
        if (watchers.size === 0) {
          clearInterval(sweeps);
          sweeps = undefined;
        }
        follow(NOTHING);
        if (watchers.size > 0) follow(read());
      };
    },

    /**
     * `to` is proposed for the note that says `now`; the same twice only says what the note says. The id of what waits after
     * it, or undefined when nothing does.
     */
    propose(
      {
        machine,
        vault,
        note: path,
        run: made,
        now,
        to,
      }: Place & {
        readonly run: string;
        readonly now: string;
        readonly to: string;
      },
      chat?: Chat,
    ): string | undefined {
      return alone(() => {
        const held = read();
        const which: Place = {
          machine,
          vault,
          ...(path === undefined || path === MAIN ? {} : { note: path }),
        };
        const note = noteOf(which);
        // One run can change several notes.
        const run = which.note === undefined ? made : `${made} ${which.note}`;
        // A yes that nobody has taken: this chat can.
        const approved = held.approved.map((one) =>
          noteOf(one) === note
            ? { ...one, chats: withChat(one.chats, chat) }
            : one,
        );
        const before = held.runs.find((one) => one.run === run);
        if (
          before !== undefined &&
          held.waiting.some((one) => one.id === before.id)
        )
          return before.id;
        if (before !== undefined && now !== to) return undefined;
        const was = held.waiting.find((one) => noteOf(one) === note);
        const next =
          now === to
            ? moved(was, now)
            : proposed(
                was,
                now,
                to,
                held.declined.flatMap((one) =>
                  one.note === note ? [one.key] : [],
                ),
              );
        if (next === undefined) {
          if (was !== undefined)
            save(held, {
              approved,
              waiting: without(held, was.id),
              ended: ending(held, was.id, "gone"),
            });
          return undefined;
        }
        if (was === undefined && held.waiting.length >= NOTES)
          throw new Error("changes of too many notes wait already");
        const id = was?.id ?? randomUUID();
        if (was === undefined) keepText(id, next.text);
        const base: Waits = was ?? {
          id,
          ...which,
          now: next.now,
          text: next.text,
          stamp: randomUUID(),
          at: Date.now(),
          chats: [],
        };
        const waits: Waits = {
          ...become(base, next),
          chats: now === to ? base.chats : withChat(base.chats, chat),
        };
        save(held, {
          approved,
          waiting: [...without(held, id), waits],
          ...(now === to
            ? {}
            : { runs: [...held.runs, { run, id }].slice(-MOST) }),
        });
        return id;
      });
    },

    /** Keeps what the person has typed so far. */
    keep(at: {
      readonly id: string;
      readonly stamp: string;
      readonly text: string;
    }): Said {
      return alone(() => {
        const was = waitsFor(read(), at);
        if ("ok" in was) return was;
        keepText(was.id, plainEnds(at.text));
        return OK;
      });
    },

    /** The person's yes to the text that waits. `stamp` and `sha` (shaOf) say what was seen: anything else isn't approved. */
    approve(at: {
      readonly id: string;
      readonly stamp: string;
      readonly sha: string;
    }): Said {
      return alone(() => {
        const held = read();
        const was = waitsFor(held, at);
        if ("ok" in was) return was;
        const { stamp: _stamp, ...rest } = was;
        const { id, now } = was;
        const text = typedOf(id) || was.text;
        if (shaOf(text) !== at.sha) return CHANGED;
        if (text === now)
          return no(
            "same",
            "The note says exactly this already. Decline if nothing is to change.",
          );
        if (tooLong(now, text) || text.length > NOTE_MAX) {
          const { length, limit } = sizeOf(text);
          return no(
            "long",
            `The note may have ${limit} characters, and this has ${length}. Take ${length - limit} out, then approve.`,
          );
        }
        // What was proposed and isn't in the text any more is a no to that part.
        const kept = declinedBy({ now, text });
        const note = noteOf(was);
        save(held, {
          declined: [
            ...held.declined,
            ...declinedBy(was)
              .filter((key) => !kept.includes(key))
              .map((key) => ({ note, key })),
          ].slice(-MOST),
          waiting: without(held, id),
          ended: ending(held, id, "yes"),
          approved: [...held.approved, { ...rest, text, at: Date.now() }],
        });
        return OK;
      });
    },

    /** The person's no. */
    decline(id: string): Said {
      return alone(() => {
        const held = read();
        const was = held.waiting.find((one) => one.id === id);
        if (was === undefined) return OVER;
        const note = noteOf(was);
        save(held, {
          declined: [
            ...held.declined,
            ...declinedBy(was).map((key) => ({ note, key })),
          ].slice(-MOST),
          waiting: without(held, id),
          ended: ending(held, id, "no"),
        });
        return OK;
      });
    },

    /** Whether this process may land it: one at a time, until it is taken or that process is gone. */
    claim(id: string): boolean {
      return alone(() => {
        const held = read();
        const one = held.approved.find((other) => other.id === id);
        if (one === undefined || (one.by !== undefined && busy(one.by)))
          return false;
        const by = { pid: process.pid, at: Date.now() };
        save(held, {
          approved: held.approved.map((other) =>
            other === one ? { ...one, by } : other,
          ),
        });
        return true;
      });
    },

    /** Not landed after all: anybody may try again. */
    free(id: string): void {
      alone(() => {
        const held = read();
        save(held, {
          approved: held.approved.map(({ by, ...one }) =>
            one.id === id || by === undefined ? one : { ...one, by },
          ),
        });
      });
    },

    /** Somebody has it and will write it, whatever happens to that process. */
    taken(id: string): void {
      alone(() => {
        const held = read();
        save(held, { approved: held.approved.filter((one) => one.id !== id) });
      });
    },
  };
}
