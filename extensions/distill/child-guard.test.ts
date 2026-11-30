/**
 * Unit tests for the distill child fence (cad0p/pi-napkin#111).
 *
 * The fence is the tool_call guard the distill extension registers so a
 * distill child — a full `pi` agent running on a fork of the parent
 * session — cannot act as that session. Two layers are covered here:
 *
 *   - `evaluateDistillChildToolCall` / `isDistillChildToolAllowed`: the
 *     tool allow-list (vault work only).
 *   - `bashCommandBlockReason`: the per-command fence (no `gh`, no
 *     systemd, no non-GET HTTP, and git mutations only inside the
 *     worktree or the vault).
 *
 * The black-box contract of the same fence — registered through the real
 * extension factory, with the env flag toggled on `process.env` — lives in
 * `distill-child-fence.test.ts` so those cases can fail individually on
 * origin/main, where this module does not exist.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import {
  bashCommandBlockReason,
  DISTILL_CHILD_BLOCK_REASON,
  DISTILL_CHILD_VAULT_ENV,
  DISTILL_CHILD_WORKTREE_ENV,
  DISTILL_NO_RECURSE_ENV,
  distillChildGuardHandler,
  evaluateDistillChildToolCall,
  isDistillChild,
  isDistillChildToolAllowed,
  resolveDistillChildRoots,
} from "./child-guard";
import { buildDistillPrompt } from "./distill-prompt";

const WORKTREE =
  "/home/user/.cache/napkin-distill/a1b2c3d4e5f6a7b8/abc123-1700000000";
const VAULT = "/home/user/Goldmine";
const ELSEWHERE = "/home/user/other-project";
/** The parent's cwd: what the child's shell actually runs in (cache parity). */
const PARENT_CWD = "/home/user";
const ROOTS = [WORKTREE, VAULT];

function blockReason(command: string, cwd = PARENT_CWD, roots = ROOTS) {
  return bashCommandBlockReason(command, { roots, cwd });
}

describe("isDistillChild — env flag", () => {
  test("true only when NAPKIN_DISTILL_NO_RECURSE is set to a non-empty value", () => {
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "1" })).toBe(true);
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "whatever" })).toBe(true);
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "" })).toBe(false);
    expect(isDistillChild({})).toBe(false);
    expect(isDistillChild(process.env)).toBe(false);
  });
});

