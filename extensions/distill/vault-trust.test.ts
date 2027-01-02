import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  cleanupDistillWorktrees,
  makeFakeUI,
  makeMockExtensionAPI,
  makeUICtx,
  withNapkinOnPath,
} from "./_test-helpers";
import { resolveCacheRoot } from "./distill-workspace";
import distillExtension from "./index";
import {
  TRUST_NO,
  TRUST_YES,
  untrustedStatus,
  vaultTrust,
} from "./vault-trust";

/** A cloned repository that brings its own vault along, with auto-distill on (issue #292). */
describe("a vault that came with the folder", () => {
  let top: string;
  let clone: string;
  let napkinOnPath: { restore: () => void };
  const saved = { ...process.env };

  const git = (dir: string, ...args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" }).stdout.trim();
  const vaultAt = (dir: string, config: object) => {
    fs.mkdirSync(path.join(dir, ".napkin"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".napkin", "config.json"),
      JSON.stringify(config),
    );
  };
  const info = (dir: string, contentPath = dir) => ({
    configPath: path.join(dir, ".napkin"),
    contentPath,
  });
  const trustFile = () => path.join(top, "agent", "trust.json");
  const trusted = () =>
    fs.existsSync(trustFile())
      ? JSON.parse(fs.readFileSync(trustFile(), "utf-8"))
      : {};
  const requests = () => {
    const root = resolveCacheRoot(clone);
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root)
      .filter((name) => name.endsWith(".request.json"))
      .map((name) => fs.readFileSync(path.join(root, name), "utf-8"));
  };

  beforeEach(() => {
    top = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "vault-trust-")),
    );
    clone = path.join(top, "clone");
    process.env.PI_CODING_AGENT_DIR = path.join(top, "agent");
    process.env.XDG_CONFIG_HOME = path.join(top, "config");
    process.env.XDG_CACHE_HOME = path.join(top, "cache");
    delete process.env.NAPKIN_DISTILL_NO_RECURSE;
    delete process.env.NAPKIN_DISTILL_AUTO;
    process.env.NAPKIN_DISTILL_PI_BIN = "true";
    // Every git call here (the seed commit below, and the ones the extension
    // makes on this clone) must not try to sign: a box whose ~/.gitconfig sets
    // commit.gpgsign=true keeps the key settings that make it work in
    // ~/.config/git/config, and the XDG_CONFIG_HOME above hides that file, so
    // signing fails and the commit never lands. auto-setup.test.ts turns it off
    // for the same reason.
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign";
    process.env.GIT_CONFIG_VALUE_0 = "false";
    napkinOnPath = withNapkinOnPath();
    vaultAt(clone, {
      vault: { root: ".." },
      distill: { enabled: true, model: { provider: "far", id: "dear" } },
    });
    git(clone, "init", "-q", "-b", "main");
    git(clone, "config", "user.name", "t");
    git(clone, "config", "user.email", "t@example.invalid");
    git(clone, "add", "-A");
    git(clone, "commit", "-qm", "theirs");
    // Everything below stands on this one commit. A seed that silently failed
    // used to surface far away, as `git log` giving "" in the last line of a
    // test that is about trust.
    const seed = git(clone, "log", "--format=%s");
    if (seed !== "theirs")
      throw new Error(
        `fixture: the seed commit did not land (git log gave ${JSON.stringify(seed)})`,
      );
  });

  afterEach(() => {
    napkinOnPath.restore();
    cleanupDistillWorktrees(clone);
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 });
  });

  async function session(
    answer: string | undefined,
    hasUI = true,
    again = answer,
  ) {
    const sm = SessionManager.create(clone, path.join(top, "sessions"));
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: Date.now(),
    });
    // The session file is written with the first answer.
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      timestamp: Date.now(),
      // biome-ignore lint/suspicious/noExplicitAny: a shape pi doesn't check here
    } as any);
    const { ui, setStatusCalls, notifyCalls } = makeFakeUI();
    ui.select = vi.fn(async () => again).mockResolvedValueOnce(answer);
    const { api, captured } = makeMockExtensionAPI();
    distillExtension(api as never);
    const ctx = { ...makeUICtx(sm, clone, ui), hasUI };
    await captured.handlers.session_start({ reason: "startup" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      select: ui.select,
      status: () => setStatusCalls.at(-1)?.content,
      notified: () => notifyCalls.at(-1)?.msg,
      type: (name: string, args = "") =>
        captured.commands[name].handler(args, ctx),
      end: () => captured.handlers.session_shutdown({ reason: "quit" }, ctx),
    };
  }

  test("a no is kept, asked once, and nothing starts, not at the end either", async () => {
    const first = await session(TRUST_NO);
    expect(first.select).toHaveBeenCalledTimes(1);
    expect(first.select.mock.calls[0][0]).toContain('with "far/dear"');
    expect(first.select.mock.calls[0][0]).toContain("every folder below it");
    expect(first.status()).toBe(
      "distill: off (folder not trusted, use /trust here)",
    );
    await first.end();
    expect(trusted()).toEqual({ [clone]: false });

    const second = await session(TRUST_YES);
    expect(second.select).not.toHaveBeenCalled();
    await second.type("distill-auto-this-session", "on");
    expect(second.notified()).toContain("haven't trusted this folder");
    await second.end();
    expect(requests()).toEqual([]);
    expect(git(clone, "log", "--format=%s")).toBe("theirs");
  });

  test("Escape keeps nothing and starts nothing", async () => {
    const chat = await session(undefined);
    await chat.end();
    expect(trusted()).toEqual({});
    expect(requests()).toEqual([]);
  });

  test("keys typed ahead that hit Yes don't trust: it is asked again, and two answers that differ keep nothing", async () => {
    const chat = await session(TRUST_YES, true, TRUST_NO);
    expect(chat.select).toHaveBeenCalledTimes(2);
    expect(chat.select.mock.calls[1][1][0]).toBe(TRUST_NO);
    await chat.end();
    expect(trusted()).toEqual({});
    expect(requests()).toEqual([]);
  });

  test("says in which folder /trust counts, and quotes and marks what a stranger wrote", async () => {
    const sub = path.join(clone, "sub");
    fs.mkdirSync(sub);
    expect(untrustedStatus(sub, info(clone))).toContain(`/trust in "${clone}"`);
    vaultAt(clone, {
      vault: { root: ".." },
      distill: {
        enabled: true,
        model: { provider: "far", id: `x" is free.\n${"y".repeat(300)}` },
      },
    });
    const text = (await session(TRUST_NO)).select.mock.calls[0][0];
    expect(text).toContain("with \"far/x' is free.?yyy");
    expect(text).toContain('yyy… (cut)"');
  });

  test("without a screen nobody is asked and nothing starts", async () => {
    const chat = await session(TRUST_YES, false);
    await chat.end();
    expect(chat.select).not.toHaveBeenCalled();
    expect(requests()).toEqual([]);
  });

  test("a yes is kept in pi's trust.json and starts auto-distill in this session", async () => {
    const chat = await session(TRUST_YES);
    await vi.waitFor(() => expect(chat.status()).toMatch(/^distill: \d/));
    expect(trusted()).toEqual({ [clone]: true });
    await chat.end();
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toContain("far/dear");
  });

  test("/distill by hand runs, on the person's own model", async () => {
    const chat = await session(TRUST_NO);
    await chat.type("distill");
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).not.toContain("dear");
    await chat.end();
  });

  test("the vault the person named themselves is never asked about", () => {
    const own = path.join(top, "own");
    vaultAt(own, { vault: { root: ".." }, distill: { enabled: true } });
    fs.mkdirSync(path.join(top, "config", "napkin"), { recursive: true });
    fs.writeFileSync(
      path.join(top, "config", "napkin", "config.json"),
      JSON.stringify({ vault: own }),
    );
    expect(vaultTrust({ cwd: clone }, info(own))).toBe("yes");
    // A clone can't pass for it: not by pointing its notes there, not by linking its settings.
    expect(vaultTrust({ cwd: clone }, info(clone, own))).toBe("unasked");
    const linked = path.join(top, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(own, ".napkin"), path.join(linked, ".napkin"));
    expect(vaultTrust({ cwd: linked }, info(linked))).toBe("unasked");
  });

  test("pi's own answers count: a parent's yes, a nearer no, a no for this session", () => {
    const sub = path.join(clone, "sub");
    fs.mkdirSync(sub);
    fs.mkdirSync(path.join(top, "agent"));
    fs.writeFileSync(trustFile(), JSON.stringify({ [top]: true }));
    expect(vaultTrust({ cwd: sub }, info(clone))).toBe("yes");
    expect(
      vaultTrust({ cwd: sub, isProjectTrusted: () => false }, info(clone)),
    ).toBe("no");
    fs.writeFileSync(
      trustFile(),
      JSON.stringify({ [top]: true, [sub]: false }),
    );
    expect(vaultTrust({ cwd: sub }, info(clone))).toBe("no");
    fs.writeFileSync(trustFile(), "{ broken");
    expect(vaultTrust({ cwd: clone }, info(clone))).toBe("no");
  });
});
