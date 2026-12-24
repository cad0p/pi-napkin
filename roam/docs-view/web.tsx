// A note of the vault in Docs, in Pi Roam's File pane: the slice's own SilverBullet in a frame, and a button that opens
// it on its own. Any other Markdown file stays Pi Roam's, and so do its viewers for a note, in the pane's menu.
import { ButtonLink, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import {
  type FileViewerProps,
  fileViewer,
} from "@earendil-works/pi-roam/v1/web/files";
import { useEffect, useState } from "react";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsNote, docsPlaces, docsUrl } from "./docs-address.ts";
import { docsViewPlugin, messages, PLACES } from "./plugin.ts";
import styles from "./web.module.css";

/** How long Docs may take to say whether this browser is signed in. */
const ANSWER_MS = 10_000;

/** Never the page around it: a note's own script must not send this tab anywhere (no top navigation). */
const SANDBOX =
  "allow-same-origin allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";

const places = () =>
  docsPlaces(document.documentElement.getAttribute(PLACES) ?? "");

/** The address of file `path` in Docs, if it is a note there. */
function addressOf(path: string): string | undefined {
  const here = places();
  const note = here && docsNote(here, path);
  return here && note && docsUrl(here.url, note);
}

/**
 * Whether this browser is signed in to Docs, asked with a picture behind its sign-in: signed out, the answer is a page.
 * A frame can't be asked: the sign-in refuses to be framed, and the frame would only stay empty.
 */
function signedIn(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const picture = new Image();
    const done = (is: boolean) => {
      clearTimeout(late);
      resolve(is);
    };
    const late = setTimeout(done, ANSWER_MS, false);
    picture.onload = () => done(true);
    picture.onerror = () => done(false);
    picture.src = new URL("/.client/logo.png?roam=" + Date.now(), address).href;
  });
}

function DocsNote({ file, onStatus }: FileViewerProps) {
  const { t } = useMessages(messages);
  const address = addressOf(file.path);
  const [signed, setSigned] = useState<boolean>();
  useEffect(() => {
    if (address === undefined || signed === true) return;
    let live = true;
    const ask = () => void signedIn(address).then((is) => live && setSigned(is));
    ask();
    // Back from the tab where they signed in.
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      window.removeEventListener("focus", ask);
    };
  }, [address, signed]);
  const known = signed !== undefined;
  useEffect(() => {
    if (known) onStatus({ kind: "shown" });
  }, [known, onStatus]);

  if (address === undefined || !known) return null;
  if (!signed)
    return (
      <div className={styles.out} data-docs-view="signed-out">
        <Text>{t("signedOut")}</Text>
        <ButtonLink
          hierarchy="secondary"
          href={address}
          target="_blank"
          rel="noreferrer"
        >
          {t("signIn")}
        </ButtonLink>
      </div>
    );
  return (
    <div className={styles.view} data-docs-view="note">
      <div className={styles.bar}>
        <ButtonLink
          density="compact"
          hierarchy="tertiary"
          href={address}
          target="_blank"
          rel="noreferrer"
        >
          {t("fullScreen")}
        </ButtonLink>
      </div>
      <iframe
        className={styles.frame}
        src={address}
        title={file.name}
        sandbox={SANDBOX}
        allow="clipboard-write"
      />
    </div>
  );
}

export default defineFacet((_host, self) => {
  fileViewer(self, {
    viewer: docsViewPlugin.id("docs"),
    title: messages.message("docs"),
    extensions: ["md"],
    holds: "text",
    // Pi Roam's own field from the slice's patch 0025; without it every Markdown file would come here.
    accepts: (path: string) => addressOf(path) !== undefined,
    component: DocsNote,
  } as Parameters<typeof fileViewer>[1]);
  self.contribute(Translations, messages.translations);
});
