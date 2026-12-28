import { expect, test } from "vitest";
import { OUTDATED, refresh, renderNotes } from "./context-refresh";
import { renderNote } from "./folder-notes";

const overview = (...rows: [folder: string, words: string, notes: number][]) =>
  `<napkin-overview>\n${rows.map(([folder, words, notes]) => `${folder}/\n  keywords: ${words}\n  notes: ${notes}`).join("\n")}\n</napkin-overview>`;
const root = (text: string) => ({ path: "NAPKIN.md", text });
const shown = [
  { id: "n", text: renderNotes([root("blue")]) },
  { id: "o", text: overview(["a", "x", 1], ["b", "y", 1]) },
];

test("nothing changed, or only note counts did: no message", () => {
  const now = overview(["a", "x", 7], ["b", "y", 9]);
  expect(refresh(shown, [root("blue")], now, false)).toEqual({ edits: [] });
  expect(refresh(shown, [root("blue")], now, true)).toEqual({ edits: [] });
});

test("one message with the changed note and folders, once", () => {
  const now = overview(["a", "z", 1], ["c", "new", 1]);
  const { edits, add } = refresh(shown, [root("red")], now, false);
  expect(edits).toEqual([]);
  expect(add).toContain(renderNote(root("red")));
  expect(add).toContain(
    "<napkin-overview-changes>\na/\n  keywords: z\n  notes: 1\nc/\n  keywords: new\n  notes: 1\nno longer listed: b/\n</napkin-overview-changes>",
  );
  const after = [...shown, { id: "p", text: add ?? "" }];
  expect(refresh(after, [root("red")], now, false)).toEqual({ edits: [] });
  // In place: the originals carry it, the message goes.
  expect(refresh(after, [root("red")], now, true)).toEqual({
    edits: [
      { id: "n", content: renderNotes([root("red")]) },
      { id: "o", content: now },
      { id: "p" },
    ],
  });
});

test("changes from an overview that may be out of date say so", () => {
  const stale = (text: string) => text.replace("\n</", `\n\n${OUTDATED}\n</`);
  const same = stale(overview(["a", "x", 1], ["b", "y", 1]));
  expect(refresh(shown, [root("blue")], same, false)).toEqual({ edits: [] });
  const now = stale(overview(["a", "z", 1], ["b", "y", 1]));
  expect(refresh(shown, [root("blue")], now, false).add).toContain(
    `  notes: 1\n${OUTDATED}\n</napkin-overview-changes>`,
  );
});

test("an overview that isn't built is not spoken of; a removed note is", () => {
  expect(refresh(shown, [root("blue")], undefined, false).add).toBeUndefined();
  expect(refresh(shown, [], undefined, false).add).toContain("was removed");
});
