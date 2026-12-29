import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NAPKIN_MARKER, Napkin } from "@cad0p/napkin";
import { afterEach, describe, expect, test, vi } from "vitest";
import napkinContext from "./index";

/**
 * kb_search runs napkin's async search (pi-napkin #187).
 *
 * A sync search holds pi's event loop for its whole duration — 2.2-3.2 s warm
 * and ~6 s cold on the owner's 35k-note vault — so the TUI and every timer in
 * the process freeze for a query. The tool now awaits
 * `Napkin.searchPaginatedAsync` (napkin #140); three properties are pinned
 * here:
 *
 *   1. the tool calls the async method and never the sync one;
 *   2. its result (content AND details) is byte-identical to the sync path's,
 *      proven through the same rendering code by temporarily pointing
 *      `searchPaginatedAsync` at the sync method;
 *   3. a 20 ms probe timer keeps firing (max gap <= 200 ms) while a query is
 *      in flight on a generated multi-thousand-note vault, where the sync
 *      path lets zero ticks run before the call returns.
 *
 * The cold index build stays synchronous inside napkin (one SQLite
 * transaction, napkin #96's remaining block), so property 3 warms the index
 * with one search first — a cold query would block on the build, not on the
 * search.
 */

const SEARCH_CONFIG = {
  // Same shape as the real Goldmine config and index.test.ts's fixture:
  // sibling layout, content root is the parent of .napkin/.
  vault: { root: ".." },
  search: {
    limit: 30,
    resultsPerPage: 10,
    contextLines: 0,
  },
};

function makeVault(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-context-async-"));
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify(SEARCH_CONFIG),
  );
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

interface RegisteredTool {
  name: string;
  execute: (
    _toolCallId: string,
    params: Record<string, unknown>,
    _signal: unknown,
    _onUpdate: unknown,
    ctx: { cwd: string },
  ) => Promise<{
    content: { type: string; text: string }[];
    details?: unknown;
  }>;
}

function loadTool(name: string): RegisteredTool {
  const tools = new Map<string, RegisteredTool>();
  napkinContext({
    registerTool: (t: RegisteredTool) => {
      tools.set(t.name, t);
    },
    registerMessageRenderer: () => {},
    on: () => {},
  } as never);
  const tool = tools.get(name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  return tool;
}

function textOf(result: { content: { type: string; text: string }[] }): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** A fixed vault exercising every branch of the kb_search rendering. */
function fixedFixture(): Record<string, string> {
  const files: Record<string, string> = {};
  // 12 matching notes: two pages of 10 (resultsPerPage: 10) -> paging hint.
  for (let i = 1; i <= 12; i++) {
    const n = String(i).padStart(2, "0");
    files[`notes/note-${n}.md`] =
      `# Note ${n}\n\nneedle content for note ${n}\n`;
  }
  // One note with 12 matching lines: the 5-snippet cap and the +7 hint.
  const many = Array.from({ length: 12 }, (_, i) => `needle line ${i + 1}`);
  files["many.md"] = `# Many\n\n${many.join("\n")}\n`;
  // One over-long line: the 200-char snippet truncation.
  files["long.md"] = `# Long\n\nneedle ${"x".repeat(300)}\n`;
  return files;
}

interface TickSample {
  ticks: number;
  maxGapMs: number;
  wallMs: number;
}

/**
 * Run `call` under a 20 ms probe timer and report the ticks that landed
 * strictly inside the call window plus the largest gap between them (the
 * call's own edges count as boundaries, so a call shorter than one interval
 * reports its length rather than zero).
 */
async function probeDuring(call: () => Promise<unknown>): Promise<TickSample> {
  const ticks: number[] = [];
  const probe = setInterval(() => ticks.push(performance.now()), 20);
  const start = performance.now();
  await call();
  const end = performance.now();
  // Let a timer queued during the call land before the probe is cleared.
  await new Promise((resolve) => setTimeout(resolve, 80));
  clearInterval(probe);

  const inside = ticks.filter((t) => t > start && t < end);
  let maxGapMs = inside.length === 0 ? end - start : inside[0] - start;
  for (let i = 1; i < inside.length; i++) {
    maxGapMs = Math.max(maxGapMs, inside[i] - inside[i - 1]);
  }
  if (inside.length > 0) {
    maxGapMs = Math.max(maxGapMs, end - inside[inside.length - 1]);
  }
  return { ticks: inside.length, maxGapMs, wallMs: end - start };
}

/** A generated vault big enough that a warm sync search is a visible block. */
function makeLargeVault(noteCount: number, bodyChars: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-context-async-"));
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify(SEARCH_CONFIG),
  );
  const filler =
    "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor "
      .repeat(Math.ceil(bodyChars / 73) + 1)
      .slice(0, bodyChars);
  for (let i = 0; i < noteCount; i++) {
    const d = path.join(dir, "notes", `sub${i % 20}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(d, `note-${i}.md`),
      `# Note ${i}\n\nneedle ${i} ${filler}\n`,
    );
  }
  return dir;
}

