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
  readonly failed?: string;
  /** What a person's own command came to, in words. */
  readonly said?: string;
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

/** What the chat's worker says of its notes: whether a save runs now, when the last one saved, or why it couldn't. */
type Said = {
  readonly runs: boolean;
  readonly at?: number | undefined;
  readonly failed?: string | undefined;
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

/** A time as a person reads it on this device: "14:02". */
function clock(at: number): string {
  const when = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(when.getHours())}:${pad(when.getMinutes())}`;
}

/** The notes of the save this line is about: the newest ones the chat's document keeps, else an older line's own. */
function namesOf(
  entry: Saved,
  recent: readonly SavedNote[] | undefined,
): SavedNote | undefined {
  if (typeof entry.at !== "number") return undefined;
  return recent?.find((one) => one.at === entry.at);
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
  const side = useSessionSide();
  const hold = useHeld(DistillState, { session, conversation }, NO_MEMBERS);
  const reader: Reader | undefined =
    hold.kind === "ready" ? hold.held.can.read : undefined;
  const { overlap: ask } = useAction(reader);
  const [recent, setRecent] = useState<readonly SavedNote[]>();
  const data: Saved = entry.data ?? {};
  const at = data.at;
  // The names come with the line's own save, once: an entry's data never carries them.
  useEffect(() => {
    if (reader === undefined || at === undefined || recent !== undefined)
      return;
    let current = true;
    void ask((ctx) => reader.saved({}, ctx)).then((result) => {
      if (current && result.kind === "done")
        setRecent((result.value.recent ?? []) as SavedNote[]);
    });
    return () => {
      current = false;
    };
  }, [reader, ask, at, recent]);
  const kept = namesOf(data, recent);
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
  if (typeof data.failed === "string")
    return (
      <p className={styles.line}>
        Not saved to your notes: {data.failed}.
        {data.again === true ? " It is tried again by itself." : ""}
      </p>
    );
  if (typeof data.said === "string")
    return <p className={styles.line}>{data.said}</p>;
  if (paths.length === 0) return null;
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
  // A run leaves no entry in the chat while it works, so the line asks: once, then at a distance, for as long as the
  // chat is on the page.
  useEffect(() => {
    if (reader === undefined) return;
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
  }, [reader, ask, session, conversation]);
  // The owner has the line under the answer, and with more in it than this one says.
  if (me?.kind === "person" && me.owner === true) return null;
  if (said === undefined) return null;
  const line =
    said.runs === true
      ? t("stateSaving")
      : typeof said.failed === "string"
        ? t("stateFailed")
        : typeof said.at === "number"
          ? t("stateSaved", clock(said.at))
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
  // The line under the message box, beside the timers and the subagents that stand there: this plugin's own (a row in
  // their list needs an icon they don't have, and the state of a save is not a wait of the chat's).
  composerPart(self, {
    slot: "footer",
    part: distillPlugin.id("state"),
    component: StatePart,
  });
  collect(self, AnswerReaders, [{ name: "pc.distill", read: readable }]);
  distillCommands(self);
  self.contribute(Translations, messages.translations);
});
