// napkin's bb half, the app artifact: the Memory page. Two views over the
// knowledge base the agent and the person share (the SilverBullet space):
//   What your agent remembers  its notebook (NAPKIN.md) and the pages most
//                              recently written;
//   Knowledge base             search and read any page;
//   Edit your notes            the knowledge base's own editor (SilverBullet at
//                              docs.<alias>, its own origin behind its own
//                              sign-in), framed here; only home.<alias> may
//                              frame it.
// The first two only read. One store: the same folder is bb's Docs "Knowledge
// base" vault and the editor's space.
// Tenant copy: "your agent", never a path, a service or a product name.

import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import { createElement as h, useEffect, useState } from "react";

export const MEMORY_COPY = {
  title: "Memory",
  intro:
    "Your agent's memory is your knowledge base: the notes you and your agent keep together. It reads them before it answers and writes down what it learns.",
  tabRemembers: "What your agent remembers",
  tabKb: "Knowledge base",
  tabEdit: "Edit your notes",
  editSignIn:
    "If this asks you to sign in, open it in a new tab once, sign in with your passkey, then come back.",
  editOpen: "Open in a new tab",
  editUnavailable: "Your notes editor is not set up on this computer yet.",
  notebookTitle: "Its notebook",
  notebookEmpty:
    "Your agent has not written its notebook yet. It starts one as it learns about you and your work.",
  recentTitle: "Recently written",
  recentEmpty:
    "No notes yet. Ask your agent to remember something, and it shows up here.",
  searchPlaceholder: "Search your notes",
  searchEmpty: "No note matches.",
  pages: (n) => (n === 1 ? "1 note" : String(n) + " notes"),
  editHint: "To edit a note, open it in Docs, in the Knowledge base folder.",
  openDocs: "Open Docs",
  back: "Back",
  loading: "Reading…",
  missing: "This note is gone or cannot be read.",
  unavailable: "Your knowledge base is not reachable right now.",
  ago: (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return "just now";
    if (s < 3600) return String(Math.round(s / 60)) + " min ago";
    if (s < 86400) return String(Math.round(s / 3600)) + " h ago";
    return String(Math.round(s / 86400)) + " d ago";
  },
};

const DOCS_HREF = "/plugins/simple-notes/docs";

/** [[Page]] to the page's path (SilverBullet: file name = page name). */
function linkTarget(name) {
  const clean = name.split("|")[0].split("#")[0].trim();
  return /\.md$/i.test(clean) ? clean : clean + ".md";
}

/** Inline Markdown to React children: **bold**, *em*, `code`, [[page]], [text](https://…). */
function inline(text, open, keyBase) {
  const out = [];
  const re =
    /(\*\*[^*]+\*\*|`[^`]+`|\[\[[^\]]+\]\]|\[[^\]]+\]\((https?:\/\/[^)\s]+)\)|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const key = keyBase + "-" + String(i++);
    if (tok.startsWith("**")) out.push(h("strong", { key }, tok.slice(2, -2)));
    else if (tok.startsWith("`"))
      out.push(
        h(
          "code",
          { key, className: "rounded bg-surface-raised px-1 text-xs" },
          tok.slice(1, -1),
        ),
      );
    else if (tok.startsWith("[[")) {
      const name = tok.slice(2, -2);
      const label = name.includes("|") ? name.split("|")[1] : name;
      out.push(
        h(
          "a",
          {
            key,
            href: "#",
            className: "underline",
            onClick: (e) => {
              e.preventDefault();
              open(linkTarget(name));
            },
          },
          label,
        ),
      );
    } else if (tok.startsWith("[")) {
      const label = /^\[([^\]]+)\]/.exec(tok)[1];
      out.push(
        h(
          "a",
          {
            key,
            href: m[2],
            target: "_blank",
            rel: "noreferrer noopener",
            className: "underline",
          },
          label,
        ),
      );
    } else out.push(h("em", { key }, tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A small Markdown renderer: headings, lists, quotes, code fences, paragraphs.
 * No HTML is ever injected: every node is a React element. */
export function Markdown({ text, open }) {
  const body = String(text).replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = body.split("\n");
  const blocks = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = "b" + String(k++);
    if (/^```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push(
        h(
          "pre",
          {
            key,
            className: "overflow-auto rounded-md bg-surface-raised p-2 text-xs",
          },
          code.join("\n"),
        ),
      );
      continue;
    }
    const hm = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hm) {
      const size =
        hm[1].length === 1
          ? "text-lg"
          : hm[1].length === 2
            ? "text-base"
            : "text-sm";
      blocks.push(
        h(
          "p",
          { key, className: size + " font-medium mt-2" },
          inline(hm[2], open, key),
        ),
      );
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        const depth = Math.floor(/^\s*/.exec(lines[i])[0].length / 2);
        items.push(
          h(
            "li",
            {
              key: key + "-" + String(items.length),
              style: { marginLeft: String(depth) + "rem" },
            },
            inline(
              lines[i].replace(/^\s*([-*+]|\d+\.)\s+(\[[ xX]\]\s+)?/, ""),
              open,
              key + "-" + String(items.length),
            ),
          ),
        );
        i++;
      }
      blocks.push(
        h(
          "ul",
          { key, className: "list-disc pl-5 text-sm flex flex-col gap-0.5" },
          items,
        ),
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i]))
        quote.push(lines[i++].replace(/^>\s?/, ""));
      blocks.push(
        h(
          "blockquote",
          { key, className: "border-l-2 pl-3 text-sm text-muted-foreground" },
          inline(quote.join(" "), open, key),
        ),
      );
      continue;
    }
    if (line.trim() === "") {
      i++;
      continue;
    }
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,6}\s|```|>|\s*([-*+]|\d+\.)\s)/.test(lines[i])
    )
      para.push(lines[i++]);
    blocks.push(
      h("p", { key, className: "text-sm" }, inline(para.join(" "), open, key)),
    );
  }
  return h("div", { className: "flex flex-col gap-2 break-words" }, blocks);
}

