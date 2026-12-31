/**
 * The pi CLI's half of a change of NAPKIN.md that waits for the person's yes (shared/distill/note-store.ts keeps it, one place
 * for this computer). A distill's child proposes (child-guard.ts); the person answers with /napkin-changes in any chat of that
 * vault; a yes is landed by this process, as a commit of its own, and stays written down until that is done.
 */
import { execFile } from "node:child_process";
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
  bothSides,
  hunksOf,
  landOps,
  moved,
} from "../../shared/distill/waiting.ts";
import { MAIN_NOTE } from "../steering/note-rules.ts";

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

function readNote(vault: string): string {
  try {
    return fs.readFileSync(path.join(vault, MAIN_NOTE), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Asks for a change; the same `run` again asks nothing new. */
export function askFor(vault: string, run: string, { was, to }: Change): void {
  const now = readNote(vault);
  const wanted = bothOf(was, now, to);
  if (wanted !== now)
    store().propose({ ...placeOf(vault), run, now, to: wanted });
}

/** What waits for this vault, without making the store's folder for a person who never had one. */
function held(vault: string): { waits?: Shown; approved: Approved[] } {
  if (!fs.existsSync(path.join(folder(), "main-note.json")))
    return { approved: [] };
  const place = placeOf(vault);
  const { waiting, approved } = store().all();
  return {
    waits: waiting.find((one) => one.vault === place.vault),
    approved: approved.filter((one) => one.vault === place.vault),
  };
}

const COMMAND = "napkin-changes";
/** The question this process has told of last. */
let told = "";

/** Says once that a change waits. It takes the person's screen for nothing: they answer when they like. */
export function tellWaiting(
  ctx: Pick<ExtensionContext, "hasUI" | "ui">,
  vault: string,
): void {
  if (!ctx.hasUI) return;
  const { waits } = held(vault);
  if (waits === undefined || waits.stamp === told) return;
  told = waits.stamp;
  ctx.ui.notify(
    `A change of ${MAIN_NOTE}, which every new chat follows, waits for your yes: /${COMMAND}`,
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
  ops: readonly unknown[],
): Promise<boolean> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-yes-"));
  try {
    const file = path.join(scratch, "ops.json");
    const summary = `a change of ${MAIN_NOTE} its owner approved`;
    fs.writeFileSync(file, JSON.stringify({ version: 1, summary, ops }));
    const args = ["--ops", file, "--run", run, "--label", "napkin-changes"];
    let got = await napkin(landing, scratch, args);
    const conflicts = path.join(scratch, "land", "conflicts");
    if (got.code === 13 && fs.existsSync(conflicts)) {
      for (const name of fs.readdirSync(conflicts, { recursive: true })) {
        const note = path.join(conflicts, String(name));
        if (note.endsWith(".md.hunks"))
          fs.writeFileSync(
            note.replace(/hunks$/, "resolved"),
            bothIn(fs.readFileSync(note, "utf-8")),
          );
      }
      got = await napkin(landing, scratch, [...args, "--continue"]);
    }
    if (got.code !== 0 && got.code !== 13) throw new Error(got.out.slice(-600));
    return got.code === 0;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A conflict's text with both sides' lines kept. */
export const bothIn = (hunks: string): string =>
  bothSides(`=== ${MAIN_NOTE}\n${hunks}`)[0]?.text ?? "";

const MOVED = `${MAIN_NOTE} was written by somebody else after your yes, so nothing was written over it.`;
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
  try {
    const { approved } = held(vault);
    if (approved.length === 0) return;
    const landing = how();
    for (const { id, now, text } of approved) {
      const run = `yes-${id}-${Date.now().toString(36)}`;
      let is = readNote(vault);
      // Saved by an earlier try, or somebody wrote the same.
      let done = is === text;
      if (is === now) {
        done = await land(landing, run, landOps(now, text));
        // GitHub's note says something else there: that one comes in first.
        if (!done) await land(landing, `${run}-0`, []);
        is = readNote(vault);
        if (!done && is === now) throw new Error(BEHIND(vault));
      }
      if (done) {
        store().taken(id);
        landed();
        if (is === now)
          ctx.ui.notify(
            `Your change of ${MAIN_NOTE} is on GitHub, but not here yet: ${BEHIND(vault)}`,
            "warning",
          );
        continue;
      }
      const left = moved({ now, text }, is);
      if (left !== undefined)
        store().propose({
          ...placeOf(vault),
          run: `yes-${id}`,
          now: is,
          to: left.text,
        });
      store().taken(id);
      ctx.ui.notify(
        `${MOVED} ${left === undefined ? "Nothing is left of the change." : `What is left of the change is asked again: /${COMMAND}`}`,
        "warning",
      );
    }
  } catch (error) {
    ctx.ui.notify(
      `Your change of ${MAIN_NOTE} isn't saved yet. It is tried again when pi starts, or with /${COMMAND}. ${error instanceof Error ? error.message : String(error)}`,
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

/** Shows what waits, and does what the person says. Escape leaves it waiting. */
async function answer(
  ctx: ExtensionContext,
  vault: string,
  carry: () => Promise<void>,
): Promise<void> {
  if (held(vault).approved.length > 0) await carry();
  for (;;) {
    // Against the note as it is now: somebody may have written it since.
    if (held(vault).waits !== undefined) {
      const now = readNote(vault);
      store().propose({ ...placeOf(vault), run: "look", now, to: now });
    }
    const { waits } = held(vault);
    if (waits === undefined)
      return ctx.ui.notify(`No change of ${MAIN_NOTE} waits.`, "info");
    const { id, stamp } = waits;
    told = stamp;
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
        `Every new chat follows ${MAIN_NOTE}. After your yes these lines change:`,
        "",
        ...changedLines(waits.now, text).map(paint),
      ].join("\n"),
      // An Enter too many decides nothing.
      [EDIT, YES, NO],
    );
    if (said === undefined) return;
    if (said === EDIT) {
      const typed = await ctx.ui.editor(`${MAIN_NOTE} after your yes`, text);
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
    if (said === YES) {
      ctx.ui.notify(`Saving the change of ${MAIN_NOTE}.`, "info");
      return carry();
    }
    return ctx.ui.notify("Nothing changed, and it isn't asked again.", "info");
  }
}

export function registerNapkinChanges(
  pi: ExtensionAPI,
  vaultOf: (cwd: string) => string | undefined,
  carry: (ctx: ExtensionContext, vault: string) => Promise<void>,
): void {
  pi.registerCommand(COMMAND, {
    description: `Look at the change of ${MAIN_NOTE} that waits for your yes`,
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const vault = vaultOf(ctx.cwd);
      if (vault === undefined)
        return ctx.ui.notify("There is no napkin vault here.", "warning");
      await answer(ctx, vault, () => carry(ctx, vault));
    },
  });
}