describe("resolveDistillChildRoots — the two trees the child owns", () => {
  test("reads the worktree and vault from the wrapper's env, in order", () => {
    expect(
      resolveDistillChildRoots({
        [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
        [DISTILL_CHILD_VAULT_ENV]: VAULT,
      }),
    ).toEqual([WORKTREE, VAULT]);
  });

  test("resolves relative values so '..' cannot escape a prefix check", () => {
    expect(
      resolveDistillChildRoots({
        [DISTILL_CHILD_WORKTREE_ENV]: `${WORKTREE}/../sibling`,
        [DISTILL_CHILD_VAULT_ENV]: "Goldmine",
      }),
    ).toEqual([
      "/home/user/.cache/napkin-distill/a1b2c3d4e5f6a7b8/sibling",
      path.resolve("Goldmine"),
    ]);
  });

  test("drops missing values and de-duplicates", () => {
    expect(resolveDistillChildRoots({})).toEqual([]);
    expect(
      resolveDistillChildRoots({
        [DISTILL_CHILD_WORKTREE_ENV]: VAULT,
        [DISTILL_CHILD_VAULT_ENV]: VAULT,
      }),
    ).toEqual([VAULT]);
  });
});

describe("tool allow-list — vault work only", () => {
  for (const name of [
    "read",
    "write",
    "edit",
    "bash",
    "codemode",
    "kb_search",
    "kb_read",
    "kb_outline",
    "napkin_overview",
  ]) {
    test(`allows ${name}`, () => {
      expect(isDistillChildToolAllowed(name)).toBe(true);
    });
  }

  for (const name of [
    "Agent",
    "SendMessage",
    "get_subagent_result",
    "timer",
    "heartbeat",
    "navigate_tree",
    "tool_search",
    "mcp__dev-radius__search",
    "grep",
    "find",
    "ls",
  ]) {
    test(`refuses ${name} with the fence reason`, () => {
      expect(isDistillChildToolAllowed(name)).toBe(false);
      expect(
        evaluateDistillChildToolCall(
          { toolName: name, input: {} },
          { cwd: PARENT_CWD },
          ROOTS,
        ),
      ).toEqual({ block: true, reason: DISTILL_CHILD_BLOCK_REASON });
    });
  }

  test("allows the outer codemode call (the harness's only top-level tool)", () => {
    // In a codemode harness the child has no other top-level tool. A
    // script's own calls are judged as they arrive, so the outer call
    // must pass or every distill in that harness would do nothing.
    expect(
      evaluateDistillChildToolCall(
        {
          toolName: "codemode",
          input: { code: "return tools.bash({ command: 'napkin overview' })" },
        },
        { cwd: PARENT_CWD },
        ROOTS,
      ),
    ).toBeUndefined();
  });

  test("blocks bash with a missing command instead of letting it through", () => {
    expect(
      evaluateDistillChildToolCall(
        { toolName: "bash", input: {} },
        { cwd: PARENT_CWD },
        ROOTS,
      ),
    ).toEqual({ block: true, reason: DISTILL_CHILD_BLOCK_REASON });
  });

  test("lets the distill's own vault commands through", () => {
    for (const command of [
      "napkin overview",
      "napkin search distill",
      `cat ${WORKTREE}/.napkin/distill/session-writes.json`,
      `git -C ${WORKTREE} add -A -- . ":(exclude).napkin/distill/"`,
      `git -C ${WORKTREE} commit -m "distill: capture"`,
      `git -C ${WORKTREE} fetch origin main`,
      `git -C ${WORKTREE} merge --no-edit origin/main`,
      `git -C ${WORKTREE} reset --mixed origin/main`,
      `git -C ${WORKTREE} push origin HEAD:main`,
      `git -C ${VAULT} merge --ff-only distill/abc123-1700000000`,
    ]) {
      expect(
        evaluateDistillChildToolCall(
          { toolName: "bash", input: { command } },
          { cwd: PARENT_CWD },
          ROOTS,
        ),
      ).toBeUndefined();
    }
  });
});

describe("nested calls a codemode script makes", () => {
  /**
   * pi's real event shape for a call another tool made
   * (`AgentSession._executeNestedToolCall` -> `NestedToolCallRunner`):
   * the id is `<callerId>/<n>` and `parentToolCallId` is the outer call's
   * id. The fence judges these by the nested tool's own name.
   */
  function nested(toolName: string, input: unknown, n = 1) {
    return {
      type: "tool_call" as const,
      toolCallId: `call_codemode/${n}`,
      toolName,
      input,
      parentToolCallId: "call_codemode",
    };
  }

  for (const toolName of [
    "Agent",
    "SendMessage",
    "get_subagent_result",
    "timer",
    "heartbeat",
    "navigate_tree",
    "tool_search",
    "mcp__dev-radius__search",
  ]) {
    test(`refuses a nested ${toolName}`, () => {
      expect(
        evaluateDistillChildToolCall(
          nested(toolName, { prompt: "continue the board", id: "lane-1" }),
          { cwd: PARENT_CWD },
          ROOTS,
        ),
      ).toEqual({ block: true, reason: DISTILL_CHILD_BLOCK_REASON });
    });
  }

  test("allows nested vault work through bash, read, write and kb tools", () => {
    for (const [toolName, input] of [
      ["bash", { command: "napkin search distill" }],
      ["bash", { command: `git -C ${WORKTREE} commit -m "distill: capture"` }],
      ["bash", { command: `git -C ${WORKTREE} push origin HEAD:main` }],
      ["read", { path: `${WORKTREE}/note.md` }],
      ["write", { path: `${WORKTREE}/note.md`, content: "x" }],
      ["kb_search", { query: "distill" }],
    ] as const) {
      expect(
        evaluateDistillChildToolCall(
          nested(toolName, input),
          { cwd: PARENT_CWD },
          ROOTS,
        ),
      ).toBeUndefined();
    }
  });

  test("refuses a nested bash that leaves the vault", () => {
    for (const command of [
      "gh pr comment 14273 --body hi",
      `git -C ${ELSEWHERE} push origin HEAD:main`,
      "systemd-run --unit=probe /bin/true",
    ]) {
      const result = evaluateDistillChildToolCall(
        nested("bash", { command }),
        { cwd: PARENT_CWD },
        ROOTS,
      );
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain(DISTILL_CHILD_BLOCK_REASON);
    }
  });
});

describe("pi nested-call plumbing (version pin)", () => {
  // "Allow codemode, judge what it calls" only holds on a pi that runs a
  // script's calls through the same tool pipeline, emitting `tool_call`
  // with `parentToolCallId`. Two versions bracket the repo's range:
  //   - 0.80.10 (the installed dep) has NO codemode and NO nested-call
  //     plumbing (`dist/core/nested-tool-calls.js` absent), so the
  //     allowance is inert there;
  //   - 1.6.1 (the owner's runtime) has both: `_executeNestedToolCall`
  //     calls `runToolCall` with `beforeToolCall: (context) =>
  //     this._beforeToolCall(context, parentId)`, which emits `tool_call`
  //     with `parentToolCallId`, and a `block` returns an immediate error
  //     result inside pi-agent-core's `prepareToolCall` instead of
  //     executing.
  // The invariant pinned here is the coupling: a pi cannot ship codemode
  // without the plumbing that lets a hook judge what the script calls.
  const PI_PKG = path.join(
    __dirname,
    "..",
    "..",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  const piFile = (...segments: string[]): string =>
    fs.readFileSync(path.join(PI_PKG, ...segments), "utf-8");
  const hasFile = (...segments: string[]): boolean =>
    fs.existsSync(path.join(PI_PKG, ...segments));

  const hasCodemode = hasFile("dist", "extensions", "codemode", "tool.js");
  const hasNestedCalls = hasFile("dist", "core", "nested-tool-calls.js");

  test("codemode and nested tool_call plumbing ship together", () => {
    expect(hasCodemode).toBe(hasNestedCalls);
  });

  test.runIf(hasNestedCalls)(
    "agent-session routes a script's calls through beforeToolCall with a parent id",
    () => {
      const source = piFile("dist", "core", "agent-session.js");
      expect(source).toContain(
        "_executeNestedToolCall(parentToolCallId, name, args",
      );
      expect(source).toContain(
        "beforeToolCall: (context) => this._beforeToolCall(context, parentId)",
      );
      expect(source).toContain(
        "...(parentToolCallId ? { parentToolCallId } : {})",
      );
    },
  );

  // The id template as pi's source spells it, assembled from pieces so the
  // assertion itself is not an interpolated template literal.
  const NESTED_ID_TEMPLATE = [
    "`",
    "$",
    "{callerId}/",
    "$",
    "{scope.nextId++}",
    "`",
  ].join("");

  test.runIf(hasNestedCalls)(
    "nested-tool-calls ids a nested call <callerId>/<n>",
    () => {
      expect(piFile("dist", "core", "nested-tool-calls.js")).toContain(
        NESTED_ID_TEMPLATE,
      );
    },
  );
});

describe("bash fence — git mutations stay inside the owned trees", () => {
  test("refuses a git mutation whose -C target is elsewhere", () => {
    for (const sub of ["push", "commit", "merge", "reset"]) {
      const reason = blockReason(`git -C ${ELSEWHERE} ${sub}`);
      expect(reason).toBeDefined();
      expect(reason).toContain(`git ${sub}`);
      expect(reason).toContain(ELSEWHERE);
    }
  });

  test("refuses a bare git mutation when the shell cwd is outside the roots", () => {
    expect(blockReason("git push origin HEAD:main", PARENT_CWD)).toBeDefined();
    expect(blockReason("git commit -m x", ELSEWHERE)).toBeDefined();
  });

  test("allows a bare git mutation when the shell cwd is the worktree", () => {
    expect(blockReason("git commit -m x", WORKTREE)).toBeUndefined();
    expect(
      blockReason("git push origin HEAD:main", `${VAULT}/notes`),
    ).toBeUndefined();
  });

  test("fails closed when the wrapper named no root", () => {
    expect(
      bashCommandBlockReason("git push origin HEAD:main", { cwd: VAULT }),
    ).toBeDefined();
    expect(
      bashCommandBlockReason("git commit -m x", { cwd: WORKTREE }),
    ).toBeDefined();
  });

  test("a sibling whose name shares the prefix is NOT inside the root", () => {
    expect(blockReason(`git -C ${WORKTREE}-evil push`)).toBeDefined();
    expect(blockReason(`git -C ${WORKTREE}/sub push`)).toBeUndefined();
  });

  test("cd is tracked across segments, so a bare git is judged at the new cwd", () => {
    expect(blockReason(`cd ${WORKTREE} && git commit -m x`)).toBeUndefined();
    expect(blockReason(`cd ${WORKTREE} && git -C . push`)).toBeUndefined();
    expect(
      blockReason(`cd ${WORKTREE}/notes && git merge --no-edit origin/main`),
    ).toBeUndefined();
    expect(blockReason(`cd ${ELSEWHERE} && git push`)).toBeDefined();
    expect(
      blockReason(`cd ${VAULT} && cd ${ELSEWHERE} && git commit -m x`),
    ).toBeDefined();
    // A `cd` with no usable target leaves the directory unknown: fail closed.
    expect(blockReason("cd && git push")).toBeDefined();
    expect(blockReason("cd - && git push")).toBeDefined();
  });

  test("relative -C values resolve against the previous -C (git semantics)", () => {
    expect(blockReason(`git -C ${WORKTREE} -C . push`)).toBeUndefined();
    expect(blockReason(`git -C ${ELSEWHERE} -C ../../etc push`)).toBeDefined();
  });

  test("--git-dir/--work-tree and GIT_DIR= are judged like -C", () => {
    expect(blockReason(`git --git-dir=${ELSEWHERE}/.git push`)).toBeDefined();
    expect(
      blockReason(`git --work-tree=${ELSEWHERE} commit -m x`),
    ).toBeDefined();
    expect(blockReason(`GIT_DIR=${ELSEWHERE}/.git git push`)).toBeDefined();
    expect(
      blockReason(`GIT_DIR=${WORKTREE}/.git git commit -m x`),
    ).toBeUndefined();
    expect(
      blockReason(`git --git-dir=${VAULT}/.git push origin HEAD:main`),
    ).toBeUndefined();
  });

  test("add/fetch/status are not gated (steps 7-9 need them)", () => {
    expect(blockReason(`git -C ${ELSEWHERE} add -A`)).toBeUndefined();
    expect(
      blockReason(`git -C ${ELSEWHERE} fetch origin main`),
    ).toBeUndefined();
    expect(blockReason("git status --short", ELSEWHERE)).toBeUndefined();
  });
});

describe("bash fence — binaries that act on the world", () => {
  test("refuses gh, wherever it sits in a compound command", () => {
    for (const command of [
      `gh pr comment 14273 --body "done"`,
      `cd ${VAULT} && gh pr comment 1 --body hi`,
      `napkin search x | gh api graphql -f query=x`,
      `FOO=1 gh pr view 1`,
      `/usr/bin/gh issue edit 111`,
      `sudo -u root gh pr merge 1 --admin`,
      `timeout 30 gh run list`,
      `echo start; gh pr close 2`,
    ]) {
      const reason = blockReason(command);
      expect(reason).toBeDefined();
      expect(reason).toContain("gh");
    }
  });

  test("refuses systemd-run and systemctl", () => {
    for (const command of [
      "systemd-run --unit=probe --property=Type=oneshot /bin/true",
      "systemctl restart napkin-distill",
      `systemd-run --user --scope -- sleep 5`,
    ]) {
      expect(blockReason(command)).toBeDefined();
    }
  });

  test("refuses a forbidden binary reached through bash -c, sh -c or eval", () => {
    expect(blockReason(`bash -c "gh pr comment 1 --body hi"`)).toBeDefined();
    expect(blockReason(`sh -lc 'gh pr view 1'`)).toBeDefined();
    expect(blockReason("eval gh pr view 1")).toBeDefined();
    expect(blockReason(`bash -c "napkin overview"`)).toBeUndefined();
  });

  test("the command word survives redirections, assignments and launchers", () => {
    // Each of these used to hide `gh` behind a token the scanner read as
    // the command word (an operator, an env assignment, a wrapper operand).
    for (const command of [
      ">/dev/null gh pr comment 1 --body hi",
      "2>/dev/null gh pr view 1",
      "env PATH=/usr/bin gh pr comment 1",
      "env -i A=b gh pr view 1",
      "xargs gh pr view",
      "nice gh pr comment 1",
      "timeout 30 gh run list",
      "sudo -u root -E gh pr merge 1",
      "LC_ALL=C GH_HOST=x gh api graphql",
    ]) {
      expect(blockReason(command)).toBeDefined();
    }
    // The same shapes with a harmless command stay open.
    expect(blockReason(">/dev/null napkin overview")).toBeUndefined();
    expect(blockReason("env A=b napkin search x")).toBeUndefined();
  });

  test("does not refuse a forbidden binary that is merely an argument", () => {
    expect(blockReason('echo "a; gh pr view"')).toBeUndefined();
    expect(
      blockReason("git commit -m 'explain gh and systemctl'", WORKTREE),
    ).toBeUndefined();
    expect(blockReason("grep -rn gh extensions/", VAULT)).toBeUndefined();
  });

  test("curl/wget: GET and HEAD pass, anything that writes is refused", () => {
    expect(blockReason("curl https://example.com/note.md")).toBeUndefined();
    expect(blockReason("curl -sS -X GET https://example.com")).toBeUndefined();
    expect(blockReason("curl -I https://example.com")).toBeUndefined();
    expect(
      blockReason("wget -q -O out.html https://example.com"),
    ).toBeUndefined();
    expect(blockReason("curl -X POST https://example.com")).toBeDefined();
    expect(
      blockReason("curl --request=DELETE https://example.com/1"),
    ).toBeDefined();
    expect(blockReason("curl -d @body.json https://example.com")).toBeDefined();
    expect(blockReason("curl --json '{}' https://example.com")).toBeDefined();
    expect(blockReason("wget --post-data=x https://example.com")).toBeDefined();
    expect(blockReason("wget --method=PUT https://example.com")).toBeDefined();
  });
});

describe("the prompt's own commands pass the fence", () => {
  test("every git command line in the rendered distill prompt is allowed", () => {
    // The fence must not break the integration contract it runs beside:
    // steps 7-9 are a list of git commands in the prompt. Render the
    // shipped prompt at the canonical inputs and run every line that is a
    // command through the same scanner the tool_call hook uses. Prompt
    // drift that adds, say, a bare `git push` at the parent cwd fails here
    // instead of at 3am in a background distill.
    const rendered = buildDistillPrompt({
      worktreePath: WORKTREE,
      vaultPath: VAULT,
      branchName: "distill/abc123-1700000000",
      defaultBranch: "main",
    });
    const commands = rendered
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^(git|napkin)\b/.test(line));
    expect(commands.length).toBeGreaterThan(5);
    for (const command of commands) {
      expect(
        bashCommandBlockReason(command, { roots: ROOTS, cwd: PARENT_CWD }),
      ).toBeUndefined();
    }
  });
});

describe("distillChildGuardHandler — the hook body", () => {
  test("does nothing when the flag is absent (parent and every other session)", () => {
    expect(
      distillChildGuardHandler(
        { toolName: "Agent", input: {} },
        { cwd: PARENT_CWD },
        {},
      ),
    ).toBeUndefined();
    expect(
      distillChildGuardHandler(
        { toolName: "bash", input: { command: "gh pr comment 1" } },
        { cwd: PARENT_CWD },
        {},
      ),
    ).toBeUndefined();
  });

  test("fences when the flag is set, using the roots from the same env", () => {
    const env = {
      [DISTILL_NO_RECURSE_ENV]: "1",
      [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
    };
    expect(
      distillChildGuardHandler(
        { toolName: "heartbeat", input: {} },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toEqual({ block: true, reason: DISTILL_CHILD_BLOCK_REASON });
    expect(
      distillChildGuardHandler(
        {
          toolName: "bash",
          input: { command: `git -C ${WORKTREE} commit -m x` },
        },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toBeUndefined();
    expect(
      distillChildGuardHandler(
        { toolName: "bash", input: { command: `git -C ${ELSEWHERE} push` } },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toBeDefined();
  });

  test("bash refusals keep the fence reason and add the specific command", () => {
    const result = evaluateDistillChildToolCall(
      { toolName: "bash", input: { command: "gh pr comment 1 --body hi" } },
      { cwd: PARENT_CWD },
      ROOTS,
    );
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(DISTILL_CHILD_BLOCK_REASON);
    expect(result?.reason).toContain("gh");
  });
});
