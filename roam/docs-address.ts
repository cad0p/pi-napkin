/** A note's address in Docs, for every plugin here: the same piercloud, the docs name instead of the app's. */
export function docsAddress(host: string, path: string): string | undefined {
  const at = host.indexOf(".");
  if (at < 0 || !/\.piercloud\.net$/.test(host)) return undefined;
  return docsUrl("https://docs" + host.slice(at), path);
}

/** Note `path` (inside Docs, with its .md) at the Docs of `origin`. */
export function docsUrl(origin: string, path: string): string {
  return (
    origin +
    "/" +
    path.replace(/\.md$/, "").split("/").map(encodeURIComponent).join("/")
  );
}

/**
 * What a slice says of its Docs (/usr/local/share/pc-tenant/docs.json): its address, the folder it shows, and each folder
 * linked into that one, by name, with its real place.
 */
export type DocsPlaces = {
  readonly url: string;
  readonly root: string;
  readonly links: Readonly<Record<string, string>>;
};

/** `text` as those facts, or nothing. Only a plain https origin is opened, or http on this very machine. */
export function docsPlaces(text: string): DocsPlaces | undefined {
  try {
    const { url, root, links } = JSON.parse(text);
    const origin = new URL(url);
    const here = ["localhost", "127.0.0.1"].includes(origin.hostname);
    if (origin.protocol !== "https:" && !(origin.protocol === "http:" && here))
      return undefined;
    if (origin.username || origin.password) return undefined;
    if (typeof root !== "string" || !root.startsWith("/")) return undefined;
    const kept = Object.entries(links ?? {}).filter(
      (one): one is [string, string] =>
        typeof one[1] === "string" && one[1].startsWith("/"),
    );
    return { url: origin.origin, root, links: Object.fromEntries(kept) };
  } catch {
    return undefined;
  }
}

/** The attribute of <html> where a slice's page holds those facts (its plugin pc.docs-view writes them). */
export const PLACES = "data-pc-docs";

/** The note a file of the machine is in Docs ("Notes/People/Ada.md"), or nothing: not a note, or not in Docs. */
export function docsNote(
  { root, links }: DocsPlaces,
  path: string,
): string | undefined {
  const under = (folder: string) =>
    path.startsWith(folder + "/") ? path.slice(folder.length + 1) : undefined;
  let note = under(root);
  if (note === undefined)
    for (const [name, place] of Object.entries(links)) {
      const rest = under(place);
      if (rest !== undefined) note = name + "/" + rest;
    }
  if (note === undefined || !note.endsWith(".md")) return undefined;
  const names = note.split("/");
  // A hidden folder (.git, .napkin) is not in Docs, and neither is a path that climbs.
  if (names.some((name) => name === "" || name.startsWith(".")))
    return undefined;
  return note;
}