/** Point the async method at the sync one: the same tool, the old read path. */
function useSyncTwin(): void {
  vi.spyOn(Napkin.prototype, "searchPaginatedAsync").mockImplementation(
    function (
      this: Napkin,
      query: string,
      opts?: Parameters<Napkin["searchPaginated"]>[1],
    ) {
      return Promise.resolve(this.searchPaginated(query, opts));
    },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("kb_search uses napkin's async search", () => {
  test("calls searchPaginatedAsync with the same options and never the sync search", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 12; i++) {
      files[`n${i}.md`] = `# N${i}\n\nneedle body ${i}\n`;
    }
    const vault = makeVault(files);
    const asyncSpy = vi.spyOn(Napkin.prototype, "searchPaginatedAsync");
    const syncSpy = vi.spyOn(Napkin.prototype, "searchPaginated");

    await loadTool("kb_search").execute(
      "t",
      { query: "needle", page: 2 },
      null,
      null,
      { cwd: vault },
    );

    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(asyncSpy.mock.calls[0]?.[0]).toBe("needle");
    expect(asyncSpy.mock.calls[0]?.[1]).toEqual({ page: 2 });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  test("the tool result is byte-identical to the sync path", async () => {
    const vault = makeVault(fixedFixture());
    const tool = loadTool("kb_search");

    // Real async path first (also builds/warms the index), then the same
    // tool with searchPaginatedAsync redirected at the sync method: the
    // rendering code is shared, so any difference in content or details is
    // a difference in the search result itself.
    const asyncRes = await tool.execute("t", { query: "needle" }, null, null, {
      cwd: vault,
    });
    useSyncTwin();
    const syncRes = await tool.execute("t", { query: "needle" }, null, null, {
      cwd: vault,
    });

    expect(textOf(syncRes)).toBe(textOf(asyncRes));
    expect(JSON.stringify(syncRes.details)).toBe(
      JSON.stringify(asyncRes.details),
    );
    // The fixture must actually exercise paging, snippet caps and truncation,
    // or "identical" would be cheap.
    expect(textOf(asyncRes)).toContain("[Page 1 of 2.");
    expect(textOf(asyncRes)).toContain("(+7 more matches)");
    expect(textOf(asyncRes)).toContain("…");
  });

  test("a probe timer keeps firing during a kb_search's cold index build", async () => {
    // This case probed a WARM query until @cad0p/napkin 0.14.0-20261223.0:
    // with the scan engine every note was read per query, so a 200 ms probe
    // window always landed a tick. The FTS5 index answers the same query in
    // milliseconds now — too fast for the probe to see anything — so the
    // heavy work left on the async path is the COLD build, and that is what
    // this probes. The property is unchanged: the loop stays free, because
    // napkin spawns the builder in a child instead of building in this
    // thread. It fails the same way it used to if that build moves back in.
    const vault = makeLargeVault(8000, 4000);
    const tool = loadTool("kb_search");
    const coldSample = await probeDuring(() =>
      tool.execute("t", { query: "needle" }, null, null, { cwd: vault }),
    );
    expect(coldSample.ticks).toBeGreaterThanOrEqual(1);
    expect(coldSample.maxGapMs).toBeLessThanOrEqual(200);

    // A warm repeat is fast by design, so the probe no longer asserts a tick
    // landed inside it — only that nothing in it holds the loop either.
    const warmSample = await probeDuring(() =>
      tool.execute("t", { query: "needle" }, null, null, { cwd: vault }),
    );
    expect(warmSample.maxGapMs).toBeLessThanOrEqual(200);
  }, 180_000);
});
