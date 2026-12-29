// Where a distill's notes are saved in a plain Pi Roam: one call per process, run in the chat's folder, one line out.
// durable/distill.ts asks it (App.land) and reads the line (landed). The saving itself is napkin's own command.
//
//   --check            whether notes can be saved here, whether the person allowed it, and the vault's distill settings
//   --allow, --told    keeps that the person allowed this folder, or was told about it; answers like --check
//   --claim <id>, --release <id>   a place among the runs that may go at once (distill.maxParallel)
//   --run <id> --ops-file <file> [--label <name>] [--through <entry>]   saves
//
// NOTHING IS WRITTEN IN A FOLDER NOBODY ALLOWED. Which folder it is follows the pi CLI: the vault the chat's folder is
// in, else the one named in ~/.config/napkin/config.json. It never pushes, never makes a repository, and stays out of a
// vault that is only a part of a repository, since a save commits everything that changed there.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { vaultOf } from "./vault.ts";

/** A note somebody saved so recently is being written: no save touches it. */
const FRESH_S = 60;
/** A run's folder stays so long after its save, for whoever wants to know what it was given. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** A remote name no repository has: napkin then saves on the local branch and pushes nowhere. */
const NO_REMOTE = "pi-napkin-local";

type Fields = Readonly<Record<string, string | number>>;
const answer = (outcome: string, fields: Fields = {}, say = ""): string =>
  [
    "pc-distill-land outcome=" + outcome,
    ...Object.entries(fields).map(([key, value]) => key + "=" + value),
    // The words are last: they may hold spaces and signs.
    ...(say === ""
      ? []
      : ["say=" + say.replace(/\s+/g, " ").trim().slice(0, 900)]),
  ].join(" ");
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** Words for the person, as the end of "Distill can't run here: ...". */
class Refused extends Error {}

