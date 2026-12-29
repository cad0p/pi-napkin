import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { landed } from "../../durable/distill";
import { landing } from "./land";
import { answerHere } from "./notes-tool";

let dir: string;
let vault: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", vault, ...args], { encoding: "utf8" }).trim();
const ask = (...argv: string[]) => landed(landing(argv, vault));

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "land-")));
  vault = path.join(dir, "my notes");
  // Neither the vault nor the permissions of whoever runs this.
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(dir, "config"));
  vi.stubEnv("XDG_STATE_HOME", path.join(dir, "state"));
  for (const who of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv("GIT_" + who + "_NAME", "t");
    vi.stubEnv("GIT_" + who + "_EMAIL", "t@example.invalid");
  }
  fs.mkdirSync(path.join(vault, ".napkin"), { recursive: true });
  fs.writeFileSync(
    path.join(vault, ".napkin", "config.json"),
    '{"vault":{"root":".."}}',
  );
  fs.writeFileSync(path.join(vault, "a.md"), "# A\n\n## Log\n\n- one\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const repository = () => {
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "notes");
};
/** Notes as a distill's agent writes them, in a file as durable/distill.ts makes it. */
const notes = (text: string): string => {
  const file = path.join(dir, "ops");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      summary: "a try",
      ops: [{ op: "append", path: "a.md", heading: "Log", text }],
    }),
  );
  return file;
};

it("says in words why there is nothing to save into", () => {
  // A SAVE MAKES NOTHING, so its sentence says what is missing, not that a making was tried: the chat's own
  // answer (with the maker's reason) is vaultHere's.
  const said = landed(landing(["--check"], dir)).say;
  expect(said).toContain("no notes folder");
  expect(said).toContain("vault");
  expect(said).not.toContain("one was not made");
  expect(ask("--check")).toMatchObject({ outcome: "refused" });
  expect(ask("--check").say).toContain("isn't a git repository");
  git("init", "-q", "-b", "main");
  expect(ask("--check").say).toContain("no commit yet");
});

it("stays out of a vault that is a part of a larger repository", () => {
  execFileSync("git", ["-C", dir, "init", "-q"]);
  expect(ask("--check").outcome).toBe("refused");
  expect(ask("--check").say).toContain("a repository of their own");
});

it("stays out of notes whose settings are elsewhere, where napkin would look for others", () => {
  const settings = path.join(dir, "project");
  fs.mkdirSync(path.join(settings, ".napkin"), { recursive: true });
  fs.writeFileSync(
    path.join(settings, ".napkin", "config.json"),
    '{"vault":{"root":"../../plain notes"}}',
  );
  const plain = path.join(dir, "plain notes");
  fs.renameSync(vault, plain);
  fs.rmSync(path.join(plain, ".napkin"), { recursive: true });
  execFileSync("git", ["-C", plain, "init", "-q"]);
  const got = landed(landing(["--allow"], settings));
  expect(got.outcome).toBe("refused");
  expect(got.say).toContain("only where the .napkin folder is inside");
  expect(fs.existsSync(path.join(plain, ".napkin"))).toBe(false);
});

it("names a notes folder that is there and can't be used", () => {
  fs.writeFileSync(path.join(vault, ".napkin", "config.json"), "{}");
  expect(ask("--check").say).toContain(vault + " can't be used");
  expect(ask("--check").say).toContain('"root": ".."');
  // Obsidian's own place for it is one folder deeper.
  fs.mkdirSync(path.join(vault, ".obsidian"));
  fs.renameSync(
    path.join(vault, ".napkin"),
    path.join(vault, ".obsidian", ".napkin"),
  );
  expect(ask("--check").say).toContain('"root": "../.."');
});

it("writes nothing into a folder nobody allowed, whatever the folder says of itself", () => {
  fs.writeFileSync(
    path.join(vault, ".napkin", "config.json"),
    '{"vault":{"root":".."},"distill":{"enabled":true,"allowed":true}}',
  );
  repository();
  const head = git("rev-parse", "HEAD");
  const asked = ask("--check");
  expect(asked).toMatchObject({ outcome: "ask", auto: "yes", told: "no" });
  expect(asked.say).toContain(vault);
  expect(asked.say).toContain("by themselves");
  expect(ask("--told")).toMatchObject({ outcome: "ask", told: "yes" });
  expect(ask("--run", "r-1", "--ops-file", notes("- two")).outcome).toBe(
    "refused",
  );
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(fs.readFileSync(path.join(vault, "a.md"), "utf8")).not.toContain(
    "two",
  );
});

