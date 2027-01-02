// THE OWNER'S LINE, under an answer: which notes were written from this chat, each a link into Docs, or why none were.
// Its first words open the commit beside the chat: exactly what was written. A note new chats start with says that it
// changed, and the word opens what the commit did to that note alone. Both are Pi Roam's own Changes screen, and a
// note's name opens the note in Docs. Only the owner gets this line at all.
//
// WHY THE NAMES ARE ASKED FOR: a chat can be shared, and an entry's data reaches every browser that shows the chat, so a
// save writes the STATE of itself into the chat (when, and why it failed) and the names of what it wrote into the chat's
// own document instead (durable/distill.ts, SavedNote). This line asks for them (DistillState's `saved`), and the worker
// answers them to the owner alone, by asking the notes whether they come down to this chat.
//
// A GUEST'S LINE, under the message box: that the chat's notes are being saved, when the last save was, or that it
// couldn't be saved — state only: no note's name, no path, no link, and nothing to press. One line of this plugin's own,
// drawn for somebody who is not the owner; the owner has the line under the answer.
//
// The entry is passive (no model message), so the chat's agent never reads it and the cache stays whole.
import type { Entry } from "@earendil-works/pi-durable";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import {
  collect,
  defineFacet,
  plugin,
  Translations,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type Access,
  useAction,
  useHeld,
  useMe,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import {
  type ComposerButtonProps,
  composerPart,
  type EntryRendererProps,
  entryRenderer,
  useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { ChangesPaneToken } from "@earendil-works/pi-roam/v1/web/vcs";
import { useEffect, useState } from "react";
import { distillCommands } from "./commands.tsx";
import { DistillState } from "./contract.ts";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsNote, docsPlaces, docsUrl, PLACES } from "./docs-address.ts";
import { distillPlugin, messages, PATCHED } from "./plugin.ts";
import { readable } from "./readable.ts";
import styles from "./web.module.css";

type Saved = {
  /** When the save ended, by the chat's own clock; absent in lines written before it was kept. */
  readonly at?: number;
  /** The notes, inside the vault. An older version said "<folder>/daily" for the day's note: which day isn't known then. */
  readonly paths?: readonly string[];
  /** Which of them are the day's note. */
  readonly days?: readonly string[];
  /** Which of them new chats start with: NAPKIN.md and the note of the chat's folder. */
  readonly starts?: readonly string[];
  /** An older version's: the lines of NAPKIN.md that changed. */
  readonly main?: readonly string[];
  readonly where?: string;
  /** The commit's full id, and the full path of its repository on the chat's machine. */
  readonly sha?: string;
  readonly root?: string;
  /** `true` when it failed (the words are the owner's, in the chat's document); a string in lines written before that. */
  readonly failed?: string | boolean;
  /** `true` when the line only says something (the words are the owner's, in the chat's document); a string before that. */
  readonly said?: string | boolean;
  /** Whether it is tried again by itself. */
  readonly again?: boolean;
};

/** The names of one save, as the chat's document keeps them: the owner's, answered to nobody else (contract.ts). */
type SavedNote = {
  readonly at: number;
  readonly paths: readonly string[];
  readonly days?: readonly string[] | undefined;
  readonly starts?: readonly string[] | undefined;
  readonly sha?: string | undefined;
  readonly root?: string | undefined;
};

/** What the chat's worker says of its notes: whether a save runs now, when the last one saved, whether it failed. */
type Said = {
  readonly runs: boolean;
  readonly at?: number | undefined;
  readonly failed?: boolean | undefined;
};

/** What the worker answers the owner: the names of the last saves, and the words of the last failure. */
type KeptAnswer = {
  readonly recent?: readonly SavedNote[] | undefined;
  readonly words?:
    | readonly { readonly at: number; readonly words: string }[]
    | undefined;
};

const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The line's state is read again at this distance: a run begins and ends without an entry of this chat changing. */
const POLL_MS = 5_000;
/** No member of the state is followed: the line asks, and asks again. */
const NO_MEMBERS = [] as const;
type Reader = Access<typeof DistillState, "read">;

/** What makes an answer of the agent readable, by a slice's own patch (0094); the published Pi Roam has no such table. */
const AnswerReaders = plugin("pi.transcript").registry<
  readonly {
    readonly name: string;
    readonly read: typeof readable;
  }[]
>("answer-readers", { version: 1 });

/** Where note `path` of the vault `root` is in Docs: the vault can be a folder of it, under the name the person gave it. */
function addressOf(root: string | undefined, path: string): string | undefined {
  const here = docsPlaces(document.documentElement.getAttribute(PLACES) ?? "");
  const note =
    here && root?.startsWith("/") && docsNote(here, root + "/" + path);
  return here && note ? docsUrl(here.url, note) : undefined;
}

/** The notes of the save this line is about: the newest ones the chat's document keeps, else an older line's own. */
function namesOf(
  entry: Saved,
  recent: readonly SavedNote[] | undefined,
): SavedNote | undefined {
  if (typeof entry.at !== "number") return undefined;
  return recent?.find((one) => one.at === entry.at);
}

/** What the line at `at` said: the words the chat's document keeps for it, if any (they are the owner's). */
function wordsOf(
  at: number | undefined,
  words: KeptAnswer["words"],
): string | undefined {
  if (at === undefined) return undefined;
  return words?.find((one) => one.at === at)?.words;
}

function Line(props: EntryRendererProps<Saved>) {
  const me = useMe();
  // A guest reads the state of the note keeping under the message box (State below): which notes a save wrote stands in
  // the owner's vault, and this line would name them.
  return me?.kind === "person" && me.owner === true ? (
    <OwnLine {...props} />
  ) : null;
}

/** What a line of this plugin's is drawn from: the entry's state-only data, and the chat it stands in. */
type OwnProps = {
  readonly entry: { readonly data: Saved };
  readonly session: SessionId;
  readonly conversation: ConversationKey;
};

/** The owner's line: what was saved, and where it stands. */
function OwnLine({ entry, session, conversation }: OwnProps) {
  const { t } = useMessages(messages);
  const side = useSessionSide();
  const hold = useHeld(DistillState, { session, conversation }, NO_MEMBERS);
  const reader: Reader | undefined =
    hold.kind === "ready" ? hold.held.can.read : undefined;
  const { overlap: ask } = useAction(reader);
  const [keptAnswer, setKeptAnswer] = useState<KeptAnswer>();
  /** The ask is over and answered nothing: only then does a line say it can't be read. While it is still out, the line
   *  waits, as it always did — a sentence at first paint would be a sentence that goes away by itself. */
  const [unread, setUnread] = useState(false);
  const data: Saved = entry.data ?? {};
  const at = data.at;
  const names = namesOf(data, keptAnswer?.recent);
  // The names come with the line's own save: an entry's data never carries them. A chat whose notes are still starting
  // answers nothing, and the ask comes again a few times rather than leaving the line without its names for good.
  useEffect(() => {
    if (reader === undefined || at === undefined || keptAnswer !== undefined)
      return;
    let current = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const once = () => {
      void ask((ctx) => reader.saved({}, ctx)).then((result) => {
        if (!current) return;
        if (result.kind === "done") {
          setKeptAnswer(result.value as KeptAnswer);
          return;
        }
        tries += 1;
        if (tries < 3) timer = setTimeout(once, 1_500 * tries);
        else setUnread(true);
      });
    };
    once();
    return () => {
      current = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [reader, ask, at, keptAnswer]);
  const kept = names;
  const paths = kept?.paths ?? data.paths ?? [];
  const days = kept?.days ?? data.days;
  const starts = kept?.starts ?? data.starts;
  const root = kept?.root ?? data.root;
  const sha = kept?.sha ?? data.sha;
  const show =
    PATCHED &&
    side !== undefined &&
    root?.startsWith("/") &&
    FULL_ID.test(sha ?? "")
      ? // A slice's own patch lets the Changes pane show one commit; the published types know a conversation only.
        (file?: string) =>
          side.open(ChangesPaneToken, {
            root,
            commit: sha,
            ...(file === undefined ? {} : { file }),
          } as never)
      : undefined;
  if (data.failed !== undefined && data.failed !== false) {
    // The words name the vault's folder and the note, so they are the owner's: the chat's document keeps them, and a line
    // written before that carried them itself.
    const words =
      typeof data.failed === "string"
        ? data.failed
        : wordsOf(at, keptAnswer?.words);
    return (
      <p className={styles.line}>
        {words === undefined
          ? "Not saved to your notes."
          : `Not saved to your notes: ${words}.`}
        {data.again === true ? " It is tried again by itself." : ""}
      </p>
    );
  }
  if (typeof data.said === "string")
    return <p className={styles.line}>{data.said}</p>;
  if (data.said === true) {
    // A line that only says something: its words are the owner's, in the chat's document (they can name the vault).
    // When this page can't read them it says so in one sentence: a line drawn as nothing is how a typed
    // "/distill-auto-this-session off" looked like a command that did not run (2027-01-02, cad0p/pc-tenant#11833).
    const words = wordsOf(at, keptAnswer?.words);
    if (words !== undefined) return <p className={styles.line}>{words}</p>;
    return unread ? <p className={styles.line}>{t("saidUnreadable")}</p> : null;
  }
  // A save whose names this page can't read is still a save — but only when the ask is over: an answer that holds no
  // entry for this line (a save older than the fifty kept) says nothing here, as it always did.
  if (paths.length === 0)
    return unread ? <p className={styles.line}>{t("savedUnnamed")}</p> : null;
  const beganWith: readonly string[] = Array.isArray(starts)
    ? starts
    : Array.isArray(data.main)
      ? ["NAPKIN.md"]
      : [];
  return (
    <p className={styles.line}>
      {show === undefined ? (
        "Saved to your notes"
      ) : (
        <button
          type="button"
          className={styles.show}
          onClick={() => show()}
          title="Show what was written"
        >
          Saved to your notes
        </button>
      )}
      :{" "}
      {paths.map((path, place) => {
        const file = path.split("/").at(-1) ?? path;
        const changed = beganWith.includes(path);
        const name =
          path.endsWith("/daily") || days?.includes(path) === true
            ? "today's note"
            : changed
              ? file
              : file.replace(/\.md$/, "");
        const href = addressOf(root, path);
        return (
          <span key={path}>
            {place > 0 ? ", " : ""}
            {href === undefined ? (
              name
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {name}
              </a>
            )}
            {!changed ? null : show === undefined ? (
              " changed"
            ) : (
              <>
                {" "}
                <button
                  type="button"
                  className={styles.show}
                  onClick={() => show(path)}
                  aria-label={`changed: show what changed in ${file}`}
                  title={`Show what changed in ${file}`}
                >
                  changed
                </button>
              </>
            )}
          </span>
        );
      })}
    </p>
  );
}

/** The composer's own part: one line under the message box, for the people this chat's notes aren't. */
function StatePart({ where: { session, conversation } }: ComposerButtonProps) {
  return session === undefined || conversation === undefined ? null : (
    <State
      conversation={conversation}
      key={`${session}/${conversation}`}
      session={session}
    />
  );
}

/** That the chat's notes are being saved, when they last were, or that they couldn't be: state only, nothing to press. */
function State({
  session,
  conversation,
}: {
  readonly session: SessionId;
  readonly conversation: ConversationKey;
}) {
  const me = useMe();
  const { t } = useMessages(messages);
  const hold = useHeld(DistillState, { session, conversation }, NO_MEMBERS);
  const reader: Reader | undefined =
    hold.kind === "ready" ? hold.held.can.read : undefined;
  const { overlap: ask } = useAction(reader);
  const [said, setSaid] = useState<Said>();
  const owner = me?.kind === "person" && me.owner === true;
  // A run leaves no entry in the chat while it works, so the line asks: once, then at a distance, for as long as the
  // chat is on the page. The owner's page asks nothing: it has the line under the answer.
  useEffect(() => {
    if (reader === undefined || owner) return;
    let current = true;
    const once = () =>
      void ask((ctx) => reader.said({}, ctx)).then((result) => {
        if (current && result.kind === "done") setSaid(result.value as Said);
      });
    once();
    const timer = setInterval(once, POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [reader, ask, owner, session, conversation]);
  // The owner has the line under the answer, and with more in it than this one says.
  if (owner) return null;
  if (said === undefined) return null;
  const line =
    said.runs === true
      ? t("stateSaving")
      : said.failed === true
        ? t("stateFailed")
        : typeof said.at === "number"
          ? t("stateSaved")
          : undefined;
  return line === undefined ? null : (
    <p className={styles.state} role="status">
      {line}
    </p>
  );
}

export default defineFacet((_host, self) => {
  entryRenderer(
    self,
    { kind: "pc.distill:saved" } as unknown as Entry<Saved>,
    Line,
  );
  // The line UNDER the message box, in the row of chips the composer's frame carries — where the timers' own line stands
  // (pi-heartbeat, composer footer's "below"): every such part shows at every width, where a phone keeps only the first
  // two of the composer's buttons and folds the rest into More. This plugin's own line, not a row in the subagents' list of
  // waits: that list's rows carry an icon of two, and the state of a save is not a wait of the chat's.
  composerPart(self, {
    slot: "below",
    part: distillPlugin.id("state"),
    component: StatePart,
  });
  collect(self, AnswerReaders, [{ name: "pc.distill", read: readable }]);
  distillCommands(self);
  self.contribute(Translations, messages.translations);
});