function NoteRow({ note, open }) {
  return h(
    "button",
    {
      type: "button",
      className:
        "flex w-full flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left hover:bg-surface-raised",
      onClick: () => open(note.path),
    },
    h("span", { className: "text-sm font-medium" }, note.title),
    note.modified
      ? h(
          "span",
          { className: "text-xs text-muted-foreground" },
          MEMORY_COPY.ago(note.modified),
        )
      : null,
    note.preview || note.snippet
      ? h(
          "span",
          { className: "text-xs text-muted-foreground line-clamp-2" },
          note.preview || note.snippet,
        )
      : null,
  );
}

function NoteView({ path, open, back }) {
  const rpc = useRpc();
  const [note, setNote] = useState(null);
  useEffect(() => {
    let live = true;
    setNote(null);
    rpc.call("napkin.read", { path }).then(
      (answer) => {
        if (live) setNote(answer);
      },
      () => {
        if (live) setNote({ found: false });
      },
    );
    return () => {
      live = false;
    };
  }, [path]);
  return h(
    "div",
    { className: "flex flex-col gap-3" },
    h(
      "div",
      null,
      h(
        "button",
        { type: "button", className: "text-sm underline", onClick: back },
        MEMORY_COPY.back,
      ),
    ),
    note === null
      ? h(
          "p",
          { className: "text-sm text-muted-foreground" },
          MEMORY_COPY.loading,
        )
      : !note.found
        ? h("p", { className: "text-sm" }, MEMORY_COPY.missing)
        : h(
            "div",
            { className: "flex flex-col gap-3" },
            h(Markdown, { text: note.text, open }),
            h(
              "p",
              { className: "text-xs text-muted-foreground" },
              MEMORY_COPY.editHint,
              " ",
              h(
                "a",
                { href: DOCS_HREF, className: "underline" },
                MEMORY_COPY.openDocs,
              ),
            ),
          ),
  );
}

