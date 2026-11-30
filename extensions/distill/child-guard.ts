/**
 * Distill child fence (cad0p/pi-napkin#111).
 *
 * The distill subprocess is a full `pi` agent started on a FORK of the
 * parent session. It therefore sees the parent's entire transcript —
 * including pending tool calls, timers, subagent lanes and "post-RESUME"
 * instructions — and, before this module existed, it had the parent's full
 * tool set. That let a background distill act as the live session: post a
 * duplicate `gh pr comment` (#111), and later run as a duplicate
 * orchestrator (own commits, own PR verdicts, own subagent lanes).
 *
 * Why a call-time guard instead of `--tools` (design decision, do not
 * re-litigate): the child's system prompt must stay byte-identical to the
 * parent's — prompt-cache parity, pinned by
 * `system-prompt.cache-parity.test.ts` — and distilled sessions are huge.
 * Removing tools from the spawn changes the prompt. So the tool LIST stays
 * identical and calls are refused here, at call time.
 *
 * What is allowed: the vault work the distill prompt actually needs —
 * `read`, `write`, `edit`, `bash` (fenced per command below), the napkin
 * knowledge tools, and `codemode`. Everything else (subagents, messages
 * between agents, timers, heartbeats, tree navigation, MCP tools,
 * `tool_search`) is refused.
 *
 * Why `codemode` is allowed while the tools it can call are not: in a
 * codemode harness the model's only top-level tools ARE `codemode` and
 * `tool_search`, so refusing `codemode` would leave a distill child with
 * nothing it could do — every distill in such a harness would silently
 * produce no notes. And it is not a way around the fence: pi runs calls a
 * script makes through the same tool pipeline, emitting `tool_call` with
 * `parentToolCallId` set and the child's id shaped `<callerId>/<n>`
 * (`AgentSession._executeNestedToolCall` → `runToolCall` →
 * `beforeToolCall`), and a `block` there returns an immediate error
 * result instead of executing (`prepareToolCall` in
 * `@earendil-works/pi-agent-core`). So the guard allows the outer
 * `codemode` call and judges each nested call on its own name and
 * command. `distill-child-fence.test.ts` drives those events in pi's
 * real shape and pins the pi source that emits them.
 *
 * Stated boundary: this is a command-shape fence, not a sandbox. It reads
 * one command line — quotes, redirections, env assignments, launchers,
 * `cd` and nested `bash -c`/`eval` included — and does not try to follow
 * what an arbitrary interpreter does with a string (`python3 -c
 * "os.system(...)"`), a script on disk, or a command substitution in
 * command position (`$(which gh) pr comment`). Those need a real sandbox;
 * the point here is that a distill child cannot stumble into acting as its
 * parent, which is what #111 measured.
 *
 * Paths come from the wrapper, which already knows them and hands them to
 * the child on the `pi` invocation: `NAPKIN_DISTILL_WORKTREE` (the
 * per-distill worktree where steps 1-8 write) and `NAPKIN_DISTILL_VAULT`
 * (the main vault; the no-origin fast-forward fallback is the only reason
 * the child may touch it). When neither is set the guard fails closed:
 * `git push|commit|merge|reset` is refused because no owned root can be
 * named.
 */

import * as path from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

/**
 * Reason attached to every refusal. Kept as one sentence because pi shows
 * it in the tool result the model reads: it must say why the call is
 * refused (the conversation belongs to another session) and what remains
 * allowed (vault work).
 */
export const DISTILL_CHILD_BLOCK_REASON =
  "distill child: this conversation belongs to another live session; only vault work is allowed";

/** Env flag the wrapper/JS side sets on every distill spawn. */
export const DISTILL_NO_RECURSE_ENV = "NAPKIN_DISTILL_NO_RECURSE";
/** Absolute path to the per-distill worktree (set by the wrapper at spawn). */
export const DISTILL_CHILD_WORKTREE_ENV = "NAPKIN_DISTILL_WORKTREE";
/** Absolute path to the main vault (set by the wrapper at spawn). */
export const DISTILL_CHILD_VAULT_ENV = "NAPKIN_DISTILL_VAULT";

