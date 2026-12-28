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

/** Where a Docs address points in the vault: the file on the machine, the note in Docs, and the heading asked for. */
export type DocsFile = {
  /** The file's full path on the machine, with its `.md`. */
  readonly path: string;
  /** Its note in Docs, as docsNote names it (with its `.md`): what docsUrl turns into its address. */
  readonly note: string;
  /** The heading after `#` in the address, decoded, when one is asked. */
  readonly heading: string | undefined;
};

/** A file's name says it is not a note (a picture, a film, a document): its address is the browser's. */
const ATTACHMENT = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tiff?|svg|pdf|mp[3-4]|m4a|m4v|mov|webm|wav|ogg|ogv|flac|zip|tar|gz|tgz|bz2|xz|7z|rar|docx?|xlsx?|pptx?|csv|json|ya?ml|toml|xml|html?|css|js|mjs|ts|tsx|jsx|txt)$/i;

/**
 * The file a Docs address names in `places`, with the note it is in Docs ("Goldmine/Notes/Ada"):
 * `https://docs.<alias>.piercloud.net/Goldmine/Notes/Ada#Heading`. Nothing for another Docs, the root, a folder
 * (a trailing slash), an attachment (a picture or a file), a name Docs keeps out (empty, `.` or `..`, starting
 * `.`), or a percent-encoding that names no name (a malformed escape, an encoded `/` or `\`).
 */
export function docsFile(places: DocsPlaces, href: string): DocsFile | undefined {
  let at: URL;
  try {
    at = new URL(href);
  } catch {
    return undefined;
  }
  if ((at.protocol !== "https:" && at.protocol !== "http:") || at.origin !== places.url) return undefined;
  if (at.username !== "" || at.password !== "") return undefined;
  const written = at.pathname.replace(/^\/+/, "");
  if (written === "" || written.endsWith("/")) return undefined;
  const names: string[] = [];
  for (const raw of written.split("/")) {
    let name: string;
    try {
      name = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (name === "" || name.startsWith(".") || name.includes("/") || name.includes("\\")) return undefined;
    names.push(name);
  }
  if (ATTACHMENT.test(names[names.length - 1]!)) return undefined;
  // A link written with the note's `.md` names the same page as without it.
  const last = names.length - 1;
  if (names[last]!.toLowerCase().endsWith(".md")) {
    names[last] = names[last]!.slice(0, -3);
    if (names[last] === "") return undefined;
  }
  const note = names.join("/") + ".md";
  // docsNote's own way back: the root first, else each linked folder by its name. Its rules decide what is a note
  // at all, and round-tripping keeps the two directions agreeing.
  const found: string[] = [places.root + "/" + note];
  for (const [name, place] of Object.entries(places.links))
    if (note.startsWith(name + "/")) found.push(place + "/" + note.slice(name.length + 1));
  for (const path of found)
    if (docsNote(places, path) === note) return { path, note, heading: headingOf(at.hash) };
  return undefined;
}

/** The heading an address asks for after `#`, decoded; none for no fragment. */
function headingOf(hash: string): string | undefined {
  if (hash.length <= 1) return undefined;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return hash.slice(1);
  }
}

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
