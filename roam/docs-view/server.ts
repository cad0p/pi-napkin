// The server half: the page may frame this slice's own Docs and ask it for one picture, and nothing else is opened.
import { readFileSync } from "node:fs";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { Http, PageHeadScripts } from "@earendil-works/pi-roam/v1/server";
import { type DocsPlaces, docsPlaces } from "./docs-address.ts";
import { docsViewPlugin, PICTURE, PLACES } from "./plugin.ts";

const FACT = "/usr/local/share/pc-tenant/docs.json";

function read(): DocsPlaces | undefined {
  try {
    return docsPlaces(readFileSync(process.env.PC_DOCS_FACT || FACT, "utf8"));
  } catch {
    // No Docs on this slice: every note stays Pi Roam's own.
    return undefined;
  }
}

export default defineFacet((host) => {
  const places = read();
  if (places === undefined) return;
  contribute(host, docsViewPlugin.id("frame"), (self) => {
    self.contribute(Http, {
      csp: { "frame-src": [places.url], "img-src": [places.url + PICTURE] },
    });
    // Whoever gets this page is past the slice's own sign-in, and this is a home path and folder names, no secret.
    // Twice in JSON: the text is a string of the script, and no "<" of it can end that script.
    const text = JSON.stringify(JSON.stringify(places)).replace(
      /</g,
      "\\u003c",
    );
    self.contribute(PageHeadScripts, {
      source: `document.documentElement.setAttribute("${PLACES}", ${text});`,
      when: "always",
    });
  });
});