/**
 * Tools the child may call by name: the four that do vault work, plus
 * `codemode` — the harness in which it is the model's only top-level
 * tool. Nested calls a codemode script makes arrive as their own
 * `tool_call` events (`parentToolCallId` set) and are judged by THIS
 * set, so `Agent`, `SendMessage`, `get_subagent_result`, `timer`,
 * `heartbeat`, `navigate_tree`, `tool_search` and MCP tools stay
 * refused whether the model calls them directly or through a script.
 */
const ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "codemode",
]);

/**
 * Name prefixes of extension tools that only touch the vault. `kb_search`,
 * `kb_read` and `kb_outline` are the napkin-context tools; `napkin_*` is
 * the namespace a future vault-only tool would take.
 */
const ALLOWED_TOOL_PREFIXES: readonly string[] = ["kb_", "napkin_"];

/** Executables an unattended child must never reach (no acting as the session). */
const FORBIDDEN_BINARIES: ReadonlySet<string> = new Set([
  "gh",
  "systemd-run",
  "systemctl",
]);

/**
 * `git` subcommands that mutate a repository, and therefore may only run
 * inside a root the wrapper named. `add`, `fetch` and `status` are not
 * gated: they are index-only or read-only, and the distill prompt uses
 * `add`/`fetch` against the worktree anyway.
 */
const GATED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "push",
  "commit",
  "merge",
  "reset",
]);

/** Command wrappers skipped when locating a segment's actual command word. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "time",
  "nice",
  "nohup",
  "timeout",
  "stdbuf",
  "xargs",
  "builtin",
]);

/** Wrapper options that consume the FOLLOWING token as their value. */
const WRAPPER_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-u",
  "-g",
  "-n",
  "-C",
  "-s",
  "-k",
  "-p",
  "-e",
  "--user",
  "--group",
  "--signal",
  "--kill-after",
  "--adjustment",
  "--unset",
  "--chdir",
]);

/**
 * Wrappers whose first non-option operand is a VALUE, not the command.
 * `timeout 30 gh ...` needs the duration skipped; `nice gh ...` and
 * `xargs gh ...` do NOT — for those the next word IS the command, and
 * skipping it would fail open.
 */
const WRAPPERS_WITH_OPERAND: ReadonlySet<string> = new Set(["timeout"]);

/** A leading `NAME=value` shell assignment. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A redirection operator on its own (`>`, `2>>`, `<`, `&>`, `<<<` ...). */
const REDIRECT_OPERATOR = /^[0-9]*(?:>>|>|<|&>|>\||<<<|<<)$/;

/** A redirection operator fused with its target (`>/dev/null`, `2>log`). */
const REDIRECT_FUSED = /^[0-9]*(?:>>|>|<|&>|>\|)\S+$/;

/** Shells that can re-enter the fence through `-c`. */
const NESTED_SHELLS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
]);

/** Depth cap for the nested-shell recursion (`bash -c 'bash -c ...'`). */
const MAX_NESTING_DEPTH = 3;

/** Options curl uses to carry a request body (imply POST unless -X says otherwise). */
const CURL_BODY_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "-F",
  "--form",
  "-T",
  "--upload-file",
]);

/** wget flags that turn the request into a non-GET write. */
const WGET_WRITE_FLAGS: ReadonlySet<string> = new Set([
  "--post-data",
  "--post-file",
  "--body-data",
  "--body-file",
]);

/** HTTP methods a read-only fetch may use. */
const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** True when the process was spawned as a distill child. */
export function isDistillChild(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DISTILL_NO_RECURSE_ENV];
  return typeof value === "string" && value.length > 0;
}

/**
 * Root directories the child owns, in the order the wrapper hands them
 * over. Resolved so `..` and relative values cannot escape a prefix
 * comparison; duplicates and empty values are dropped.
 */