function git(root: string, ...args: string[]): string | undefined {
  const done = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if ((done.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    throw new Refused("git isn't installed on this machine");
  return done.status === 0 ? done.stdout.trim() : undefined;
}

type Place = {
  readonly root: string;
  /** The vault's .napkin folder, inside root. */
  readonly config: string;
  readonly settings: Record<string, unknown>;
  readonly gitDir: string;
  readonly branch: string;
};

/** The vault a save goes into, or in words why there can be none. */
function placeOf(cwd: string): Place {
  const vault = vaultOf(cwd);
  if ("why" in vault) throw new Refused(vault.why);
  const root = fs.realpathSync(vault.contentPath);
  // napkin's own save looks for the vault again, from there: it must come to the same notes and the same settings.
  const again = vaultOf(root);
  const config = fs.realpathSync(vault.configPath);
  if (
    "why" in again ||
    fs.realpathSync(again.contentPath) !== root ||
    fs.realpathSync(again.configPath) !== config ||
    !config.startsWith(root + path.sep)
  )
    throw new Refused(
      config === root
        ? "Distill doesn't save notes that are kept inside the .napkin folder, as in " +
            root
        : "Distill saves only where the .napkin folder is inside the notes folder, and the notes in " +
            root +
            " have theirs in " +
            config,
    );
  const top = git(root, "rev-parse", "--show-toplevel");
  if (top === undefined)
    throw new Refused(
      "Distill saves with git, and " +
        root +
        ' isn\'t a git repository. Run "git init", "git add -A" and "git commit -m notes" there once',
    );
  if (fs.realpathSync(top) !== root)
    throw new Refused(
      "the notes in " +
        root +
        " are a part of the repository " +
        top +
        ", and a save would commit the rest of it too. Give your notes a repository of their own",
    );
  const branch = git(root, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (branch === undefined)
    throw new Refused("the repository in " + root + " is on no branch");
  if (git(root, "rev-parse", "--verify", "--quiet", "HEAD") === undefined)
    throw new Refused(
      "the repository in " +
        root +
        ' has no commit yet. Run "git add -A" and "git commit -m notes" there once',
    );
  if (git(root, "var", "GIT_COMMITTER_IDENT") === undefined)
    throw new Refused(
      'git doesn\'t know your name yet. Run "git config --global user.name" and "git config --global user.email" with yours once',
    );
  const gitDir = path.resolve(
    root,
    git(root, "rev-parse", "--git-common-dir") ?? ".git",
  );
  if (fs.existsSync(path.join(gitDir, "MERGE_HEAD")))
    throw new Refused("a merge isn't finished in " + root);
  let settings: Record<string, unknown> = {};
  try {
    const all = JSON.parse(
      fs.readFileSync(path.join(config, "config.json"), "utf8"),
    );
    if (all?.distill !== null && typeof all?.distill === "object")
      settings = all.distill;
  } catch {
    // vaultOf read it a moment ago; without it the defaults count, and automatic is off.
  }
  return { root, config, settings, gitDir, branch };
}

function whole(settings: Place["settings"], key: string, none: number): number {
  const value = Math.round(Number(settings[key]));
  return typeof settings[key] === "number" && value > 0 ? value : none;
}

type Known = Record<string, { allowed?: boolean; told?: boolean }>;
/** Outside the vault: a repository somebody else made can't bring its own permission along. */
const knownFile = () =>
  path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
    "pi-napkin",
    "distill.json",
  );
function known(): Known {
  try {
    const all = JSON.parse(fs.readFileSync(knownFile(), "utf8"));
    return all !== null && typeof all === "object" ? all : {};
  } catch {
    return {};
  }
}
function keep(root: string, what: Known[string]): void {
  const file = knownFile();
  const all = known();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = file + "." + process.pid;
  fs.writeFileSync(
    next,
    JSON.stringify({ ...all, [root]: { ...all[root], ...what } }, null, 2) +
      "\n",
    { mode: 0o600 },
  );
  fs.renameSync(next, file);
}

function check({ root, settings }: Place): string {
  const mine = known()[root] ?? {};
  const about = {
    auto: settings.enabled === true ? "yes" : "no",
    every: whole(settings, "intervalMinutes", 60),
    max: whole(settings, "maxDurationMinutes", 10),
    // The vault names a model as the pi CLI does, and Pi Roam names its accounts otherwise: the chat's own model it is.
    model: "-",
    root: base64(root),
    told: mine.told === true ? "yes" : "no",
  };
  return mine.allowed === true
    ? answer("on", about)
    : answer(
        "ask",
        about,
        "Distill has not written into " +
          root +
          " yet, and nothing was written now. It adds to the notes there, changes them, and commits the folder with git, your own uncommitted changes included. It never pushes. " +
          (settings.enabled === true
            ? "This folder's settings also have your chats saved by themselves when they go quiet, so allowing it allows that too. "
            : "") +
          'To allow it, run "Distill: save to your notes now" (Cmd+K or Ctrl+K) in this chat after reading this.',
      );
}

function claim({ gitDir, settings }: Place, id: string): string {
  const runs = path.join(gitDir, "pi-napkin", "runs");
  fs.mkdirSync(runs, { recursive: true });
  const oldest =
    Date.now() - (whole(settings, "maxDurationMinutes", 10) + 15) * 60_000;
  let others = 0;
  for (const name of fs.readdirSync(runs)) {
    const file = path.join(runs, name);
    const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    // A run that never gave its place back.
    if (at < oldest) fs.rmSync(file, { force: true });
    else if (name !== id) others++;
  }
  if (others >= whole(settings, "maxParallel", 4))
    return answer("busy", {}, "as many runs as may go at once are under way");
  fs.writeFileSync(path.join(runs, id), "");
  return answer("on");
}

/** napkin keeps its search files in the vault: they are this machine's and no notes. */
function leaveOut({ root, config, gitDir }: Place): void {
  const file = path.join(gitDir, "info", "exclude");
  const has = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const folder = path.relative(root, config).split(path.sep).join("/");
  const caches = folder + "/*cache*";
  if (has.split("\n").includes(caches)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    (has === "" || has.endsWith("\n") ? "" : "\n") + caches + "\n",
  );
}

/** napkin's command, from this package's own dependency: one the person installed may be older. */
function napkinCommand(): string {
  const main = createRequire(import.meta.url).resolve("@cad0p/napkin");
  return path.join(path.dirname(main), "..", "bin", "napkin.js");
}

function save(place: Place, flags: ReadonlyMap<string, string>): string {
  const { root, gitDir, branch } = place;
  const given = flags.get("--ops-file");
  // Without notes of its own a run saves nothing: the person's other changes wait for one that has some.
  if (given === undefined) return answer("nothing");
  const run = flags.get("--run");
  if (run === undefined) return answer("refused", {}, "the run has no name");
  if (known()[root]?.allowed !== true)
    return answer(
      "refused",
      {},
      "nobody allowed Distill to write into " + root,
    );
  const text = fs.readFileSync(given, "utf8");
  const { ops } = JSON.parse(text) as { ops: { path?: unknown }[] };
  for (const op of ops) {
    if (typeof op?.path !== "string") continue;
    const at = fs.statSync(path.join(root, op.path), {
      throwIfNoEntry: false,
    })?.mtimeMs;
    if (
      at !== undefined &&
      Date.now() - at < FRESH_S * 1000 &&
      git(root, "status", "--porcelain", "--", op.path) !== ""
    )
      return answer("busy", {}, "somebody is writing in " + op.path);
  }
  const landedAs = (sha: string, files: string) =>
    answer("landed", {
      sha,
      files,
      where: "machine",
      root: base64(root),
    });
  // Asked again after its answer was lost: the commit that names this run is the answer.
  const before = git(
    root,
    "log",
    "-n",
    "1",
    "--since=3 days ago",
    "--format=%H",
    "--fixed-strings",
    "--grep=Distill-Run: " + run,
    "HEAD",
    "--",
  );
  if (before) return landedAs(before, "0");
  leaveOut(place);
  // Beside git's own files, never in the vault: a folder there can be a link somebody committed, to any place at all.
  const runs = path.join(gitDir, "pi-napkin", "saves");
  fs.mkdirSync(runs, { recursive: true });
  for (const name of fs.readdirSync(runs)) {
    const old = path.join(runs, name);
    if (Date.now() - fs.lstatSync(old).mtimeMs > KEEP_MS)
      fs.rmSync(old, { recursive: true, force: true });
  }
  const scratch = path.join(runs, run);
  // What an earlier try of the same run left would count as this one's.
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { mode: 0o700 });
  const file = path.join(scratch, "ops.json");
  fs.writeFileSync(file, text);
  const through = flags.get("--through");
  const label = flags.get("--label") ?? "chat";
  // Which chat the notes came from, for the commit; a chat without a name has its number there, which says nothing.
  const chat = /^chat-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-/.exec(
    run,
  )?.[1];
  const done = spawnSync(
    process.execPath,
    [
      napkinCommand(),
      "land",
      ...["--ops", file],
      ...["--run", run],
      ...["--label", label],
      ...["--scratch", scratch],
      ...["--default-branch", branch],
      ...["--origin", NO_REMOTE],
      ...(through === undefined ? [] : ["--through", through]),
      ...["--skip-recent-seconds", String(FRESH_S)],
    ],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 150_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        // A Pi Roam started from inside a distill has that one's pins.
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.startsWith("NAPKIN_DISTILL_"),
          ),
        ),
        ...(chat === undefined ? {} : { NAPKIN_DISTILL_CHAT_ID: chat }),
        ...(chat === undefined || /^chat( \S+)?$/.test(label)
          ? {}
          : { NAPKIN_DISTILL_CHAT: label }),
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  const said = done.stdout + "\n" + done.stderr;
  if (done.status === 0) {
    const sha = /^landed (\S+)/m.exec(said)?.[1];
    if (sha === undefined) return answer("nothing");
    return landedAs(
      git(root, "rev-parse", "--verify", "--quiet", sha + "^{commit}") ?? sha,
      /carried: (\d+)/.exec(said)?.[1] ?? "0",
    );
  }
  const after = (from: RegExp, lines: number): string | undefined => {
    const all = said.split("\n");
    const at = all.findIndex((one) => from.test(one));
    return at < 0
      ? undefined
      : all
          .slice(at, at + lines)
          .filter((one) => !one.includes("napkin land"))
          .join(" ");
  };
  const unfit = after(/^ops: /, 4) ?? after(/the ops file is invalid/, 7);
  if (unfit !== undefined) return answer("ops", {}, unfit);
  if (
    /^merge: |cannot fast-forward|cannot lock ref|index\.lock|locked by another process/m.test(
      said,
    )
  )
    return answer("busy", {}, "somebody is writing in these notes");
  const first = said.split("\n").find((one) => /[A-Za-z0-9]/.test(one));
  return answer(
    "failed",
    {},
    (first ?? "napkin gave no reason")
      .replace(/^[^A-Za-z0-9]+|[.\s]+$/g, "")
      .slice(0, 300),
  );
}

