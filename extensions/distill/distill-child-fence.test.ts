/**
 * Contract tests for the distill child fence (cad0p/pi-napkin#111), driven
 * through the real extension factory and `process.env` — the way the
 * wrapper starts the child.
 *
 * Why this file exists next to `child-guard.test.ts`: it imports only
 * `./index`, so it LOADS on origin/main and each case fails on its own
 * ("no tool_call hook", "Agent not blocked", ...) instead of the whole file
 * failing to collect on a missing module. It also pins the externally
 * visible strings (env var names, refusal reason) that the wrapper and the
 * model see, so a rename inside the module cannot silently drift them.
 *
 * Env hygiene: the guard snapshots the flag, the fence and the witness dir
 * ONCE, when the extension registers, so every case arms `process.env`
 * before loading the extension and `afterEach` restores the process env for the
 * rest of the suite (other distill tests assert on the same flag).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { makeMockExtensionAPI } from "./_test-helpers";
import distillExtension from "./index";

/** Env names the wrapper sets on the child's `pi` invocation. */
const NO_RECURSE_ENV = "NAPKIN_DISTILL_NO_RECURSE";
const WORKTREE_ENV = "NAPKIN_DISTILL_WORKTREE";
const VAULT_ENV = "NAPKIN_DISTILL_VAULT";
const DEFAULT_BRANCH_ENV = "NAPKIN_DISTILL_DEFAULT_BRANCH";
const BRANCH_ENV = "NAPKIN_DISTILL_BRANCH";
const ERROR_DIR_ENV = "NAPKIN_DISTILL_ERROR_DIR";
const REFUSALS_FILE = "child-refusals.log";

/** The tool-name refusal appends its rule to the fence sentence (S7). */
const toolReason = (toolName: string): string =>
  `${REASON} (the tool ${toolName} is not in the distill child's allow-list)`;

/** Verbatim refusal reason the model sees (S7). */
const REASON =
  "distill child: this conversation belongs to another live session; look with read/grep/find/ls, write and edit only inside the distill worktree, and in bash run only napkin, `git -C <worktree>` and read-only tools";

const WORKTREE =
  "/home/user/.cache/napkin-distill/a1b2c3d4e5f6a7b8/abc123-1700000000";
const VAULT = "/home/user/Goldmine";
const ELSEWHERE = "/home/user/other-project";
const PARENT_CWD = "/home/user";

const ENV_KEYS = [
  NO_RECURSE_ENV,
  WORKTREE_ENV,
  VAULT_ENV,
  DEFAULT_BRANCH_ENV,
  BRANCH_ENV,
  ERROR_DIR_ENV,
] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function armChildEnv(): void {
  process.env[NO_RECURSE_ENV] = "1";
  process.env[WORKTREE_ENV] = WORKTREE;
  process.env[VAULT_ENV] = VAULT;
  process.env[DEFAULT_BRANCH_ENV] = "main";
  process.env[BRANCH_ENV] = "distill/abc123-1700000000";
}

function disarmChildEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

type ToolCallHandler = (
  event: {
    type: "tool_call";
    toolCallId: string;
    toolName: string;
    input: unknown;
    parentToolCallId?: string;
  },
  ctx: ExtensionContext,
) =>
  | { block?: boolean; reason?: string }
  | undefined
  | Promise<{ block?: boolean; reason?: string } | undefined>;

function loadExtension(): ToolCallHandler | undefined {
  const { api, captured } = makeMockExtensionAPI();
  distillExtension(api as never);
  return captured.handlers.tool_call as ToolCallHandler | undefined;
}

/**
 * Handler or a loud failure. Every env-set case uses this, so a head that
 * registers no hook fails each case on its own instead of passing
 * vacuously because "nothing was blocked".
 */
function requireHandler(): ToolCallHandler {
  const handler = loadExtension();
  expect(typeof handler).toBe("function");
  if (!handler) throw new Error("no tool_call hook registered");
  return handler;
}

async function callTool(
  handler: ToolCallHandler | undefined,
  toolName: string,
  input: unknown = {},
  parentToolCallId?: string,
) {
  if (!handler) return undefined;
  const event = {
    type: "tool_call" as const,
    toolCallId: "tc1",
    toolName,
    input,
    ...(parentToolCallId ? { parentToolCallId } : {}),
  };
  return handler(event, { cwd: PARENT_CWD } as unknown as ExtensionContext);
}

