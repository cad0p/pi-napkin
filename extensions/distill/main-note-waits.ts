/**
 * The pi CLI's half of the changes that wait for the person's yes, of the notes chats start with: NAPKIN.md and the folders'
 * notes (shared/distill/note-store.ts keeps them, one place for this computer). A distill's child proposes (child-guard.ts); the person answers with /napkin-changes in any chat of that
 * vault; a yes is landed by this process, as a commit of its own, and stays written down until that is done.
 */
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { named } from "../../shared/distill/folder-note-ops.ts";
import {
  type Approved,
  type NoteStore,
  noteStore,
  type Shown,
  shaOf,
} from "../../shared/distill/note-store.ts";
import {
  bothOf,
  hunksOf,
  landOps,
  moved,
  plainEnds,
} from "../../shared/distill/waiting.ts";
import { MAIN_NOTE } from "../steering/note-rules.ts";
import { runGit } from "./distill-workspace.ts";

/** What a distill made out of the note that said `was`. */
export type Change = { readonly was: string; readonly to: string };

const folder = (): string =>
  path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
    "pi-napkin",
  );
const store = (): NoteStore => noteStore({ folder: folder() });
/** One name for a vault, whichever way a chat came to it. */
const placeOf = (vault: string) => ({
  machine: "",
  vault: fs.realpathSync(vault),
});