/** One call: the line for its caller. */
export function landing(argv: readonly string[], cwd: string): string {
  const flags = new Map<string, string>();
  for (let at = 0; at < argv.length; at++) {
    const flag = argv[at] as string;
    if (["--check", "--allow", "--told"].includes(flag)) flags.set(flag, "");
    else flags.set(flag, argv[++at] ?? "");
  }
  try {
    for (const flag of ["--run", "--claim", "--release"])
      if (!/^[A-Za-z0-9-]*$/.test(flags.get(flag) ?? ""))
        throw new Refused("a run's name is letters, digits and dashes");
    const place = placeOf(cwd);
    if (flags.has("--allow")) keep(place.root, { allowed: true, told: true });
    else if (flags.has("--told")) keep(place.root, { told: true });
    if (flags.has("--allow") || flags.has("--told") || flags.has("--check"))
      return check(place);
    const claimed = flags.get("--claim");
    if (claimed) return claim(place, claimed);
    const released = flags.get("--release");
    if (released) {
      fs.rmSync(path.join(place.gitDir, "pi-napkin", "runs", released), {
        force: true,
      });
      return answer("on");
    }
    return save(place, flags);
  } catch (error) {
    return error instanceof Refused
      ? answer("refused", {}, error.message)
      : answer(
          "failed",
          {},
          String(error instanceof Error ? error.message : error).slice(0, 300),
        );
  }
}
