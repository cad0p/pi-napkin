// The one quiet line under an answer: which notes were written from this chat, each a link into Docs, or why none were.
// Its first words open the commit beside the chat: exactly what was written.
// The entry is passive (no model message), so the chat's agent never reads it and the cache stays whole.
import type { Entry } from "@earendil-works/pi-durable";
import {
  collect,
  defineFacet,
  plugin,
  Translations,
} from "@earendil-works/pi-roam/v1";
import {
  type EntryRendererProps,
  entryRenderer,
  useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { ChangesPaneToken } from "@earendil-works/pi-roam/v1/web/vcs";
import { distillCommands } from "./commands.tsx";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsNote, docsPlaces, docsUrl, PLACES } from "./docs-address.ts";
import { messages, PATCHED } from "./plugin.ts";
import { readable } from "./readable.ts";
import styles from "./web.module.css";

type Saved = {
  /** The notes, inside the vault. An older version said "<folder>/daily" for the day's note: which day isn't known then. */
  readonly paths?: readonly string[];
  /** Which of them are the day's note. */
  readonly days?: readonly string[];
  /** The lines of NAPKIN.md that changed, "- before" and "+ after": every new chat follows it, so the person sees them here. */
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

const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

function Line({ entry }: EntryRendererProps<Saved>) {
  const side = useSessionSide();
  const { root, sha } = entry.data ?? {};
  const show =
    PATCHED &&
    side !== undefined &&
    root?.startsWith("/") &&
    FULL_ID.test(sha ?? "")
      ? // A slice's own patch lets the Changes pane show one commit; the published types know a conversation only.
        () => side.open(ChangesPaneToken, { root, commit: sha } as never)
      : undefined;
  const paths = Array.isArray(entry.data?.paths)
    ? entry.data.paths.filter((one) => typeof one === "string")
    : [];
  if (typeof entry.data?.failed === "string")
    return (
      <p className={styles.line}>
        Not saved to your notes: {entry.data.failed}.
        {entry.data.again === true ? " It is tried again by itself." : ""}
      </p>
    );
  if (typeof entry.data?.said === "string")
    return <p className={styles.line}>{entry.data.said}</p>;
  if (paths.length === 0) return null;
  const main = Array.isArray(entry.data?.main)
    ? entry.data.main.filter((one) => typeof one === "string")
    : [];
  const saved = (
    <p className={styles.line}>
      {show === undefined ? (
        "Saved to your notes"
      ) : (
        <button
          type="button"
          className={styles.show}
          onClick={show}
          title="Show what was written"
        >
          Saved to your notes
        </button>
      )}
      :{" "}
      {paths.map((path, at) => {
        const name =
          path.endsWith("/daily") || entry.data?.days?.includes(path) === true
            ? "today's note"
            : path.replace(/\.md$/, "").split("/").at(-1);
        const href = addressOf(root, path);
        return (
          <span key={path}>
            {at > 0 ? ", " : ""}
            {href === undefined ? (
              name
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {name}
              </a>
            )}
          </span>
        );
      })}
    </p>
  );
  if (main.length === 0) return saved;
  return (
    <>
      {saved}
      <p className={styles.line}>NAPKIN.md changed:</p>
      <pre className={styles.changed}>{main.join("\n")}</pre>
    </>
  );
}

export default defineFacet((_host, self) => {
  entryRenderer(
    self,
    { kind: "pc.distill:saved" } as unknown as Entry<Saved>,
    Line,
  );
  collect(self, AnswerReaders, [{ name: "pc.distill", read: readable }]);
  distillCommands(self);
  self.contribute(Translations, messages.translations);
});