describe("distill child fence — registered by the extension factory", () => {
  test("the factory registers a tool_call hook", () => {
    expect(typeof loadExtension()).toBe("function");
  });

  test("a subagent launch is refused with the fence reason", async () => {
    armChildEnv();
    const handler = requireHandler();
    expect(
      await callTool(handler, "Agent", { prompt: "continue the board" }),
    ).toEqual({ block: true, reason: toolReason("Agent") });
  });

  test("the other session-shaped tools are refused too", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const toolName of [
      "SendMessage",
      "get_subagent_result",
      "timer",
      "heartbeat",
      "navigate_tree",
      "mcp__dev-radius__search",
    ]) {
      expect(await callTool(handler, toolName, {})).toEqual({
        block: true,
        reason: toolReason(toolName),
      });
    }
  });

  test("the outer codemode call is allowed: it is the harness's only top-level tool", async () => {
    armChildEnv();
    const handler = requireHandler();
    expect(
      await callTool(handler, "codemode", {
        code: "return tools.bash({ command: 'napkin overview' })",
      }),
    ).toBeUndefined();
  });

  // #194: `tool_search` is the codemode harness's other top-level tool and
  // the trial week lost 7 turns to it. It only loads deferred schemas; the
  // schemas it draws from are not calls the child may make, so a tool it
  // surfaces is refused when it arrives — directly or from a script.
  test("tool_search is allowed, and what it surfaces is refused when called (#194)", async () => {
    armChildEnv();
    const handler = requireHandler();
    expect(
      await callTool(handler, "tool_search", { query: "subagent" }),
    ).toBeUndefined();
    expect(
      await callTool(
        handler,
        "tool_search",
        { query: "agent" },
        "call_codemode/1",
      ),
    ).toBeUndefined();
    for (const parentToolCallId of [undefined, "call_codemode/2"]) {
      for (const toolName of ["Agent", "mcp__dev-radius__search"]) {
        expect(
          await callTool(handler, toolName, { prompt: "go" }, parentToolCallId),
        ).toEqual({ block: true, reason: toolReason(toolName) });
      }
    }
  });

  test("what a codemode script calls is judged as it arrives (nested events)", async () => {
    // pi's shape for a call another tool made: id `<callerId>/<n>`,
    // `parentToolCallId` set. Refusing the outer call would stop every
    // distill in a codemode harness; refusing the nested call stops only
    // the act.
    armChildEnv();
    const handler = requireHandler();

    for (const toolName of [
      "Agent",
      "heartbeat",
      "timer",
      "SendMessage",
      "navigate_tree",
    ]) {
      expect(
        await callTool(handler, toolName, { prompt: "go" }, "call_codemode/1"),
      ).toEqual({ block: true, reason: toolReason(toolName) });
    }

    expect(
      await callTool(
        handler,
        "bash",
        { command: "napkin search distill" },
        "call_codemode/2",
      ),
    ).toBeUndefined();
    expect(
      await callTool(
        handler,
        "bash",
        {
          command: WORKTREE && "git -C " + WORKTREE + " push origin HEAD:main",
        },
        "call_codemode/3",
      ),
    ).toBeUndefined();
    expect(
      await callTool(
        handler,
        "read",
        { path: WORKTREE + "/note.md" },
        "call_codemode/4",
      ),
    ).toBeUndefined();

    const gh = await callTool(
      handler,
      "bash",
      { command: "gh pr comment 1 --body hi" },
      "call_codemode/5",
    );
    expect(gh?.block).toBe(true);
    expect(gh?.reason).toContain(REASON);
  });

  test("vault work still passes: read/grep/find/ls, write and edit inside the worktree", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const toolName of ["read", "grep", "find", "ls"]) {
      expect(
        await callTool(handler, toolName, { path: WORKTREE }),
      ).toBeUndefined();
    }
    for (const toolName of ["kb_search", "kb_read", "kb_outline"]) {
      expect(await callTool(handler, toolName, {})).toBeUndefined();
    }
    expect(
      await callTool(handler, "write", { path: WORKTREE + "/notes/a.md" }),
    ).toBeUndefined();
    expect(
      await callTool(handler, "edit", { path: WORKTREE + "/notes/a.md" }),
    ).toBeUndefined();
  });

  test("a write outside the worktree is refused", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const candidate of [
      PARENT_CWD + "/README.md",
      VAULT + "/note.md",
      "/home/user/.local/state/orchestration/H4-BOARD.md",
      WORKTREE + "/.git/hooks/post-commit",
    ]) {
      const result = await callTool(handler, "write", { path: candidate });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(REASON);
    }
  });

  test("bash: gh, curl, systemd-run and the schedulers are refused", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const command of [
      "gh pr comment 14273 --body hi",
      "systemd-run --unit=probe /bin/true",
      "systemctl restart napkin-distill",
      "curl -X POST https://example.com",
      "echo 'gh pr comment 1' | at now + 1 minute",
      "bash /data/tmp/payload.sh &",
    ]) {
      const result = await callTool(handler, "bash", { command });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(REASON);
    }
  });

  test("bash: a git mutation outside the worktree and the vault is refused", async () => {
    armChildEnv();
    const handler = requireHandler();
    const result = await callTool(handler, "bash", {
      command: "git -C " + ELSEWHERE + " push origin HEAD:main",
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(REASON);
  });

  test("bash: napkin and the steps 7-9 worktree git commands pass", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const command of [
      "napkin overview",
      "git -C " + WORKTREE + ' add -A -- . ":(exclude).napkin/distill/"',
      "git -C " + WORKTREE + ' commit -m "wip: distill edits"',
      "git -C " + WORKTREE + " fetch origin main",
      "git -C " + WORKTREE + " merge --no-edit origin/main",
      "git -C " + WORKTREE + " reset --mixed origin/main",
      "git -C " + WORKTREE + " push origin HEAD:main",
      "cat " + WORKTREE + "/.napkin/distill/session-writes.json",
    ]) {
      expect(await callTool(handler, "bash", { command })).toBeUndefined();
    }
  });

  test("with no owned root named, writes and git mutations fail closed", async () => {
    process.env[NO_RECURSE_ENV] = "1";
    delete process.env[WORKTREE_ENV];
    delete process.env[VAULT_ENV];
    const handler = requireHandler();
    expect(
      await callTool(handler, "bash", { command: "git push origin HEAD:main" }),
    ).toMatchObject({ block: true });
    expect(
      await callTool(handler, "write", { path: "/home/user/x.md" }),
    ).toMatchObject({ block: true });
  });

  test("clearing process.env after registration does not unfence (S5 snapshot)", async () => {
    armChildEnv();
    const handler = requireHandler();
    disarmChildEnv();
    expect(
      await callTool(handler, "bash", { command: "gh pr comment 1 --body hi" }),
    ).toMatchObject({ block: true });
    expect(await callTool(handler, "Agent", {})).toMatchObject({ block: true });
    expect(
      await callTool(handler, "bash", {
        command: "git -C " + WORKTREE + " commit -m x",
      }),
    ).toBeUndefined();
  });

  test("a refusal is witnessed in child-refusals.log, and only when the dir is set", async () => {
    const errorDir = fs.mkdtempSync(path.join(os.tmpdir(), "pin171-witness-"));
    try {
      armChildEnv();
      process.env[ERROR_DIR_ENV] = errorDir;
      const handler = requireHandler();
      expect(
        await callTool(handler, "bash", {
          command: "gh pr comment 1 --body hi",
        }),
      ).toMatchObject({ block: true });
      // An allowed call writes nothing.
      expect(
        await callTool(handler, "bash", { command: "napkin overview" }),
      ).toBeUndefined();
      const lines = fs
        .readFileSync(path.join(errorDir, REFUSALS_FILE), "utf-8")
        .trimEnd()
        .split("\n");
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("\tbash\t");
      expect(lines[0]).toContain("gh pr comment 1");
    } finally {
      fs.rmSync(errorDir, { recursive: true, force: true });
    }
  });

  test("without the flag nothing is blocked or witnessed (the parent is untouched)", async () => {
    const errorDir = fs.mkdtempSync(path.join(os.tmpdir(), "pin171-parent-"));
    try {
      disarmChildEnv();
      process.env[ERROR_DIR_ENV] = errorDir;
      const handler = loadExtension();
      for (const toolName of [
        "Agent",
        "heartbeat",
        "codemode",
        "tool_search",
        "SendMessage",
      ]) {
        expect(await callTool(handler, toolName, {})).toBeUndefined();
      }
      expect(
        await callTool(handler, "bash", {
          command: "gh pr comment 1 --body hi",
        }),
      ).toBeUndefined();
      expect(
        await callTool(handler, "bash", {
          command: "git -C " + ELSEWHERE + " push origin HEAD:main",
        }),
      ).toBeUndefined();
      expect(fs.existsSync(path.join(errorDir, REFUSALS_FILE))).toBe(false);
    } finally {
      fs.rmSync(errorDir, { recursive: true, force: true });
    }
  });
});
