// pi-napkin's durable half: napkin for a piercloud slice's agent (pi-durable,
// run by pc-agentd). The knowledge base is the SilverBullet space, which the
// slice mounts at <home>/personal/kb for the person, for SilverBullet and in the
// agent's dev zone. This half gives the agent pi-napkin's two read tools over it
// (kb_search, kb_read) and pi-napkin's context section (the space's NAPKIN.md
// plus the "consult it first" rule). Writing notes stays the agent's ordinary
// write and edit tools.
//
// The loader contract (Goldmine personal/github/pi-napkin/decisions/
// 2026-12-14-napkin-memory-in-a-slice.md): plain ESM, no imports but node:
// builtins (this file is loaded from /opt/pc-extensions/napkin, where
// @earendil-works/* does not resolve; pi-durable's defineExtension and
// defineTool are identity functions, so object literals are the same thing).
// The default export is a factory taking host = { name, log, home, dataDir }.
//
// Every file access goes through the conversation's ExecutionEnv (api.env in a
// tool, input.env in a section): the dev zone, where the coding tools run.
// Nothing here touches the root's filesystem.

const PAGE_SIZE = 10;
const MAX_TERMS = 8;
const MAX_LINES = 6000;
const MAX_READ_CHARS = 60000;
const CONTEXT_MAX_CHARS = 3000;
const CONTEXT_TTL_MS = 60_000;

/** The space as the zone sees it. */
export function kbRoot(home) {
  return String(home).replace(/\/+$/, "") + "/personal/kb";
}

/** One POSIX single-quoted shell word. */
function q(word) {
  return "'" + String(word).replace(/'/g, "'\\''") + "'";
}

function text(value, isError = false) {
  return isError
    ? { output: [{ type: "text", text: value }], isError: true }
    : { output: [{ type: "text", text: value }] };
}

/** Search terms: words of two or more characters, lowercased, at most eight. */
export function searchTerms(query) {
  const seen = new Set();
  for (const raw of String(query)
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.-]+/u)) {
    const term = raw.replace(/^[.-]+|[.-]+$/g, "");
    if (term.length >= 2) seen.add(term);
    if (seen.size >= MAX_TERMS) break;
  }
  return [...seen];
}

/** Rank grep's "path:line:text" lines plus the file list by how many distinct
 * terms each page matches (name and content), then by name hits, then by hits. */
export function rankMatches(root, files, grepLines, terms) {
  const pages = new Map();
  const page = (path) => {
    let entry = pages.get(path);
    if (!entry) {
      entry = { path, terms: new Set(), nameHits: 0, hits: 0, lines: [] };
      pages.set(path, entry);
    }
    return entry;
  };
  const prefix = root + "/";
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const rel = file.slice(prefix.length);
    const name = rel.toLowerCase();
    const matched = terms.filter((t) => name.includes(t));
    if (matched.length === 0) continue;
    const entry = page(rel);
    for (const t of matched) entry.terms.add(t);
    entry.nameHits += matched.length;
  }
  for (const line of grepLines) {
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);
    const m = /^(.*?\.md):(\d+):(.*)$/.exec(rest);
    if (!m) continue;
    const [, rel, lineNo, body] = m;
    const lower = body.toLowerCase();
    const matched = terms.filter((t) => lower.includes(t));
    if (matched.length === 0) continue;
    const entry = page(rel);
    for (const t of matched) entry.terms.add(t);
    entry.hits += matched.length;
    if (entry.lines.length < 3)
      entry.lines.push({
        n: Number(lineNo),
        text: body.trim().slice(0, 240),
        score: matched.length,
      });
  }
  return [...pages.values()].sort(
    (a, b) =>
      b.terms.size - a.terms.size ||
      b.nameHits - a.nameHits ||
      b.hits - a.hits ||
      a.path.localeCompare(b.path),
  );
}

/** Run one shell command in the zone and collect its output (bounded). */
async function run(env, command, context) {
  let out = "";
  const result = await env.exec(
    command,
    {
      timeout: 30,
      onOutput: (chunk) => {
        if (out.length < 4_000_000) out += chunk;
      },
    },
    context,
  );
  if (!result.ok)
    throw new Error(
      String(result.error?.message ?? result.error ?? "the command failed"),
    );
  return { exitCode: result.value.exitCode, out };
}