export function resolveDistillChildRoots(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots: string[] = [];
  for (const key of [DISTILL_CHILD_WORKTREE_ENV, DISTILL_CHILD_VAULT_ENV]) {
    const raw = env[key];
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots;
}

/** True when `candidate` is `root` or below it. Both must be absolute. */
function isWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

/** Last path segment of a command word (`/usr/bin/gh` -> `gh`). */
function basename(token: string): string {
  const trimmed = token.endsWith("/") ? token.slice(0, -1) : token;
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Split a shell command into segments, keeping enough structure to find
 * each segment's command word. Quotes are honoured (`echo "a; gh x"` is
 * one segment for `echo`), and every shell separator -`;`, `&&`, `||`,
 * `|`, `&`, newline, subshell parens and backticks- becomes a boundary.
 */
export function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;

  const endToken = (): void => {
    if (started) {
      tokens.push(current);
      current = "";
      started = false;
    }
  };
  const endSegment = (): void => {
    endToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < command.length) {
        current += command[i + 1];
        started = true;
        i += 1;
      } else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < command.length) {
        current += command[i + 1];
        started = true;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "`"
    ) {
      endSegment();
      continue;
    }
    if (ch === " " || ch === "\t") {
      endToken();
      continue;
    }
    current += ch;
    started = true;
  }
  endSegment();
  return segments;
}

interface SegmentScanContext {
  roots: readonly string[];
  /**
   * Working directory the next segment runs in: `ctx.cwd` to start, then
   * whatever a `cd`/`pushd` segment in the same command line established.
   * An empty string means "unknown" and makes a bare `git` mutation fail
   * closed.
   */
  cwd: string;
  depth: number;
}

/**
 * Drop redirections and their targets so `>/dev/null gh pr comment` reads
 * as `gh pr comment`. Without this the operator became the "command word"
 * and a forbidden binary one token later was never inspected.
 */
function stripRedirections(tokens: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (REDIRECT_OPERATOR.test(token)) {
      i += 1;
      continue;
    }
    if (REDIRECT_FUSED.test(token)) continue;
    kept.push(token);
  }
  return kept;
}

/** Refusal reason for one shell segment, or undefined when it may run. */
function scanSegment(
  tokens: readonly string[],
  context: SegmentScanContext,
): string | undefined {
  const words = stripRedirections(tokens);
  /** `GIT_DIR=`/`GIT_WORK_TREE=` values: git honours them like `--git-dir`. */
  const gitEnvRepositories: string[] = [];
  let idx = 0;
  // Loop (not a single pass) so assignments AFTER a wrapper are skipped
  // too: `env PATH=/x gh ...` and `env -i A=b gh ...` must still read as
  // `gh`, not as the assignment.
  for (;;) {
    while (idx < words.length && ASSIGNMENT.test(words[idx])) {
      const assignment = words[idx].match(/^(?:GIT_DIR|GIT_WORK_TREE)=(.*)$/);
      if (assignment && assignment[1].length > 0) {
        gitEnvRepositories.push(assignment[1]);
      }
      idx += 1;
    }
    if (idx >= words.length) return undefined;
    const wrapper = basename(words[idx]);
    if (!WRAPPERS.has(wrapper)) break;
    idx += 1;
    while (idx < words.length && words[idx].startsWith("-")) {
      const option = words[idx];
      idx += 1;
      if (
        WRAPPER_OPTIONS_WITH_VALUE.has(option) &&
        idx < words.length &&
        !words[idx].startsWith("-")
      ) {
        idx += 1;
      }
    }
    if (
      WRAPPERS_WITH_OPERAND.has(wrapper) &&
      idx < words.length &&
      !words[idx].startsWith("-")
    ) {
      idx += 1;
    }
  }
  if (idx >= words.length) return undefined;

  const word = words[idx];
  const command = basename(word);
  const args = words.slice(idx + 1);

  // Track `cd`/`pushd` so a later segment's bare `git` is judged against the
  // directory the agent actually moved to. `cd` with no (or an option-ish)
  // target leaves the cwd unknown, which fails closed for gated git.
  if (command === "cd" || command === "pushd") {
    const target = args.find((arg) => !arg.startsWith("-"));
    context.cwd =
      target === undefined ? "" : path.resolve(context.cwd || ".", target);
    return undefined;
  }

  if (command === "eval") {
    return scanCommand(args.join(" "), {
      ...context,
      depth: context.depth + 1,
    });
  }
  if (NESTED_SHELLS.has(command)) {
    const flagIdx = args.findIndex(
      (arg) =>
        arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"),
    );
    if (flagIdx !== -1 && flagIdx + 1 < args.length) {
      return scanCommand(args[flagIdx + 1], {
        ...context,
        depth: context.depth + 1,
      });
    }
    return undefined;
  }
  if (FORBIDDEN_BINARIES.has(command)) {
    return `\`${command}\` acts outside the vault (no GitHub, no systemd)`;
  }
  if (command === "curl" || command === "wget") {
    return scanHttpCommand(command, args);
  }
  if (command === "git") {
    return scanGitCommand(args, context, gitEnvRepositories);
  }
  return undefined;
}