it("saves into a folder that was allowed, once per run, and pushes nowhere", () => {
  repository();
  const far = path.join(dir, "far.git");
  execFileSync("git", ["init", "-q", "--bare", far]);
  git("remote", "add", "origin", far);
  expect(ask("--allow")).toMatchObject({ outcome: "on", auto: "no" });
  const argv = ["--run", "r-1", "--ops-file", notes("- two")];
  // Written a moment ago, but committed: nobody is in it.
  const got = ask(...argv, "--label", "a chat", "--through", "1-2");
  expect(got).toMatchObject({ outcome: "landed", where: "machine" });
  expect(git("rev-parse", "HEAD")).toBe(got.sha);
  expect(git("log", "-1", "--format=%B")).toContain("Distill-Run: r-1");
  expect(fs.readFileSync(path.join(vault, "a.md"), "utf8")).toContain("- two");
  expect(git("status", "--porcelain")).toBe("");
  expect(
    execFileSync("git", ["-C", far, "for-each-ref"], { encoding: "utf8" }),
  ).toBe("");
  expect(ask(...argv).sha).toBe(got.sha);
}, 30_000);

it("says in the commit which chat the notes came from", () => {
  repository();
  ask("--allow");
  const id = "01a2bfe5-c376-73a3-b103-2e94520e077f";
  const save = (n: number, label: string) => {
    ask(
      ...["--run", "chat-" + id + "-" + n, "--label", label],
      ...["--ops-file", notes("- " + n)],
    );
    return git("log", "-1", "--format=%B");
  };
  expect(save(1, "Boat repairs")).toContain("Distill-Chat: Boat repairs\n");
  const nameless = save(2, "chat 7");
  expect(nameless).toContain("Distill-Run: chat-" + id + "-2");
  expect(nameless).toContain("Distill-Chat-Id: " + id);
  expect(nameless).not.toContain("Distill-Chat: ");
}, 30_000);

it("never follows a link in the vault out of it: what is there stays", () => {
  const far = path.join(dir, "Documents");
  const old = path.join(far, "letters");
  fs.mkdirSync(old, { recursive: true });
  fs.utimesSync(old, new Date(0), new Date(0));
  const land = path.join(vault, ".napkin", "distill", "land");
  fs.mkdirSync(land, { recursive: true });
  fs.symlinkSync(far, path.join(land, "runs"));
  repository();
  ask("--allow");
  expect(ask("--run", "r-1", "--ops-file", notes("- two")).outcome).toBe(
    "landed",
  );
  expect(fs.readdirSync(far)).toEqual(["letters"]);
}, 30_000);

it("waits for a note somebody is writing in", () => {
  repository();
  ask("--allow");
  fs.appendFileSync(path.join(vault, "a.md"), "- mine\n");
  expect(ask("--run", "r-1", "--ops-file", notes("- two")).outcome).toBe(
    "busy",
  );
});

it("lets only so many runs go at once, and takes no path for a name", () => {
  repository();
  for (const one of ["a", "b", "c", "d"])
    expect(ask("--claim", one).outcome).toBe("on");
  expect(ask("--claim", "a").outcome).toBe("on");
  expect(ask("--claim", "e").outcome).toBe("busy");
  ask("--release", "a");
  expect(ask("--claim", "e").outcome).toBe("on");
  expect(ask("--release", "../../config").outcome).toBe("refused");
  expect(fs.existsSync(path.join(vault, ".git", "config"))).toBe(true);
});

