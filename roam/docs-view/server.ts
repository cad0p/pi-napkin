// The server half: tells the page where this slice's Docs is and which folder is which page there.
import { readFileSync } from "node:fs";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { PageHeadScripts } from "@earendil-works/pi-roam/v1/server";
import { type DocsPlaces, docsPlaces } from "./docs-address.ts";
import { docsViewPlugin, PLACES } from "./plugin.ts";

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
  contribute(host, docsViewPlugin.id("places"), (self) => {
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
