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
 * Env hygiene: the handler reads `process.env` per call, so each test sets
 * the vars it needs and `afterEach` restores the process env for the rest
 * of the suite (other distill tests assert on the same flag).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { makeMockExtensionAPI } from "./_test-helpers";
import distillExtension from "./index";

/** Env names the wrapper sets on the child's `pi` invocation. */
const NO_RECURSE_ENV = "NAPKIN_DISTILL_NO_RECURSE";
const WORKTREE_ENV = "NAPKIN_DISTILL_WORKTREE";
const VAULT_ENV = "NAPKIN_DISTILL_VAULT";
/** Verbatim refusal reason the model sees. */
const REASON =
  "distill child: this conversation belongs to another live session; only vault work is allowed";

const WORKTREE =
  "/home/user/.cache/napkin-distill/a1b2c3d4e5f6a7b8/abc123-1700000000";
const VAULT = "/home/user/Goldmine";
const ELSEWHERE = "/home/user/other-project";
const PARENT_CWD = "/home/user";

const ENV_KEYS = [NO_RECURSE_ENV, WORKTREE_ENV, VAULT_ENV] as const;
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
    ).toEqual({ block: true, reason: REASON });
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
      "tool_search",
      "mcp__dev-radius__search",
    ]) {
      expect(await callTool(handler, toolName, {})).toEqual({
        block: true,
        reason: REASON,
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
      ).toEqual({ block: true, reason: REASON });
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
        { command: `git -C ${WORKTREE} push origin HEAD:main` },
        "call_codemode/3",
      ),
    ).toBeUndefined();
    expect(
      await callTool(
        handler,
        "read",
        { path: `${WORKTREE}/note.md` },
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

  test("vault work still passes: read/write/edit/napkin tools", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const toolName of [
      "read",
      "write",
      "edit",
      "kb_search",
      "kb_read",
      "kb_outline",
    ]) {
      expect(await callTool(handler, toolName, {})).toBeUndefined();
    }
  });

  test("bash: gh and systemd-run are refused", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const command of [
      "gh pr comment 14273 --body hi",
      "systemd-run --unit=probe /bin/true",
      "systemctl restart napkin-distill",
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
      command: `git -C ${ELSEWHERE} push origin HEAD:main`,
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(REASON);
  });

  test("bash: napkin and the steps 7-9 worktree git commands pass", async () => {
    armChildEnv();
    const handler = requireHandler();
    for (const command of [
      "napkin overview",
      `git -C ${WORKTREE} add -A -- . ":(exclude).napkin/distill/"`,
      `git -C ${WORKTREE} commit -m "wip: distill edits"`,
      `git -C ${WORKTREE} fetch origin main`,
      `git -C ${WORKTREE} merge --no-edit origin/main`,
      `git -C ${WORKTREE} reset --mixed origin/main`,
      `git -C ${WORKTREE} push origin HEAD:main`,
    ]) {
      expect(await callTool(handler, "bash", { command })).toBeUndefined();
    }
  });

  test("with no owned root named, git mutations fail closed", async () => {
    process.env[NO_RECURSE_ENV] = "1";
    delete process.env[WORKTREE_ENV];
    delete process.env[VAULT_ENV];
    const handler = requireHandler();
    expect(
      await callTool(handler, "bash", { command: "git push origin HEAD:main" }),
    ).toMatchObject({ block: true });
  });

  test("without the flag nothing is blocked (the parent is untouched)", async () => {
    disarmChildEnv();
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
      await callTool(handler, "bash", { command: "gh pr comment 1 --body hi" }),
    ).toBeUndefined();
    expect(
      await callTool(handler, "bash", {
        command: `git -C ${ELSEWHERE} push origin HEAD:main`,
      }),
    ).toBeUndefined();
  });
});