function Remembers({ open }) {
  const rpc = useRpc();
  const [view, setView] = useState(null);
  useEffect(() => {
    let live = true;
    rpc.call("napkin.overview", {}).then(
      (answer) => {
        if (live) setView(answer);
      },
      () => {
        if (live) setView({ available: false });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  if (view === null)
    return h(
      "p",
      { className: "text-sm text-muted-foreground" },
      MEMORY_COPY.loading,
    );
  if (!view.available)
    return h("p", { className: "text-sm" }, MEMORY_COPY.unavailable);
  return h(
    "div",
    { className: "flex flex-col gap-4" },
    h(
      "section",
      { className: "flex flex-col gap-2 rounded-lg border p-3" },
      h("h3", { className: "text-sm font-medium" }, MEMORY_COPY.notebookTitle),
      view.context
        ? h(Markdown, { text: view.context, open })
        : h(
            "p",
            { className: "text-sm text-muted-foreground" },
            MEMORY_COPY.notebookEmpty,
          ),
    ),
    h(
      "section",
      { className: "flex flex-col gap-2" },
      h("h3", { className: "text-sm font-medium" }, MEMORY_COPY.recentTitle),
      view.recent.length === 0
        ? h(
            "p",
            { className: "text-sm text-muted-foreground" },
            MEMORY_COPY.recentEmpty,
          )
        : view.recent.map((note) => h(NoteRow, { key: note.path, note, open })),
    ),
  );
}

function KnowledgeBase({ open }) {
  const rpc = useRpc();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(null);
  const [overview, setOverview] = useState(null);
  useEffect(() => {
    let live = true;
    rpc.call("napkin.overview", {}).then(
      (answer) => {
        if (live) setOverview(answer);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    if (query.trim().length < 2) {
      setResults(null);
      return () => {};
    }
    const timer = setTimeout(() => {
      rpc.call("napkin.search", { query }).then(
        (answer) => {
          if (live) setResults(answer.results);
        },
        () => {
          if (live) setResults([]);
        },
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);
  const list = results !== null ? results : (overview?.recent ?? []);
  return h(
    "div",
    { className: "flex flex-col gap-3" },
    h("input", {
      type: "search",
      value: query,
      placeholder: MEMORY_COPY.searchPlaceholder,
      onChange: (e) => setQuery(e.target.value),
      className: "w-full rounded-md border bg-transparent px-3 py-2 text-sm",
    }),
    overview && overview.available
      ? h(
          "p",
          { className: "text-xs text-muted-foreground" },
          MEMORY_COPY.pages(overview.count),
        )
      : null,
    results !== null && results.length === 0
      ? h(
          "p",
          { className: "text-sm text-muted-foreground" },
          MEMORY_COPY.searchEmpty,
        )
      : null,
    list.map((note) => h(NoteRow, { key: note.path, note, open })),
    h(
      "p",
      { className: "text-xs text-muted-foreground" },
      MEMORY_COPY.editHint,
      " ",
      h("a", { href: DOCS_HREF, className: "underline" }, MEMORY_COPY.openDocs),
    ),
  );
}

function EditNotes() {
  const rpc = useRpc();
  const [docs, setDocs] = useState(null);
  useEffect(() => {
    let live = true;
    rpc.call("napkin.docs", {}).then(
      (answer) => {
        if (live) setDocs(answer);
      },
      () => {
        if (live) setDocs({ url: null });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  if (docs === null)
    return h(
      "p",
      { className: "text-sm text-muted-foreground" },
      MEMORY_COPY.loading,
    );
  if (!docs.url)
    return h("p", { className: "text-sm" }, MEMORY_COPY.editUnavailable);
  return h(
    "div",
    { className: "flex flex-col gap-2" },
    h(
      "div",
      { className: "flex flex-wrap items-baseline justify-between gap-2" },
      h(
        "p",
        { className: "text-xs text-muted-foreground" },
        MEMORY_COPY.editSignIn,
      ),
      h(
        "a",
        {
          href: docs.url,
          target: "_blank",
          rel: "noopener",
          className: "text-sm underline",
        },
        MEMORY_COPY.editOpen,
      ),
    ),
    h("iframe", {
      src: docs.url,
      title: MEMORY_COPY.tabEdit,
      // The editor runs its own scripts on its own origin; allow-same-origin is
      // ITS origin, never bb's (a different host, so it cannot script this page).
      sandbox:
        "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals",
      referrerPolicy: "no-referrer",
      className: "w-full rounded-lg border",
      style: { height: "calc(100dvh - 15rem)", minHeight: "28rem" },
    }),
  );
}

function MemoryPage() {
  const [tab, setTab] = useState("remembers");
  const [path, setPath] = useState(null);
  const tabButton = (id, label) =>
    h(
      "button",
      {
        type: "button",
        "aria-pressed": tab === id,
        onClick: () => {
          setTab(id);
          setPath(null);
        },
        className:
          tab === id
            ? "rounded-md bg-surface-raised px-3 py-1.5 text-sm"
            : "rounded-md px-3 py-1.5 text-sm text-muted-foreground",
      },
      label,
    );
  return h(
    "div",
    { className: "h-full overflow-auto" },
    h(
      "div",
      { className: "mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 md:p-5" },
      h("p", { className: "text-sm text-muted-foreground" }, MEMORY_COPY.intro),
      h(
        "div",
        { className: "flex flex-wrap gap-1", role: "tablist" },
        tabButton("remembers", MEMORY_COPY.tabRemembers),
        tabButton("kb", MEMORY_COPY.tabKb),
        tabButton("edit", MEMORY_COPY.tabEdit),
      ),
      path !== null
        ? h(NoteView, { path, open: setPath, back: () => setPath(null) })
        : tab === "remembers"
          ? h(Remembers, { open: setPath })
          : tab === "kb"
            ? h(KnowledgeBase, { open: setPath })
            : h(EditNotes),
    ),
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "memory",
    title: MEMORY_COPY.title,
    icon: "Brain",
    path: "memory",
    component: MemoryPage,
  });
});
