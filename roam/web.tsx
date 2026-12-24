// The one quiet line under an answer: which notes were written from this chat, each a link into Docs, or why none were.
// The entry is passive (no model message), so the chat's agent never reads it and the cache stays whole.
import type { Entry } from "@earendil-works/pi-durable";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import {
  type EntryRendererProps,
  entryRenderer,
} from "@earendil-works/pi-roam/v1/web/transcript";
import styles from "./web.module.css";

type Saved = {
  readonly paths?: readonly string[];
  readonly where?: string;
  readonly failed?: string;
  /** Whether it is tried again by itself. */
  readonly again?: boolean;
};

/** A note's address in Docs: the same piercloud, the docs name instead of this app's. */
export function docsAddress(host: string, path: string): string | undefined {
  const at = host.indexOf(".");
  if (at < 0 || !/\.piercloud\.net$/.test(host)) return undefined;
  return (
    "https://docs" +
    host.slice(at) +
    "/" +
    path.replace(/\.md$/, "").split("/").map(encodeURIComponent).join("/")
  );
}

function Line({ entry }: EntryRendererProps<Saved>) {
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
  if (paths.length === 0) return null;
  return (
    <p className={styles.line}>
      Saved to your notes:{" "}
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
});