/** Refusal reason for a whole command line, or undefined when it may run. */
export function bashCommandBlockReason(
  command: string,
  options: { roots?: readonly string[]; cwd?: string } = {},
): string | undefined {
  const context: SegmentScanContext = {
    roots: options.roots ?? [],
    cwd: options.cwd && options.cwd.length > 0 ? path.resolve(options.cwd) : "",
    depth: 0,
  };
  return scanCommand(command, context);
}

function scanCommand(
  command: string,
  context: SegmentScanContext,
): string | undefined {
  if (context.depth > MAX_NESTING_DEPTH) {
    return "nested shell deeper than the fence allows";
  }
  let cwd = context.cwd;
  for (const tokens of splitShellSegments(command)) {
    const segmentContext: SegmentScanContext = { ...context, cwd };
    const reason = scanSegment(tokens, segmentContext);
    if (reason) return reason;
    cwd = segmentContext.cwd;
  }
  return undefined;
}

/**
 * curl/wget fence: reading is vault-adjacent work, writing is acting on
 * the world. A request whose method is not HEAD/GET is refused.
 */
function scanHttpCommand(
  command: "curl" | "wget",
  args: readonly string[],
): string | undefined {
  let explicitMethod: string | undefined;
  let writes = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (command === "curl") {
      if (arg === "-X" || arg === "--request") {
        const value = args[i + 1];
        if (value !== undefined) {
          explicitMethod = value.toUpperCase();
          i += 1;
        }
        continue;
      }
      if (arg.startsWith("--request=")) {
        explicitMethod = arg.slice("--request=".length).toUpperCase();
        continue;
      }
      if (arg.startsWith("-X") && arg.length > 2) {
        explicitMethod = arg.slice(2).toUpperCase();
        continue;
      }
      if (CURL_BODY_FLAGS.has(arg)) {
        writes = true;
        continue;
      }
      if (/^(--data|--json|--form|--upload-file)(=|$)/.test(arg)) {
        writes = true;
      }
      continue;
    }
    if (arg === "--method") {
      const value = args[i + 1];
      if (value !== undefined) {
        explicitMethod = value.toUpperCase();
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--method=")) {
      explicitMethod = arg.slice("--method=".length).toUpperCase();
      continue;
    }
    if (WGET_WRITE_FLAGS.has(arg)) {
      writes = true;
      continue;
    }
    if (/^(--post-data|--post-file|--body-data|--body-file)=/.test(arg)) {
      writes = true;
    }
  }
  const method = explicitMethod ?? (writes ? "POST" : "GET");
  if (SAFE_HTTP_METHODS.has(method)) return undefined;
  return `HTTP ${method} through \`${command}\` is not vault work`;
}

/**
 * git fence: `push`, `commit`, `merge` and `reset` mutate a repository,
 * so the repository they run against — `-C <dir>` (cumulative, as git
 * resolves it) or the shell cwd — must sit inside the worktree or the
 * vault. Nothing else is gated: `add`, `fetch` and `status` stay open so
 * the steps 7-9 integration keeps working.
 */
