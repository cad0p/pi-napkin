import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { changedLines } from "../../shared/distill/folder-note-ops.ts";
import { NAPKIN_MAIN_CHANGED_CUSTOM_TYPE } from "../shared/custom-types";
import { MAIN_NOTE } from "../steering/note-rules";
import { runGit } from "./distill-workspace";

/**
 * The lines of NAPKIN.md that distills changed since a chat was last told, "- before" and "+ after". One mark per vault:
 * a run that ended after its session is told in the next one, and nothing twice. `since` is where to begin without it.
 */
export function mainNoteNews(vault: string, since?: string): string[] {
  const head = runGit(vault, ["rev-parse", "HEAD"]).stdout.trim();
  // In .git: nothing there is saved with the notes, or taken for a run's folder as in the cache.
  const at = ["rev-parse", "--git-path", "napkin-main-note-told"];
  const mark = path.resolve(vault, runGit(vault, at).stdout.trim());
  if (!/^[0-9a-f]+$/.test(head)) return [];
  let told = since ?? head;
  try {
    told = fs.readFileSync(mark, "utf-8").trim();
  } catch {
    // The first time.
  }
  if (told !== head || since === undefined) {
    fs.writeFileSync(mark, head);
  }
  if (told === head) return [];
  const log = runGit(vault, [
    "log",
    "--reverse",
    "--grep=^Distill-Run: ",
    "--format=",
    "-U0",
    "-p",
    `${told}..HEAD`,
    "--",
    MAIN_NOTE,
  ]);
  return changedLines(log.stdout);
}

/** Says in the chat what changed; no model reads it. */
export function tellMainNote(
  pi: ExtensionAPI,
  vault: string,
  since?: string,
): void {
  const lines = mainNoteNews(vault, since);
  if (lines.length > 0) pi.appendEntry(NAPKIN_MAIN_CHANGED_CUSTOM_TYPE, lines);
}

export function showMainNote(pi: ExtensionAPI): void {
  pi.registerEntryRenderer?.<string[]>(
    NAPKIN_MAIN_CHANGED_CUSTOM_TYPE,
    (entry, _options, theme) =>
      new Text(
        [
          theme.bold(`${MAIN_NOTE} changed`),
          ...(entry.data ?? []).map((line) =>
            theme.fg(
              line.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved",
              line,
            ),
          ),
        ].join("\n"),
        1,
        0,
      ),
  );
}