it("a chat makes its vault where pi's own setting says, and a save never makes one", async () => {
  // pi's setting is the pi CLI's, and it is the SAME file: a piercloud's terminal pi and this chat must not make
  // two vaults in two places.
  const place = path.join(dir, "personal", "github");
  fs.mkdirSync(path.join(place, "Garden", ".napkin"), { recursive: true });
  fs.writeFileSync(
    path.join(place, "Garden", ".napkin", "config.json"),
    '{"vault":{"root":".."}}',
  );
  fs.writeFileSync(
    path.join(place, "Garden", "a.md"),
    "# A\n\nthe garden one\n",
  );
  const settings = path.join(dir, ".pi", "agent");
  fs.mkdirSync(settings, { recursive: true });
  // The app finds pi's settings folder the way pi itself does.
  vi.stubEnv("PI_CODING_AGENT_DIR", settings);
  fs.writeFileSync(
    path.join(settings, "settings.json"),
    JSON.stringify({ napkin: { autoVault: { place: "~/personal/github" } } }),
  );
  await answerHere({ op: "call", tool: "kb_read", params: {} }, dir);
  // NOTHING WAS MADE BESIDE IT (the vault in pi's place is the machine's), and the machine now points there:
  // that is where every later call — the CLI's too — reads its notes.
  expect(fs.existsSync(path.join(dir, "kb"))).toBe(false);
  const config = path.join(dir, "config", "napkin", "config.json");
  expect(fs.existsSync(config)).toBe(true);
  expect(fs.readFileSync(config, "utf-8")).toContain(
    path.join(place, "Garden"),
  );
  const read = await answerHere(
    { op: "call", tool: "kb_read", params: { file: "a" } },
    path.join(place, "Garden"),
  );
  expect(JSON.stringify(read)).toContain("the garden one");
});

it("a save on a machine with no notes at all writes nothing, and a chat there makes one", async () => {
  // THE SAVE FIRST, on the empty home of beforeEach (the only vault is the one beforeEach itself made, two
  // folders down where nothing looks): no config, no ~/kb, and a sentence that says what is missing.
  const said = landed(landing(["--check"], dir)).say;
  expect(said).toContain("no notes folder");
  expect(said).not.toContain("one was not made");
  expect(fs.existsSync(path.join(dir, "config", "napkin", "config.json"))).toBe(
    false,
  );
  expect(fs.existsSync(path.join(dir, "kb"))).toBe(false);
  // THEN A CHAT, on a machine that truly has none: it makes ~/kb — the same maker, the same default, the same
  // name — and reads from it.
  const empty = path.join(dir, "empty");
  fs.mkdirSync(empty);
  // An absolute place, because os.homedir() is the machine's real home even here: the setting is what says where.
  const settings = path.join(dir, ".pi", "agent");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(
    path.join(settings, "settings.json"),
    JSON.stringify({ napkin: { autoVault: { place: empty, name: "kb" } } }),
  );
  vi.stubEnv("PI_CODING_AGENT_DIR", settings);
  const read = await answerHere(
    { op: "call", tool: "kb_read", params: {} },
    empty,
  );
  expect(fs.existsSync(path.join(empty, "kb", ".napkin", "config.json"))).toBe(
    true,
  );
  expect(JSON.stringify(read)).not.toContain("no notes folder");
}, 30_000);

it("answers a chat without notes in one sentence, and a chat with them as the CLI does", async () => {
  // A MACHINE THAT CANNOT MAKE ONE: ~/kb is a folder that is not a vault, and the home's only vault sits two
  // levels down, where this listing (the home's top level, as the CLI's is) does not look.
  fs.mkdirSync(path.join(dir, "kb"));
  fs.writeFileSync(path.join(dir, "kb", "mine.md"), "# mine\n");
  const deeper = path.join(dir, "personal", "github");
  fs.mkdirSync(deeper, { recursive: true });
  const moved = path.join(deeper, "my notes");
  fs.renameSync(vault, moved);
  const said = await answerHere(
    { op: "call", tool: "kb_read", params: {} },
    dir,
  );
  expect(said).toEqual({
    content: [
      { type: "text", text: expect.stringContaining("no notes folder") },
    ],
  });
  // The maker's own reason is in it, so nobody is sent to run `napkin init` (that init writes the machine's
  // default when it makes a vault, which is the line a refusal may just have kept).
  expect(JSON.stringify(said)).toContain("is not a vault");
  expect(await answerHere({ op: "prompt" }, dir)).toEqual({});
  expect(await answerHere({ op: "message" }, dir)).toEqual({ messages: [] });
  const read = await answerHere(
    { op: "call", tool: "kb_read", params: { file: "a" } },
    moved,
  );
  expect(JSON.stringify(read)).toContain("one");
}, 30_000);