function scanGitCommand(
  args: readonly string[],
  context: SegmentScanContext,
  /**
   * Repository paths the segment named through `GIT_DIR=`/`GIT_WORK_TREE=`
   * assignments. `git` honours them, so they are judged like `-C`.
   */
  envRepositories: readonly string[] = [],
): string | undefined {
  let repository = context.cwd.length > 0 ? context.cwd : undefined;
  const resolveAgainstRepository = (value: string): string =>
    repository ? path.resolve(repository, value) : path.resolve(value);
  /** Every directory whose repository or worktree this command would mutate. */
  const targets: string[] = [];
  /**
   * An explicit `--git-dir`/`GIT_DIR` names the repository; the cwd stops
   * being one. Without it the cwd (or the `-C` dir) still is.
   */
  let hasExplicitGitDir = false;

  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx];
    if (arg === "-C") {
      const value = args[idx + 1];
      if (value !== undefined) {
        repository = resolveAgainstRepository(value);
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      repository = resolveAgainstRepository(arg.slice(2));
      idx += 1;
      continue;
    }
    if (arg === "--git-dir" || arg === "--work-tree") {
      const value = args[idx + 1];
      if (value !== undefined) targets.push(resolveAgainstRepository(value));
      if (arg === "--git-dir") hasExplicitGitDir = true;
      idx += 2;
      continue;
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
      targets.push(resolveAgainstRepository(arg.slice(arg.indexOf("=") + 1)));
      if (arg.startsWith("--git-dir=")) hasExplicitGitDir = true;
      idx += 1;
      continue;
    }
    if (arg === "-c") {
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  const subcommand = args[idx];
  if (!subcommand || !GATED_GIT_SUBCOMMANDS.has(subcommand)) return undefined;

  for (const value of envRepositories) {
    targets.push(resolveAgainstRepository(value));
    hasExplicitGitDir = true;
  }
  if (!hasExplicitGitDir && repository) targets.push(repository);
  if (targets.length === 0) {
    return `\`git ${subcommand}\` with no resolvable working directory`;
  }
  const outside = targets.find(
    (target) => !context.roots.some((root) => isWithin(target, root)),
  );
  if (outside === undefined) return undefined;
  return `\`git ${subcommand}\` targets ${outside}, outside the distill worktree and the vault`;
}

/** True when a tool name is vault-only. */
export function isDistillChildToolAllowed(toolName: string): boolean {
  if (ALLOWED_TOOL_NAMES.has(toolName)) return true;
  return ALLOWED_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * Decide one tool call. Pure: no env read, no I/O — the caller passes the
 * roots it resolved from the spawn environment. Returns the block result
 * for a refusal, `undefined` to let the call through.
 */
export function evaluateDistillChildToolCall(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: { cwd?: string } | undefined,
  roots: readonly string[],
): ToolCallEventResult | undefined {
  if (!isDistillChildToolAllowed(event.toolName)) {
    return { block: true, reason: DISTILL_CHILD_BLOCK_REASON };
  }
  if (event.toolName !== "bash") return undefined;

  const input = event.input as { command?: unknown };
  if (typeof input.command !== "string" || input.command.length === 0) {
    return { block: true, reason: DISTILL_CHILD_BLOCK_REASON };
  }
  const reason = bashCommandBlockReason(input.command, {
    roots,
    cwd: ctx?.cwd,
  });
  if (!reason) return undefined;
  return {
    block: true,
    reason: `${DISTILL_CHILD_BLOCK_REASON} (${reason})`,
  };
}

/**
 * Register the fence on a tool_call hook. Registered in EVERY session of
 * the process (the hook is cheap and the flag is read per call), so the
 * parent is untouched when the env flag is absent and the child is fenced
 * from its very first tool call — not only after `session_start`, which a
 * distill child returns early from.
 */
export function registerDistillChildGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => distillChildGuardHandler(event, ctx));
}

/**
 * The hook body, exported so tests can drive it without an ExtensionAPI.
 * Reads the flag and roots at CALL time from `env` (default
 * `process.env`), which is what makes "flag unset -> nothing blocked" true
 * for the parent and every unrelated session.
 */
export function distillChildGuardHandler(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: ExtensionContext | { cwd?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ToolCallEventResult | undefined {
  if (!isDistillChild(env)) return undefined;
  return evaluateDistillChildToolCall(
    event,
    ctx ?? undefined,
    resolveDistillChildRoots(env),
  );
}
