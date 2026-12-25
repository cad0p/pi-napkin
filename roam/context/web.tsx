// The vault's overview in a chat, folded as in the pi CLI: one line, and the text the agent got under it.
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
  type EntryRendererProps,
  entryRenderer,
} from "@earendil-works/pi-roam/v1/web/transcript";
import styles from "./web.module.css";

function Overview({ entry }: EntryRendererProps<object>) {
  const text = (entry.model ?? [])
    .flatMap(({ content }) => (typeof content === "string" ? [content] : []))
    .join("\n\n");
  const notes = [...text.matchAll(/^<napkin-note path="(.+)">$/gm)]
    .map((note) => note[1])
    .join(", ");
  return (
    <details className={styles.overview}>
      <summary>
        📜 {notes === "" ? "napkin vault context" : `napkin notes: ${notes}`}
      </summary>
      <pre>{text}</pre>
    </details>
  );
}

/** The notes didn't come: one quiet line, its reason on hover. */
function Failed({
  entry,
}: EntryRendererProps<{ readonly line?: string; readonly reason?: string }>) {
  return (
    <p className={styles.failed} title={entry.data?.reason}>
      {entry.data?.line}
    </p>
  );
}

export default defineFacet((_host, self) => {
  entryRenderer(
    self,
    { kind: "pc.napkin:failed" } as unknown as Entry<{
      readonly line?: string;
      readonly reason?: string;
    }>,
    Failed,
  );
  entryRenderer(
    self,
    { kind: "pc.napkin:overview" } as unknown as Entry<object>,
    Overview,
  );
});
