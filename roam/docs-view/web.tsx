// A note of the vault in Docs, in Pi Roam's File pane: the slice's own SilverBullet in a frame, and a button that opens
// it on its own. Any other Markdown file stays Pi Roam's, and so do its viewers for a note, in the pane's menu.
import { ButtonLink, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import {
  type FileViewerProps,
  fileViewer,
} from "@earendil-works/pi-roam/v1/web/files";
import { type RefObject, useEffect, useRef, useState } from "react";
// Laid beside this file by scripts/build-durable.mjs, from roam/docs-address.ts.
import { docsNote, docsPlaces, docsUrl } from "./docs-address.ts";
import { docsViewPlugin, messages, PICTURE, PLACES } from "./plugin.ts";
import styles from "./web.module.css";

/** How long Docs may take to say whether this browser is signed in. */
const ANSWER_MS = 10_000;

/** A no is asked once more before a note that shows goes away: a network just back is no sign-out. */
const AGAIN_MS = 3_000;

/**
 * A note may run script of its own, and an agent writes notes. It gets no say over the page around it: no navigation of
 * this tab, also not through a window it opens (those keep these limits), and no dialog over the whole page.
 */
const SANDBOX =
  "allow-same-origin allow-scripts allow-forms allow-downloads allow-popups";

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
    picture.src = new URL(PICTURE + "?roam=" + Date.now(), address).href;
  });
}

/** Whether this browser is signed in to the Docs of `address`, asked again whenever the person comes back here. */
function useSignedIn(address: string | undefined): boolean | undefined {
  const [signed, setSigned] = useState<boolean>();
  useEffect(() => {
    if (address === undefined) return;
    let live = true;
    const ask = async () => {
      let is = await signedIn(address);
      if (!is && live) {
        await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
        is = await signedIn(address);
      }
      if (live) setSigned(is);
    };
    void signedIn(address).then((is) => live && setSigned(is));
    const back = () => void ask();
    window.addEventListener("focus", back);
    return () => {
      live = false;
      window.removeEventListener("focus", back);
    };
  }, [address]);
  return signed;
}

const TYPED_IN = "input, textarea, select, [contenteditable]";

/**
 * Keeps what the person types in Pi Roam out of the note's script: a page in a frame can take the keyboard at any
 * moment, and no sandbox stops it. While a field of Pi Roam has the keyboard the frame is inert, so a press or a scroll
 * on the note is seen here and hands the keyboard over. A frame that takes it without one gives it back to the field:
 * inert alone does not stop that (tried in Chromium: hundreds of tries, no key lost).
 */
function useKeyboardGuard(
  around: RefObject<HTMLElement | null>,
  frame: RefObject<HTMLIFrameElement | null>,
) {
  useEffect(() => {
    const [pane, note] = [around.current, frame.current];
    if (pane === null || note === null) return;
    let gave = false;
    const typedIn = (one: EventTarget | null) =>
      one instanceof Element && one.matches(TYPED_IN);
    const came = (event: FocusEvent) => {
      note.inert = typedIn(event.target);
    };
    const left = ({ target: field }: FocusEvent) => {
      if (!note.inert || !(field instanceof HTMLElement) || !typedIn(field))
        return;
      const look = () => {
        if (!note.inert) return;
        if (document.activeElement === note)
          field.focus({ preventScroll: true });
        else note.inert = typedIn(document.activeElement);
      };
      // The element left is still the active one while it says so.
      setTimeout(look);
    };
    const give = () => {
      if (!note.inert) return;
      note.inert = false;
      (document.activeElement as HTMLElement | null)?.blur();
      note.focus();
      gave = true;
    };
    const pressed = () => {
      gave = false;
      give();
    };
    // Else the press that woke the note takes the keyboard to the page behind it.
    const keep = (event: MouseEvent) => {
      if (gave) event.preventDefault();
      gave = false;
    };
    note.inert = typedIn(document.activeElement);
    document.addEventListener("focusin", came, true);
    document.addEventListener("focusout", left, true);
    pane.addEventListener("pointerdown", pressed);
    pane.addEventListener("mousedown", keep);
    pane.addEventListener("wheel", give, { passive: true });
    return () => {
      document.removeEventListener("focusin", came, true);
      document.removeEventListener("focusout", left, true);
      pane.removeEventListener("pointerdown", pressed);
      pane.removeEventListener("mousedown", keep);
      pane.removeEventListener("wheel", give);
    };
  }, [around, frame]);
}

function DocsNote({ file, onStatus }: FileViewerProps) {
  const { t } = useMessages(messages);
  const address = addressOf(file.path);
  const signed = useSignedIn(address);
  const known = signed !== undefined;
  useEffect(() => {
    if (known) onStatus({ kind: "shown" });
  }, [known, onStatus]);

  if (address === undefined || !known) return null;
  if (signed) return <Note address={address} name={file.name} />;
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
}

/** The note at `address`, in its frame. */
function Note({
  address,
  name,
}: {
  readonly address: string;
  readonly name: string;
}) {
  const { t } = useMessages(messages);
  const around = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useKeyboardGuard(around, frame);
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
      <div className={styles.around} ref={around}>
        <iframe
          className={styles.frame}
          src={address}
          title={name}
          ref={frame}
          sandbox={SANDBOX}
          allow="clipboard-write"
        />
      </div>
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
    // Another machine of the person can have the same path, and its file is not the slice's note.
    accepts: (path: string, thisDevice: boolean) =>
      thisDevice && addressOf(path) !== undefined,
    component: DocsNote,
  } as Parameters<typeof fileViewer>[1]);
  self.contribute(Translations, messages.translations);
});