/** A page name or path, made relative to the space and kept inside it. */
export function pagePath(file) {
  let rel = String(file)
    .trim()
    .replace(/^\[\[|\]\]$/g, "")
    .replace(/\|.*$/, "")
    .replace(/#.*$/, "");
  rel = rel.replace(/^\/+/, "").replace(/^personal\/kb\//, "");
  if (
    rel === "" ||
    rel
      .split("/")
      .some((part) => part === ".." || part === "." || part.startsWith("."))
  )
    return null;
  if (!/\.(md|markdown)$/i.test(rel)) rel += ".md";
  return rel;
}

/** The text under one heading (that heading included), up to the next heading of
 * the same or a higher level; null when no heading has that text. */
export function sectionOf(markdown, heading) {
  const want = String(heading)
    .trim()
    .replace(/^#+\s*/, "")
    .toLowerCase();
  const lines = markdown.split("\n");
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[i]);
    if (!m) continue;
    if (start === -1) {
      if (m[2].toLowerCase() === want) {
        start = i;
        level = m[1].length;
      }
    } else if (m[1].length <= level) {
      return lines.slice(start, i).join("\n");
    }
  }
  return start === -1 ? null : lines.slice(start).join("\n");
}

export function contextSection(root, napkin) {
  const lines = [
    "The knowledge base at " +
      root +
      " is your memory and the person's notes: one Markdown file per page, the same space SilverBullet shows them, linked with [[Page name]].",
    "Before answering, consult it with kb_search, and open a page with kb_read.",
    "When you learn something durable (a preference, a decision, a fact about their work), record it as a note there with your write or edit tool, and keep " +
      root +
      "/NAPKIN.md, the short index of what you remember, current and under 150 words.",
  ];
  if (napkin !== null && napkin.trim() !== "") {
    const body =
      napkin.length > CONTEXT_MAX_CHARS
        ? napkin.slice(0, CONTEXT_MAX_CHARS) + "\n…"
        : napkin;
    lines.push("", "<napkin-context>", body.trim(), "</napkin-context>");
  }
  return lines.join("\n");
}

export default function createNapkin(host = {}) {
  const root = kbRoot(host.home ?? "/home/pc");
  const log = typeof host.log === "function" ? host.log : () => {};
  let cached = { at: 0, text: null };

  const kbSearch = {
    name: "kb_search",
    description:
      "Search the knowledge base (the person's notes and your memory, " +
      root +
      ") for pages matching a query. Returns the best pages with their matching lines; open one with kb_read.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for" },
        page: {
          type: "number",
          description:
            "Page of results (1-based). Pass page+1 when the previous result says to continue.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    replay: "safe",
    async execute(args, api, context) {
      if (!api.env)
        return text(
          "The knowledge base is not reachable right now: this conversation has no environment.",
          true,
        );
      const terms = searchTerms(args.query);
      if (terms.length === 0)
        return text(
          "Give at least one word of two or more characters to search for.",
          true,
        );
      const pageNo = Math.max(1, Math.floor(Number(args.page ?? 1)) || 1);
      const filters = "-name '*.md' -not -path '*/.*'";
      const command =
        "cd " +
        q(root) +
        " 2>/dev/null || { echo NO_KB; exit 0; }; " +
        "find " +
        q(root) +
        " " +
        filters +
        " -type f 2>/dev/null | head -n 20000; echo '\x1e'; " +
        "grep -rIin --include='*.md' --exclude-dir='.*' -F " +
        terms.map((t) => "-e " + q(t)).join(" ") +
        " " +
        q(root) +
        " 2>/dev/null | head -n " +
        String(MAX_LINES);
      let answer;
      try {
        answer = await run(api.env, command, context);
      } catch (error) {
        return text(
          "The knowledge base could not be searched: " +
            String(error?.message ?? error),
          true,
        );
      }
      if (answer.out.startsWith("NO_KB"))
        return text("There is no knowledge base at " + root + " yet.", true);
      const [fileBlock, grepBlock = ""] = answer.out.split("\x1e");
      const files = fileBlock.split("\n").filter(Boolean);
      const ranked = rankMatches(
        root,
        files,
        grepBlock.split("\n").filter(Boolean),
        terms,
      );
      if (ranked.length === 0)
        return text(
          "No page matches " +
            JSON.stringify(String(args.query)) +
            " (" +
            String(files.length) +
            " pages searched).",
        );
      const totalPages = Math.ceil(ranked.length / PAGE_SIZE);
      const shown = ranked.slice((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE);
      let out = shown
        .map((p) => {
          const head =
            "**" +
            p.path +
            "** (" +
            String(p.terms.size) +
            "/" +
            String(terms.length) +
            " terms)";
          const lines = p.lines
            .sort((a, b) => b.score - a.score)
            .map((l) => "  - " + String(l.n) + ": " + l.text);
          return [head, ...lines].join("\n");
        })
        .join("\n\n");
      if (pageNo < totalPages)
        out +=
          "\n\n[Page " +
          String(pageNo) +
          " of " +
          String(totalPages) +
          ". Use kb_search with page " +
          String(pageNo + 1) +
          " to continue.]";
      out += "\n\nOpen a page with kb_read (the path above).";
      return text(out);
    },
  };

  const kbRead = {
    name: "kb_read",
    description:
      "Read a page of the knowledge base (" +
      root +
      ") by its path or page name, optionally only the part under one heading.",
    parameters: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description:
            "Page path relative to the knowledge base, or the page name",
        },
        section: {
          type: "string",
          description: "Heading to extract (its text, without the leading #)",
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    replay: "safe",
    async execute(args, api, context) {
      if (!api.env)
        return text(
          "The knowledge base is not reachable right now: this conversation has no environment.",
          true,
        );
      let rel = pagePath(args.file);
      if (rel === null)
        return text(
          "Name a page inside the knowledge base (no .., no dot-folders).",
          true,
        );
      let read = await api.env.readTextFile(root + "/" + rel, context);
      if (!read.ok) {
        // A bare page name: look for it anywhere in the space, case-insensitively.
        const base = rel.split("/").pop();
        let found = "";
        try {
          const answer = await run(
            api.env,
            "find " +
              q(root) +
              " -not -path '*/.*' -type f -iname " +
              q(base) +
              " 2>/dev/null | head -n 5",
            context,
          );
          found = answer.out.split("\n").filter(Boolean)[0] ?? "";
        } catch {
          found = "";
        }
        if (found === "" || !found.startsWith(root + "/"))
          return text(
            "No page " +
              JSON.stringify(rel) +
              " in the knowledge base. Search for it with kb_search.",
            true,
          );
        rel = found.slice(root.length + 1);
        read = await api.env.readTextFile(found, context);
        if (!read.ok)
          return text("The page " + rel + " could not be read.", true);
      }
      let body = read.value;
      if (args.section !== undefined && String(args.section).trim() !== "") {
        const part = sectionOf(body, args.section);
        if (part === null)
          return text(
            "The page " +
              rel +
              " has no heading " +
              JSON.stringify(String(args.section)) +
              ".",
            true,
          );
        body = part;
      }
      if (body.length > MAX_READ_CHARS)
        body =
          body.slice(0, MAX_READ_CHARS) +
          "\n\n[Truncated at " +
          String(MAX_READ_CHARS) +
          " characters; read one section at a time.]";
      return text("# " + rel + "\n\n" + body);
    },
  };

  return {
    name: "napkin",
    tools: [kbSearch, kbRead],
    sections: [
      {
        key: "napkin",
        async render(input, context) {
          const now = Date.now();
          if (input.env && now - cached.at > CONTEXT_TTL_MS) {
            try {
              const read = await input.env.readTextFile(
                root + "/NAPKIN.md",
                context,
              );
              cached = { at: now, text: read.ok ? read.value : null };
            } catch (error) {
              log(
                "napkin: NAPKIN.md could not be read: " +
                  String(error?.message ?? error),
              );
              cached = { at: now, text: null };
            }
          }
          return contextSection(root, cached.text);
        },
      },
    ],
  };
}
