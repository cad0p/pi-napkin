/**
 * The pi CLI's half of a change of NAPKIN.md that waits for the person's yes (shared/distill/note-store.ts keeps it, one place
 * for this computer). A distill's child proposes (child-guard.ts); the person answers with /napkin-changes in any chat of that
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
function rawNote(vault: string): string {
  try {
    return fs.readFileSync(path.join(vault, MAIN_NOTE), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

const readNote = (vault: string): string => plainEnds(rawNote(vault));

/** Asks for a change; the same `run` again asks nothing new. */
export function askFor(vault: string, run: string, { was, to }: Change): void {
  const now = readNote(vault);
  const wanted = bothOf(plainEnds(was), now, plainEnds(to));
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

async function napkin(
  { cli, env }: Landing,
  scratch: string,
  args: readonly string[],
  id: string,
): Promise<Land> {
  const got = await new Promise<Land>((resolve) => {
    const [program = "napkin", ...first] = cli;
    const { pid } = execFile(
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
    // It goes on pushing when this pi is killed.
    if (pid !== undefined) store().pass(id, pid);
  });
  store().pass(id, process.pid);
  return got;
}

/**
 * Lands `ops`; false when they don't fit the note as GitHub has it. Where GitHub has other lines in the same place as this
 * computer, both stay, in every note: nobody is there to choose.
 */
async function land(
  landing: Landing,
  id: string,
  run: string,
  ops: readonly unknown[],
): Promise<boolean> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-yes-"));
  try {
    const file = path.join(scratch, "ops.json");
    const summary = `a change of ${MAIN_NOTE} its owner approved`;
    fs.writeFileSync(file, JSON.stringify({ version: 1, summary, ops }));
    const args = ["--ops", file, "--run", run, "--label", "napkin-changes"];
    let got = await napkin(landing, scratch, args, id);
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
      got = await napkin(landing, scratch, [...args, "--continue"], id);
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

/** GitHub's branch as it is now, not as it was fetched last; nothing to do in a vault without a remote. */
async function askOrigin(vault: string, landing: Landing): Promise<void> {
  if (runGit(vault, ["remote", "get-url", "origin"]).status !== 0) return;
  const branch = landing.env.NAPKIN_DISTILL_DEFAULT_BRANCH ?? "main";
  const said = await new Promise<string | undefined>((resolve) =>
    execFile(
      "git",
      [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ],
      {
        cwd: vault,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: 60_000,
      },
      (error, _stdout, stderr) =>
        resolve(error === null ? undefined : stderr.trim() || error.message),
    ),
  );
  if (said !== undefined)
    throw new Error(`GitHub could not be asked just now: ${said.slice(-300)}`);
}

/**
 * Whether an earlier try got this yes into the vault's history, and only its end wasn't written down. A push can arrive
 * without its answer, so call askOrigin() first.
 */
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
  let mine: string | undefined;
  try {
    const { approved } = held(vault);
    if (approved.length === 0) return;
    const landing = how();
    for (const { id, now, text } of approved) {
      if (!store().claim(id)) {
        if (held(vault).approved.some((one) => one.id === id))
          ctx.ui.notify(
            `Another pi is saving your change of ${MAIN_NOTE}.`,
            "info",
          );
        continue;
      }
      mine = id;
      const at = Date.now().toString(36);
      let is = readNote(vault);
      // Saved by an earlier try, or somebody wrote the same.
      let done = is === text;
      if (!done) {
        await askOrigin(vault, landing);
        // Somebody may have written in it meanwhile. From here to napkin's own look nothing waits.
        is = readNote(vault);
        done = is === text || landedBefore(vault, id);
      }
      if (!done && is === now) {
        const ops = landOps(rawNote(vault), text);
        done = await land(landing, id, `yes-${id}-${at}`, ops);
        // GitHub's note says something else there: that one comes in first.
        if (!done) await land(landing, id, `before-${id}-${at}`, []);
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
    if (mine !== undefined) store().free(mine);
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
      const typed = await ctx.ui.editor(
        `${MAIN_NOTE} after your yes`,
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
