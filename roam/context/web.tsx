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
  return (
    <details className={styles.overview}>
      <summary>📜 napkin vault context</summary>
      <pre>{text}</pre>
    </details>
  );
}

export default defineFacet((_host, self) => {
  entryRenderer(
    self,
    { kind: "pc.napkin:overview" } as unknown as Entry<object>,
    Overview,
  );
});