/** As it is in the file, line ends included. */
function rawNote(vault: string, note: string): string {
  try {
    return fs.readFileSync(path.join(vault, note), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

const readNote = (vault: string, note: string): string =>
  plainEnds(rawNote(vault, note));

/** Asks for a change; the same `run` again asks nothing new. */
export function askFor(
  vault: string,
  run: string,
  note: string,
  { was, to }: Change,
): void {
  const now = readNote(vault, note);
  const wanted = bothOf(plainEnds(was), now, plainEnds(to));
  if (wanted !== now)
    store().propose({ ...placeOf(vault), note, run, now, to: wanted });
}

/** What waits for this vault, without making the store's folder for a person who never had one. */
function held(vault: string): { waits: Shown[]; approved: Approved[] } {
  if (!fs.existsSync(path.join(folder(), "main-note.json")))
    return { waits: [], approved: [] };
  const place = placeOf(vault);
  const { waiting, approved } = store().all();
  return {
    waits: waiting.filter((one) => one.vault === place.vault),
    approved: approved.filter((one) => one.vault === place.vault),
  };
}

const COMMAND = "napkin-changes";
/** The questions this process has told of. */
const told = new Set<string>();
/** "NAPKIN.md, work.md and work/shop.md" */
const listed = (notes: readonly string[]): string =>
  notes.length < 2
    ? notes.join("")
    : `${notes.slice(0, -1).join(", ")} and ${notes.at(-1)}`;

/** Says once that a change waits. It takes the person's screen for nothing: they answer when they like. */
export function tellWaiting(
  ctx: Pick<ExtensionContext, "hasUI" | "ui">,
  vault: string,
): void {
  if (!ctx.hasUI) return;
  const { waits } = held(vault);
  if (waits.every(({ stamp }) => told.has(stamp))) return;
  for (const { stamp } of waits) told.add(stamp);
  const notes = waits.map(({ note = MAIN_NOTE }) => named(note));
  ctx.ui.notify(
    `${notes.length === 1 ? "A change" : "Changes"} of ${listed(notes)}, which new chats start with, ${notes.length === 1 ? "waits" : "wait"} for your yes: /${COMMAND}`,
    "info",
  );
}

type Land = { readonly code: number; readonly out: string };
export type Landing = {
  /** napkin with the vault, and what its land needs. */
  readonly cli: readonly string[];
  readonly env: Readonly<Record<string, string>>;
};

const napkin = (
  { cli, env }: Landing,
  scratch: string,
  args: readonly string[],
): Promise<Land> =>
  new Promise((resolve) => {
    const [program = "napkin", ...first] = cli;
    execFile(
      program,
      [...first, "land", ...args],
      {
        env: { ...process.env, ...env, NAPKIN_DISTILL_SCRATCH: scratch },
        timeout: 5 * 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : Number(error.code) || 1,
          out: `${stdout}\n${stderr}`.trim(),
        }),
    );
  });

/**
 * Lands `ops`; false when they don't fit the note as GitHub has it. Where GitHub has other lines in the same place as this
 * computer, both stay, in every note: nobody is there to choose.
 */
async function land(
  landing: Landing,
  run: string,
  note: string,
  ops: readonly unknown[],
): Promise<boolean> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-yes-"));
  try {
    const file = path.join(scratch, "ops.json");
    const summary = `a change of ${note} its owner approved`;
    fs.writeFileSync(file, JSON.stringify({ version: 1, summary, ops }));
    const args = ["--ops", file, "--run", run, "--label", "napkin-changes"];
    let got = await napkin(landing, scratch, args);
    const conflicts = path.join(scratch, "land", "conflicts");
    if (got.code === 13 && fs.existsSync(conflicts)) {
      for (const name of fs.readdirSync(conflicts, { recursive: true })) {
        const file = path.join(conflicts, String(name));
        if (!file.endsWith(".hunks")) continue;
        const both = bothIn(file.slice(0, -".hunks".length));
        if (both === undefined)
          throw new Error(
            `${String(name).slice(0, -".hunks".length)} changed here and on GitHub, and the two can't be put together by themselves.`,
          );
        fs.writeFileSync(file.replace(/hunks$/, "resolved"), both);
      }
      got = await napkin(landing, scratch, [...args, "--continue"]);
    }
    if (got.code !== 0 && got.code !== 13) throw new Error(got.out.slice(-600));
    return got.code === 0;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A note in conflict with both sides' lines kept, from the sides napkin laid down beside `stem`; one that was deleted on one
 * side comes back as the other has it. Undefined for what is no note, or can't be read as text.
 */
export function bothIn(stem: string): string | undefined {
  if (!stem.endsWith(".md")) return undefined;
  const sides = ["ours", "base", "theirs"].map((side) => `${stem}.${side}`);
  if (!sides.every((side) => fs.existsSync(side))) return undefined;
  const merged = spawnSync("git", ["merge-file", "-p", "--union", ...sides], {
    encoding: "utf-8",
    maxBuffer: 16 * 1024 * 1024,
  });
  // napkin takes such a line of the note's own for a mark git left behind.
  return merged.status === 0
    ? merged.stdout.replace(/^(?=={7}|<{7}|>{7})/gm, " ")
    : undefined;
}

/** Whether an earlier try got this yes into the vault's history, and only its end wasn't written down. */
const landedBefore = (vault: string, id: string): boolean =>
  runGit(vault, [
    "log",
    "-n",
    "1",
    "--format=%H",
    "--fixed-strings",
    `--grep=Distill-Run: yes-${id}-`,
    "HEAD",
    "--remotes=origin",
    "--",
  ]).stdout.trim() !== "";

const MOVED = (note: string): string =>
  `${note} was written by somebody else after your yes, so nothing was written over it.`;
const BEHIND = (vault: string): string =>
  `${vault} has commits that GitHub doesn't have, so what GitHub has can't get in. Run git pull there.`;
/** One landing at a time in this process. */
let landingNow = false;

/**
 * Lands what the person said yes to, also in an earlier session that ended before it was done. It writes exactly that text, on
 * exactly the note it was a change of; when the note was written meanwhile it writes nothing, and what is left is asked again.
 */
export async function landApproved(
  ctx: ExtensionContext,
  vault: string,
  how: () => Landing,
  landed: () => void,
): Promise<void> {
  if (landingNow) return;
  landingNow = true;
  let mine: { id: string; note: string } | undefined;
  try {
    const { approved } = held(vault);
    if (approved.length === 0) return;
    const landing = how();
    for (const { id, note = MAIN_NOTE, now, text } of approved) {
      // Another pi has it.
      if (!store().claim(id)) continue;
      mine = { id, note };
      const at = Date.now().toString(36);
      let is = readNote(vault, note);
      // Saved by an earlier try, or somebody wrote the same.
      let done = is === text || landedBefore(vault, id);
      if (!done && is === now) {
        const ops = landOps(rawNote(vault, note), text, note);
        done = await land(landing, `yes-${id}-${at}`, note, ops);
        // GitHub's note says something else there: that one comes in first.
        if (!done) await land(landing, `before-${id}-${at}`, note, []);
        is = readNote(vault, note);
        if (!done && is === now) throw new Error(BEHIND(vault));
      }
      if (done) {
        store().taken(id);
        landed();
        if (is === now)
          ctx.ui.notify(
            `Your change of ${note} is on GitHub, but not here yet: ${BEHIND(vault)}`,
            "warning",
          );
        continue;
      }
      const left = moved({ now, text }, is);
      if (left !== undefined)
        store().propose({
          ...placeOf(vault),
          note,
          run: `yes-${id}`,
          now: is,
          to: left.text,
        });
      store().taken(id);
      ctx.ui.notify(
        `${MOVED(note)} ${left === undefined ? "Nothing is left of the change." : `What is left of the change is asked again: /${COMMAND}`}`,
        "warning",
      );
    }
  } catch (error) {
    if (mine !== undefined) store().free(mine.id);
    ctx.ui.notify(
      `Your change of ${mine?.note ?? "a note"} isn't saved yet. It is tried again when pi starts, or with /${COMMAND}. ${error instanceof Error ? error.message : String(error)}`,
      "warning",
    );
  } finally {
    landingNow = false;
  }
}

const EDIT = "Edit the text";
const YES = "Approve";
const NO = "Decline";

/** The lines a yes would take out and put in, a sign nobody sees by its name. */
export const changedLines = (now: string, text: string): string[] => {
  const lines = now.split("\n");
  return hunksOf(now, text).flatMap((one) => [
    ...lines.slice(one.from, one.to).map((line) => `- ${named(line)}`),
    ...one.lines.map((line) => `+ ${named(line)}`),
  ]);
};

/** Shows what waits, one note after the other, and does what the person says. Escape leaves the rest waiting. */
async function answer(
  ctx: ExtensionContext,
  vault: string,
  carry: () => Promise<void>,
): Promise<void> {
  if (held(vault).approved.length > 0) await carry();
  for (let asked = 0; ; ) {
    // Against the note as it is now: somebody may have written it since.
    for (const { note = MAIN_NOTE } of held(vault).waits) {
      const now = readNote(vault, note);
      store().propose({ ...placeOf(vault), note, run: "look", now, to: now });
    }
    const [waits, ...more] = held(vault).waits;
    if (waits === undefined) {
      if (asked === 0)
        ctx.ui.notify(
          "No change of a note that chats start with waits.",
          "info",
        );
      return;
    }
    const { id, stamp, note: path = MAIN_NOTE } = waits;
    const note = named(path);
    told.add(stamp);
    const text = waits.draft ?? waits.text;
    const paint = (line: string): string =>
      ctx.mode !== "tui"
        ? line
        : ctx.ui.theme.fg(
            line.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved",
            line,
          );
    const said = await ctx.ui.select(
      [
        `Every new chat${path === MAIN_NOTE ? "" : ` in ${note.replace(/\.md$/, "")}`} follows ${note}. After your yes these lines change:`,
        "",
        ...changedLines(waits.now, text).map(paint),
        ...(more.length === 0
          ? []
          : [
              "",
              more.length === 1
                ? "One more note waits after this one."
                : `${more.length} more notes wait after this one.`,
            ]),
      ].join("\n"),
      // An Enter too many decides nothing.
      [EDIT, YES, NO],
    );
    if (said === undefined) return;
    if (said === EDIT) {
      const typed = await ctx.ui.editor(
        `${note} after your yes`,
        // Signs that would steer the terminal, and that nobody wants in a note.
        // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
        text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""),
      );
      if (typed === undefined) continue;
      const kept = store().keep({ id, stamp, text: typed });
      if (!kept.ok) ctx.ui.notify(kept.text, "warning");
      continue;
    }
    const got =
      said === YES
        ? store().approve({ id, stamp, sha: shaOf(text) })
        : store().decline(id);
    if (!got.ok) {
      ctx.ui.notify(got.text, "warning");
      continue;
    }
    asked++;
    ctx.ui.notify(
      said === YES
        ? `Saving the change of ${note}.`
        : `${note} stays as it is, and it isn't asked again.`,
      "info",
    );
    if (said === YES) await carry();
  }
}

export function registerNapkinChanges(
  pi: ExtensionAPI,
  vaultOf: (cwd: string) => string | undefined,
  carry: (ctx: ExtensionContext, vault: string) => Promise<void>,
): void {
  pi.registerCommand(COMMAND, {
    description:
      "Look at the changes that wait for your yes, of the notes chats start with",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const vault = vaultOf(ctx.cwd);
      if (vault === undefined)
        return ctx.ui.notify("There is no napkin vault here.", "warning");
      await answer(ctx, vault, () => carry(ctx, vault));
    },
  });
}
