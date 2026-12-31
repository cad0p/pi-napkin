import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  CHANGES_ASKED,
  mainNoteChanges,
} from "../../shared/distill/folder-note-ops.ts";
import { NAPKIN_MAIN_CHANGED_CUSTOM_TYPE } from "../shared/custom-types";
import { MAIN_NOTE } from "../steering/note-rules";
import { runGit } from "./distill-workspace";

/**
 * What distills changed in NAPKIN.md since a chat was last told, handed to `tell`. One mark per vault: a run that ended
 * after its session is told in the next one, and nothing twice. `since` is where to begin without it. Without `tell`
 * nobody would see it: that only says where to begin.
 */
export function mainNoteNews(
  vault: string,
  since?: string,
  tell?: (lines: string[]) => void,
): void {
  const head = runGit(vault, ["rev-parse", "HEAD"]).stdout.trim();
  if (!isCommit(head)) return;
  // In .git: nothing there is saved with the notes, or taken for a run's folder as in the cache.
  const at = ["rev-parse", "--git-path", "napkin-main-note-told"];
  const mark = path.resolve(vault, runGit(vault, at).stdout.trim());
  const known = fs.existsSync(mark);
  if (tell === undefined) {
    if (!known) fs.writeFileSync(mark, since ?? head);
    return;
  }
  const told = known ? fs.readFileSync(mark, "utf-8").trim() : (since ?? head);
  if (told !== head) {
    // Its text goes to git only as a commit's name.
    const log = isCommit(told)
      ? runGit(vault, [
          "log",
          "--reverse",
          "--basic-regexp",
          "--grep=^Distill-Run: ",
          ...CHANGES_ASKED,
          `${told}..HEAD`,
          "--",
          MAIN_NOTE,
        ])
      : undefined;
    const lines =
      log?.status === 0
        ? mainNoteChanges(log.stdout)
        : [`Since when can't be told. All its changes: ${HISTORY}`];
    if (lines.length > 0) tell(lines);
  }
  if (told !== head || !known) fs.writeFileSync(mark, head);
}

const HISTORY = `git log -p --text -- ${MAIN_NOTE}`;
const isCommit = (text: string): boolean =>
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text);

/** Says in the chat what changed; no model reads it. Only pi's own screen draws it: an app over RPC has a UI, but not this. */
export function tellMainNote(
  pi: ExtensionAPI,
  mode: string,
  vault: string,
  since?: string,
): void {
  mainNoteNews(
    vault,
    since,
    mode === "tui"
      ? (lines) => pi.appendEntry(NAPKIN_MAIN_CHANGED_CUSTOM_TYPE, lines)
      : undefined,
  );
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
              line.startsWith("+ ")
                ? "toolDiffAdded"
                : line.startsWith("- ")
                  ? "toolDiffRemoved"
                  : "dim",
              line,
            ),
          ),
        ].join("\n"),
        1,
        0,
      ),
  );
}
