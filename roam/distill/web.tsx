// The one quiet line under an answer: which notes were written from this chat, each a link into Docs, or why none were.
// Its first words open the commit beside the chat: exactly what was written.
// The entry is passive (no model message), so the chat's agent never reads it and the cache stays whole.
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  type EntryRendererProps,
  entryRenderer,
  useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { ChangesPaneToken } from "@earendil-works/pi-roam/v1/web/vcs";
import { distillCommands } from "./commands.tsx";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsAddress } from "./docs-address.ts";
import { messages } from "./plugin.ts";
import styles from "./web.module.css";

type Saved = {
  readonly paths?: readonly string[];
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

function Line({ entry }: EntryRendererProps<Saved>) {
  const side = useSessionSide();
  const { root, sha } = entry.data ?? {};
  const show =
    side !== undefined && root?.startsWith("/") && FULL_ID.test(sha ?? "")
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
  return (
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
        const name = path.replace(/\.md$/, "").split("/").at(-1);
        const href = path.endsWith(".md")
          ? docsAddress(location.host, path)
          : undefined;
        return (
          <span key={path}>
            {at > 0 ? ", " : ""}
            {href === undefined ? (
              path.endsWith("/daily") ? (
                "today's note"
              ) : (
                name
              )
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
}

export default defineFacet((_host, self) => {
  entryRenderer(
    self,
    { kind: "pc.distill:saved" } as unknown as Entry<Saved>,
    Line,
  );
  distillCommands(self);
  self.contribute(Translations, messages.translations);
});
