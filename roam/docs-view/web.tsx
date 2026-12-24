// A note of the vault in Pi Roam's File pane: Pi Roam's own Markdown view, under a button that opens the note in the
// slice's SilverBullet, in a new tab. Any other Markdown file stays as it is.
import { ButtonLink } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import {
  type FileViewerProps,
  FileViewers,
  fileViewer,
} from "@earendil-works/pi-roam/v1/web/files";
import { useEffect } from "react";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsNote, docsPlaces, docsUrl } from "./docs-address.ts";
import { docsViewPlugin, messages, PLACES } from "./plugin.ts";
import styles from "./web.module.css";

const VIEWER = docsViewPlugin.id("note");

/** The address of file `path` in Docs, if it is a note there. */
function addressOf(path: string): string | undefined {
  const here = docsPlaces(document.documentElement.getAttribute(PLACES) ?? "");
  const note = here && docsNote(here, path);
  return here && note && docsUrl(here.url, note);
}

/** Pi Roam's own viewer of a Markdown file. */
function useMarkdown() {
  for (const { value } of useRegistry(FileViewers)?.values() ?? [])
    if (value.viewer !== VIEWER && value.extensions.includes("md"))
      return value.component;
  return undefined;
}

function Note(props: FileViewerProps) {
  const { t } = useMessages(messages);
  const Markdown = useMarkdown();
  const { onStatus } = props;
  useEffect(() => {
    if (Markdown === undefined) onStatus({ kind: "shown" });
  }, [Markdown, onStatus]);
  return (
    <div data-docs-view="note">
      <div className={styles.bar}>
        <ButtonLink
          density="compact"
          hierarchy="tertiary"
          href={addressOf(props.file.path)}
          target="_blank"
          rel="noreferrer"
        >
          {t("fullScreen")}
        </ButtonLink>
      </div>
      {Markdown && <Markdown {...props} />}
    </div>
  );
}

export default defineFacet((_host, self) => {
  fileViewer(self, {
    viewer: VIEWER,
    title: messages.message("note"),
    extensions: ["md"],
    holds: "text",
    // Pi Roam's own field from the slice's patch 0025; without it every Markdown file would come here.
    // Another machine of the person can have the same path, and its file is not the slice's note.
    accepts: (path: string, thisDevice: boolean) =>
      thisDevice && addressOf(path) !== undefined,
    component: Note,
  } as Parameters<typeof fileViewer>[1]);
  self.contribute(Translations, messages.translations);
});
