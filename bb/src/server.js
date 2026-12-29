// napkin's bb half, the server artifact: reads the knowledge base (the
// SilverBullet space at <home>/docs) for the Memory page. bb runs it as
// pc-bb, which is in the tenant's group and already a writer of the space; this
// part only reads. Zero imports beyond node builtins (bb bundles it by itself).
//
// Four reads and nothing else: napkin.overview (NAPKIN.md and the pages most
// recently changed), napkin.search, napkin.read, and napkin.docs (where the
// knowledge base's own editor is served: docs.<alias>, a public fact the slice
// converge writes). Every path is resolved inside the space, dot-folders are
// skipped and symlinks are never followed.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";

const MAX_FILES = 5000;
const MAX_BYTES = 512 * 1024;
const RECENT = 12;
const RESULTS = 30;

// The slice converge (pc-tenant slice_gates, the docs gate) writes {"url": ...}
// here: the origin the tenant opens. A public fact, no credential.
export const DOCS_FACT = "/usr/local/share/pc-tenant/docs.json";

/** The knowledge base editor's origin, or null. Only an https origin (or a
 * loopback http one, for a local bb) is ever handed to the app's frame. */
export function docsUrl(file = process.env.PC_DOCS_FACT || DOCS_FACT) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || typeof raw.url !== "string")
    return null;
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    return null;
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    return null;
  if (url.username || url.password) return null;
  return url.origin + "/";
}

export function kbRoot(env = process.env) {
  const home = env.PC_TENANT_HOME || env.HOME || "/home/pc";
  return join(home, "docs");
}

function schema(validate) {
  return { "~standard": { version: 1, vendor: "pi-napkin", validate } };
}
function objectSchema(check) {
  return schema((value) => {
    const problem = check(value);
    if (problem !== null) return { issues: [{ message: problem }] };
    return { value };
  });
}
const anyObject = objectSchema((value) =>
  typeof value === "object" && value !== null ? null : "expected an object",
);
const emptyInput = objectSchema((value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Object.keys(value).length > 0)
    return "expected {}";
  return null;
});
const queryInput = objectSchema((value) => {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.query !== "string"
  )
    return "query must be a string";
  return null;
});
const pathInput = objectSchema((value) => {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.path !== "string" ||
    value.path === ""
  )
    return "path must be a non-empty string";
  return null;
});

/** The title SilverBullet shows: frontmatter title, else the first H1, else the
 * file name without .md. */
export function titleOf(rel, text) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (fm) {
    const t = /^title:\s*["']?(.*?)["']?\s*$/m.exec(fm[1]);
    if (t && t[1] !== "") return t[1];
  }
  const h1 = /^#\s+(.+)$/m.exec(text);
  if (h1) return h1[1].trim();
  return rel.replace(/\.md$/i, "").split("/").pop();
}

/** Every .md page of the space: {rel, mtime, size}; dot entries and symlinks skipped. */
export function listPages(root) {
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= MAX_FILES || depth > 12) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        try {
          const st = lstatSync(full);
          out.push({
            rel: relative(root, full).split(sep).join("/"),
            mtime: st.mtimeMs,
            size: st.size,
          });
        } catch {}
      }
      if (out.length >= MAX_FILES) return;
    }
  };
  walk(root, 0);
  return out;
}

/** A page path from the app, resolved inside the space or null. */
export function resolvePage(root, rel) {
  if (typeof rel !== "string" || rel === "" || rel.includes("\0")) return null;
  const parts = rel.split("/");
  if (
    parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith("."))
  )
    return null;
  if (!/\.md$/i.test(rel)) return null;
  const full = join(root, ...parts);
  try {
    const st = lstatSync(full);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const realRoot = realpathSync(root);
    const real = realpathSync(full);
    if (!real.startsWith(realRoot + sep)) return null;
  } catch {
    return null;
  }
  return full;
}

function readPage(root, rel) {
  const full = resolvePage(root, rel);
  if (full === null) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function preview(text) {
  const body = text
    .replace(/^---\n[\s\S]*?\n---\n?/, "")
    .replace(/^#.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return body.slice(0, 160);
}

export function handlers(root) {
  return {
    "napkin.overview": async () => {
      let available = true;
      try {
        available = lstatSync(root).isDirectory();
      } catch {
        available = false;
      }
      if (!available)
        return { available: false, context: null, recent: [], count: 0 };
      const pages = listPages(root);
      const context = pages.some((p) => p.rel === "NAPKIN.md")
        ? readPage(root, "NAPKIN.md")
        : null;
      const recent = pages
        .filter((p) => p.rel !== "NAPKIN.md")
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, RECENT)
        .map((p) => {
          const text = readPage(root, p.rel) ?? "";
          return {
            path: p.rel,
            title: titleOf(p.rel, text),
            modified: Math.round(p.mtime),
            preview: preview(text),
          };
        });
      return { available: true, context, recent, count: pages.length };
    },
    "napkin.search": async (input) => {
      const terms = String(input.query)
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 2)
        .slice(0, 8);
      if (terms.length === 0) return { results: [] };
      const scored = [];
      for (const page of listPages(root)) {
        const text = readPage(root, page.rel);
        if (text === null) continue;
        const lower = text.toLowerCase();
        const name = page.rel.toLowerCase();
        let matched = 0;
        let hits = 0;
        for (const t of terms) {
          const inName = name.includes(t);
          const count = lower.split(t).length - 1;
          if (inName || count > 0) matched++;
          hits += count + (inName ? 5 : 0);
        }
        if (matched === 0) continue;
        const at = lower.indexOf(terms.find((t) => lower.includes(t)) ?? "\0");
        const snippet =
          at >= 0
            ? text
                .slice(Math.max(0, at - 60), at + 120)
                .replace(/\s+/g, " ")
                .trim()
            : preview(text);
        scored.push({
          path: page.rel,
          title: titleOf(page.rel, text),
          snippet,
          matched,
          hits,
        });
      }
      scored.sort(
        (a, b) =>
          b.matched - a.matched ||
          b.hits - a.hits ||
          a.path.localeCompare(b.path),
      );
      return {
        results: scored
          .slice(0, RESULTS)
          .map(({ path, title, snippet }) => ({ path, title, snippet })),
      };
    },
    "napkin.docs": async () => ({ url: docsUrl() }),
    "napkin.read": async (input) => {
      const text = readPage(root, input.path);
      if (text === null)
        return { found: false, path: input.path, title: "", text: "" };
      return {
        found: true,
        path: input.path,
        title: titleOf(input.path, text),
        text,
      };
    },
  };
}

const contract = {
  "napkin.overview": { input: emptyInput, output: anyObject },
  "napkin.search": { input: queryInput, output: anyObject },
  "napkin.read": { input: pathInput, output: anyObject },
  "napkin.docs": { input: emptyInput, output: anyObject },
};

export default function plugin(bb) {
  bb.rpc.register(contract, handlers(kbRoot()));
}
