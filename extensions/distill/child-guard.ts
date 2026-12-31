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
 * Shape: an ALLOW-LIST, not a denylist. A denylist enumerates ways to run
 * X, and that set is open — three fold commits each closed one family and
 * the next review found new shapes in every closed family. The rendered
 * distill prompt (`distill-prompt.md`) is a fixed, small set of command
 * lines, so the fence is derived from it: what the prompt runs is allowed,
 * everything else is refused by construction.
 *
 * ## Stated boundary (S1-S7)
 *
 * S1. **Tool plane.** Allowed by name: `read`, `grep`, `find`, `ls`
 * (read-only, unfenced), `write` and `edit` (fenced by S2), `bash`
 * (S3, S4), `codemode` (its nested calls are judged as they arrive), and
 * the napkin-context tools `kb_search`, `kb_read` and `kb_outline`, by
 * exact name. Every other tool stays refused.
 *
 * S2. **Write fence.** The writable root W is the per-run scratch
 * directory in ops mode (Q7 c), the distill worktree in worktree mode and
 * the vault in tmpdir mode — never two. In ops mode W has two kinds of
 * writable file, `ops.json` and `land/conflicts/<path>.resolved`, and only
 * the write tool writes them: it is where their words are checked, so no
 * redirection goes into a file there. In ops and worktree modes the
 * vault is not writable at all: ops mode routes every note change through
 * `napkin land` (and says so in the refusal), and worktree mode is what
 * `distill-prompt.md` asks, apart from S4b's no-origin pair.
 * Excluded inside W: any path with a `.git` segment (hooks and config
 * there are code execution at the next commit) and, in worktree mode,
 * `<wt>/.napkin/distill/` (it holds the napkin shim the wrapper puts
 * first on PATH, plus the manifest, which stays readable). The fence
 * covers `write.path`,
 * `edit.path`, every bash output redirection target and the path
 * operands of the bash write commands. Paths resolve the way pi resolves
 * them (strip a leading `@`, expand `~`, resolve against `ctx.cwd`),
 * and containment is symlink-safe: the realpath of the deepest existing
 * ancestor is compared against the realpath of the root.
 *
 * S3. **Bash grammar and executables.** The command is parsed with
 * unbash and walked with @cad0p/unbash-walker. Every node outside a
 * narrow grammar is refused: allowed connectors are `&&`, `||`, `;`, `|`
 * and newline. A `Pipeline` may be a `&&` / `||` member: it is judged by
 * the pipeline rules (`time`, `!`, `|&` and non-command peers are
 * refused) and every command in it is judged by the allow-list below like
 * any other, so a pipeline is one shape, not a hole (#180). A subshell or
 * `{ }` group inside `&&` / `||` stays refused. Heredocs and here-strings
 * may feed an allowed command in worktree mode, when the shell expands
 * nothing in them;
 * command and process substitution, background (`&`), functions,
 * arithmetic, any `NAME=value` and any `$` expansion in a command word or
 * argument are refused. Allowed executables: `napkin` (subcommand
 * allow-set), `git` (S4), `cd`/`pushd` (tracked), the file commands
 * `mkdir`, `touch`, `cp`, `mv`, `rm` (every path operand inside W),
 * and the read-only text tools `cat`, `head`, `tail`, `wc`, `ls`, `grep`,
 * `rg`, `find`, `sort`, `uniq`, `diff`, `stat`, `file`, `date`, `pwd`,
 * `echo`, `printf`, `test`, `true`, `basename`, `dirname`, `realpath`,
 * `jq`, `tr`, `cut` — each with the option list that would let it
 * execute or write (find's `-exec`/`-delete`/`-fprint*`/`-fls`, `rg --pre`,
 * `sort -o`/`--compress-program`, `date -s`, uniq's second operand).
 * Anything else — `pi`, `node`, `npx`, `sh`, `bash`, `python`,
 * `eval`, `env`, `sudo`, `xargs`, `setsid`, `at`, `crontab`,
 * `systemd-run`, `gh`, `curl`, `wget` — is refused by construction.
 * That is the worktree-mode set. **Ops mode is narrower:** the only
 * executables are `napkin` (S3a) and `cd`/`pushd`; git, the file commands
 * and the text tools are refused there, because a refusal list of flags
 * inside an allowed binary is the class that kept failing open. Reads go
 * through pi's read/grep/find/ls tools. A program is named without its
 * folder, and no argument has a `*`, `?` or `[` outside quotes: the shell
 * would put file names there, which can be options.
 *
 * S4. **Git.** Ops mode runs no git at all (S3). The worktree mode's
 * read-only set, kept as the description of that fallback:
 * (`status`, `log`, `diff`, `show`, `rev-parse`, `ls-files`,
 * `merge-base`, `cat-file`, `branch --show-current|--list`,
 * `remote get-url`) with `-C` the only global option, and every
 * mutating subcommand — `add`, `commit`, `merge`, `reset`, `rm`,
 * `mv`, `restore`, `checkout`, `fetch`, `push`, `stash`,
 * `update-ref`, `symbolic-ref`, `tag`, `config`, `remote add`/
 * `set-url`, `worktree`, `gc`, `prune`, `notes`, `replace`,
 * `clean`, `cherry-pick`, `am`, `rebase`, `commit-tree`, `pull`,
 * `filter-branch`, `fast-import` — refused in every directory,
 * including inside W. That retires the zone table rather than patching
 * it: no refspec, remote or destination is reachable. `-c`,
 * `--git-dir`, `--work-tree`, `--exec-path`, `--config-env`,
 * `--namespace` and every `GIT_*` assignment are refused.
 *
 * S4b (worktree mode only, Q10's fallback). The zone is decided by the
 * realpath of the directory git would operate on (`-C`, else the tracked
 * shell cwd): inside W is the worktree zone, inside the vault is the
 * vault zone, anywhere else is read-only. Worktree zone: `add`,
 * `commit`, `merge`, `reset`, `rm`, `mv`, `restore`,
 * `checkout -- <paths>`, exactly `fetch origin <D>`, exactly
 * `push origin HEAD:<D>`, exactly `remote get-url origin`, plus the
 * read-only set. Vault zone: the read-only set plus exactly
 * `checkout <D>` and `merge --ff-only <B>` — the step-8 no-origin pair.
 * Elsewhere: the read-only set only. `<D>` and `<B>` come from
 * NAPKIN_DISTILL_DEFAULT_BRANCH and NAPKIN_DISTILL_BRANCH; when they are
 * unset, push and the vault pair are refused (fail closed). Refused in
 * every zone: stash, update-ref, symbolic-ref, tag, config, remote
 * add/set-url, worktree, gc, prune, notes, replace, clean, cherry-pick,
 * am, rebase, commit-tree, pull and any alias.
 *
 * S3a. **napkin.** Ops mode allows the read subcommands (`overview`,
 * `search`, `read`, `outline`, `template <list|read>`, `vault`),
 * the read-only `file` namespace (`file <info|list|folder|folders|
 * outline|wordcount> ...`) and `daily`'s two read verbs (`daily
 * path`, `daily read`) — #183, the two calls a real ops run lost — and
 * nothing else but **`land`**. `file` earns the whole namespace because
 * napkin 0.14.0-20261205.0 has no verb under it that writes and none of
 * those six takes a flag that writes; `daily` earns only those two verbs,
 * because `today` creates today's note and `append`/`prepend` write it,
 * and a bare `napkin daily` is refused with them: without a verb it only
 * prints usage, but "no verb" stays out of the allow-set instead of being
 * guessed at. `create`, `append`, `prepend`, `move`, `rename`,
 * `delete`, `tag`, `property`, `task`, `link`, any other `file`
 * verb (`file move`, an unknown one: fail closed) and `daily
 * today|append|prepend` are refused: the only path that changes the vault
 * is `napkin land` (Q7's precondition), and a child that could `napkin
 * append` would bypass the CAS push that makes landing safe.
 * `land`'s `--ops` must be `W/ops.json` and its `--scratch` W itself,
 * spelled out: a relative path would hang on a `cd` that may have failed.
 * The wrapper's napkin checks both again after the shell;
 * `--run` and `--through` must equal the wrapper's values
 * (NAPKIN_DISTILL_RUN, NAPKIN_DISTILL_THROUGH); `--summary` and `--label`
 * must be label-shaped (no path, no newline). `--origin`,
 * `--default-branch` and `--skip-recent-seconds` are refused: the wrapper
 * pins the remote and the branch through the environment, and the
 * recent-write window is what keeps another session's half-written note
 * out of commit (a) (#179 review A1, A3);
 * `--continue`, `--status`, `--json` and `-q` take no value.
 * `--vault` is the one flag that opens a vault. In OPS mode it is
 * refused wherever it appears EXCEPT with this run's own (#194):
 * `--vault <p>` / `--vault=<p>` passes when `p` canonicalises to
 * `vaultRoot` — the model passes it because the parent session's napkin
 * calls carry it — and every other value, including a missing or
 * unresolvable one, keeps the "opens another vault" refusal. Worktree
 * mode keeps refusing every `--vault`, because there napkin's write
 * subcommands are allowed and the wrapper's shim pins
 * `--vault <worktree>`: a second flag would retarget a write at the main
 * vault, outside the worktree. No positional may be absolute
 * or climb with `..`. A bare `napkin --help` / `-h`, or a subcommand
 * whose only argument is `--help` / `-h` (`napkin daily --help`), is
 * allowed for every subcommand: napkin prints usage and writes nothing.
 * Any other token alongside the help flag keeps the writer refusal (#180).
 *
 * ## Two modes, chosen by what the wrapper names
 *
 * `NAPKIN_DISTILL_SCRATCH` set selects **ops mode**, the r3 child: W is
 * that per-run scratch directory, the ops file and the conflict
 * resolutions are the only writes, and `napkin land` is the only writer
 * of the vault (r3 §9 Q1 a', Q2, Q7 c). Otherwise the tree the wrapper
 * names — `NAPKIN_DISTILL_WORKTREE`, else the vault in tmpdir mode —
 * selects **worktree mode**, which is the shipped agent pipeline and is
 * kept for one release as Q10's fallback, byte-for-byte the shape at the
 * round-2 head. With nothing named, no path is writable (fail closed).
 * The mode never changes the tool list or the system prompt, so the
 * prompt-cache prefix is the same in both.
 *
 * S5. **Re-entry.** The marker lives in the child's own environment; bash
 * runs in a subprocess and codemode runs in QuickJS without `process`, so
 * no allowed tool can rewrite it. The closure is that the child cannot
 * start an agent process at all: `pi`, `node`, `npx`, `bun` and every
 * shell are absent from S3 and every assignment is refused. As a belt,
 * this module snapshots the flag and the roots once, in
 * `registerDistillChildGuard`, so clearing `process.env` later changes
 * nothing.
 *
 * S6. **Background and scheduling.** `Statement.background` is refused at
 * the AST, and `at`, `batch`, `crontab`, `setsid`, `nohup`, `disown`,
 * `systemd-run` and `systemctl` are absent from S3.
 *
 * S7. **Refusal copy.** The reason the model reads names the allowed
 * shape and appends the specific rule that refused the call.
 *
 * ## What a determined child can still do (residual)
 *
 * R1. Read anything the owner can — `read`, `grep`, `find`, `ls`,
 * `cat` and `rg` are unfenced. Whatever it reads it can put in an op,
 * and `napkin land` will commit it; that commit is the one egress the
 * distill needs. The LLM provider also sees whatever the child reads, as
 * it already sees the transcript.
 * R2. Write any content into the ops file and the conflict resolutions
 * (for the notes chats start with only what is checked there), and in
 * worktree mode into the tree. Content integrity is
 * #122's gate, not this fence.
 * R3. Run what an allowed binary runs on its own. In ops mode that is
 * `napkin land` (which writes the vault by design): napkin's own path
 * containment is trusted, with the `..`/label refusal as a belt. The
 * child cannot write `.git` or `~/.gitconfig`, so it cannot add a hook
 * or a merge driver; in worktree mode it can still trigger an existing
 * one through the commit, merge and push shapes S4b allows.
 * R4. Exploit unbash-versus-bash grammar divergence, bounded by failing
 * closed on any unparsed or unknown node.
 * R5. Race a symlink (TOCTOU): checks run at call time and no allowed
 * command creates a symlink, but a tracked symlink that arrives from
 * origin through merge is judged at the next write.
 * R6. The codemode nested-call proof runs only on pi 1.6.1 (TM5).
 *
 * A kernel guarantee needs a real sandbox (bubblewrap or landlock around
 * the wrapper's `pi`, read-only outside W and pi's session dir, a new PID
 * namespace, network limited to the LLM endpoint and the vault's origin).
 * That is a follow-up issue, not this module's bar.
 *
 * ## Why `codemode` is allowed while the tools it can call are not
 *
 * In a codemode harness the model's only top-level tools ARE `codemode`
 * and `tool_search`, so refusing `codemode` would leave a distill child
 * with nothing it could do. And it is not a way around the fence: pi runs
 * calls a script makes through the same tool pipeline, emitting
 * `tool_call` with `parentToolCallId` set, and a `block` there returns an
 * immediate error result instead of executing
 * (`AgentSession._executeNestedToolCall` -> `runToolCall` ->
 * `beforeToolCall`; `prepareToolCall` in `@earendil-works/pi-agent-core`).
 * `distill-child-fence.test.ts` drives those events in pi's real shape.
 *
 * `tool_search` (#194) is the harness's other top-level tool, and the child
 * calls it before `kb_search`/`kb_read`. It only loads deferred schemas:
 * the tool it surfaces is called through the pipeline above, so the fence
 * judges it there — `Agent` and an MCP tool stay refused as direct calls
 * and as nested ones.
 *
 * ## Parser note (fold round 2)
 *
 * The hand-rolled splitter this module used to carry (shell segments,
 * redirection stripping, a wrapper table, a nested-shell recursion) is
 * gone: it read heredoc bodies as commands and never saw the command word
 * behind a launcher. Parsing is unbash's AST, walked with
 * @cad0p/unbash-walker's `extractAllCommandsFromAST`,
 * `walk`/`cwdTracker` (plus `pushd`, which the built-in tracker leaves
 * out) and `isStaticallyResolvable`. Any parse error or unknown node fails
 * closed.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  type CommandRef,
  cwdTracker,
  type EnvState,
  envTracker,
  extractAllCommandsFromAST,
  formatCommand,
  getBasename,
  isStaticallyResolvable,
  type Tracker,
  walk,
} from "@cad0p/unbash-walker";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  Command,
  Node,
  Pipeline,
  Redirect,
  Script,
  Statement,
} from "unbash";
import { parse } from "unbash";
import {
  keptNoteProblems,
  withoutQuotes,
  writesKeptNote,
} from "../../shared/distill/folder-note-ops.ts";
import {
  afterOps,
  mainOps,
  sizeOf,
  tooLong,
} from "../../shared/distill/waiting.ts";
import { NAPKIN_TYPED_CUSTOM_TYPE } from "../shared/custom-types.ts";
import { keptNotes } from "../shared/folder-notes.ts";
import {
  isAgentFile,
  MAIN_NOTE,
  TITLE_REASON,
  titleHoldsSecret,
} from "../steering/note-rules.ts";
import { askFor, bothIn, type Change } from "./main-note-waits.ts";

/**
 * Reason attached to every refusal. Kept as one sentence because pi shows
 * it in the tool result the model reads: it must say why the call is
 * refused (the conversation belongs to another session) and what remains
 * allowed (the shape S1-S4 permit). Every refusal appends its own rule.
 */
export const DISTILL_CHILD_BLOCK_REASON =
  "distill child: this conversation belongs to another live session; look with read/grep/find/ls, write only inside this run's scratch directory (the ops file and conflict resolutions), and in bash run only napkin (its read subcommands and `napkin land`: no other executable runs in a distill run)";

/**
 * The same sentence for the legacy worktree mode (Q10's one-release
 * fallback), where the child still writes its notes into W with write and
 * edit instead of returning an ops file.
 */
export const DISTILL_CHILD_WORKTREE_BLOCK_REASON =
  "distill child: this conversation belongs to another live session; look with read/grep/find/ls, write and edit only inside the distill worktree, and in bash run only napkin, `git -C <worktree>` and read-only tools";

/** Env flag the wrapper/JS side sets on every distill spawn. */
export const DISTILL_NO_RECURSE_ENV = "NAPKIN_DISTILL_NO_RECURSE";
/** Absolute path to the per-distill worktree (set by the wrapper at spawn). */
export const DISTILL_CHILD_WORKTREE_ENV = "NAPKIN_DISTILL_WORKTREE";
/**
 * Absolute path to the run's scratch directory (r3, Q7 (c)). Naming it
 * selects OPS mode: the child writes its ops file and conflict
 * resolutions there and nothing else, the vault changes only through
 * `napkin land`, and git is read-only everywhere.
 */
export const DISTILL_CHILD_SCRATCH_ENV = "NAPKIN_DISTILL_SCRATCH";
/** Absolute path to the main vault (set by the wrapper at spawn). */
export const DISTILL_CHILD_VAULT_ENV = "NAPKIN_DISTILL_VAULT";
/** The vault's default branch: `<D>` in S4's push/fetch/checkout shapes. */
export const DISTILL_DEFAULT_BRANCH_ENV = "NAPKIN_DISTILL_DEFAULT_BRANCH";
/** The distill branch: `<B>` in S4's vault-zone fast-forward merge. */
export const DISTILL_BRANCH_ENV = "NAPKIN_DISTILL_BRANCH";
/**
 * The boundary entry the wrapper pinned for this run (Q6 (e)). The landed
 * commit's `Distill-Through:` trailer advances the next run's boundary, so
 * the value is the wrapper's, never the model's.
 */
export const DISTILL_THROUGH_ENV = "NAPKIN_DISTILL_THROUGH";
/**
 * The run id the wrapper pinned (#176). It names the `Distill-Run`
 * trailer the wrapper looks for to tell a landed run from one that still
 * needs its final land, so a land under another id would be landed twice.
 */
export const DISTILL_RUN_ENV = "NAPKIN_DISTILL_RUN";
/**
 * The session label the wrapper pinned (#179 round-2 R1). Commit (a)'s
 * subject names it, and a carry-only land has no trailer, so the wrapper
 * recognises this run's carry by the label: a land under another label
 * (or napkin's default) would be misread.
 */
export const DISTILL_LABEL_ENV = "NAPKIN_DISTILL_LABEL";
/** The wrapper's error dir; the refusal witness lands here when it is set. */
export const DISTILL_ERROR_DIR_ENV = "NAPKIN_DISTILL_ERROR_DIR";

/** File the refusal witness appends to inside NAPKIN_DISTILL_ERROR_DIR. */
export const DISTILL_CHILD_REFUSALS_FILE = "child-refusals.log";

/**
 * Which pipeline the child was spawned for. `ops` is r3 (Q1 a', Q2, Q7 c):
 * the child returns note ops and `napkin land` is the only writer.
 * `worktree` is the shipped agent pipeline, kept for one release as Q10's
 * fallback.
 */
export type DistillChildMode = "ops" | "worktree";

/**
 * The roots and refs one distill child is fenced to. `writableRoot` (W) is
 * the run's scratch directory in ops mode, the distill worktree in
 * worktree mode and the vault in tmpdir mode. `vaultRoot` names the vault,
 * which is read-only in both modes — in ops mode because `napkin land` is
 * the only writer, in worktree mode because that is what the prompt asks.
 * Everything is optional so "the wrapper named nothing" fails closed
 * instead of throwing.
 */
export interface DistillChildFence {
  readonly mode: DistillChildMode;
  readonly writableRoot?: string;
  readonly vaultRoot?: string;
  readonly defaultBranch?: string;
  readonly branch?: string;
  /** The boundary entry the wrapper pinned for Q6 (e)'s trailer. */
  readonly throughEntryId?: string;
  /** The run id the wrapper pinned for the `Distill-Run` trailer (#176). */
  readonly runId?: string;
  /** The session label the wrapper pinned for commit (a)'s subject. */
  readonly label?: string;
  /** Why the named writable root is unusable; every write then fails closed. */
  readonly writableRootRefusal?: string;
}

/** The fence's mode, or the stricter one when a caller names none. */
export function distillChildModeOf(fence: DistillChildFence): DistillChildMode {
  return fence.mode === "worktree" ? "worktree" : "ops";
}

/** Frozen view of the spawn environment, taken once at registration. */
export interface DistillChildSnapshot {
  readonly isChild: boolean;
  readonly fence: DistillChildFence;
  readonly errorDir?: string;
}

/**
 * The outcome of judging one call. `rule` is undefined when the call is
 * allowed; otherwise `reason` is the text the model reads and `subject`
 * is the command or path the witness line records.
 */
export interface DistillChildDecision {
  readonly rule?: string;
  readonly reason?: string;
  readonly subject?: string;
}

/** True when the process was spawned as a distill child. */
export function isDistillChild(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DISTILL_NO_RECURSE_ENV];
  return typeof value === "string" && value.length > 0;
}

/**
 * The fence the spawn environment names, and with it the mode. The
 * wrapper selects by what it creates: a scratch directory is r3 (ops
 * mode), and W is that directory; otherwise a worktree, or the vault in
 * tmpdir mode, is the legacy writer. Nothing named means no writable root,
 * so every write is refused.
 */
export function resolveDistillChildFence(
  env: NodeJS.ProcessEnv = process.env,
): DistillChildFence {
  const scratch = env[DISTILL_CHILD_SCRATCH_ENV];
  const worktree = env[DISTILL_CHILD_WORKTREE_ENV];
  const vault = env[DISTILL_CHILD_VAULT_ENV];
  const nonEmpty = (value: string | undefined): string | undefined =>
    value && value.length > 0 ? value : undefined;
  const resolvedScratch =
    scratch && scratch.length > 0 ? path.resolve(scratch) : undefined;
  const resolvedWorktree =
    worktree && worktree.length > 0 ? path.resolve(worktree) : undefined;
  const resolvedVault =
    vault && vault.length > 0 ? path.resolve(vault) : undefined;
  if (scratch !== undefined) {
    // A defined-but-empty value is a wrapper bug, not "legacy mode": ops mode
    // is selected by the variable being present at all, and an empty path
    // leaves no writable root (round-3 FN2). A scratch that nests with the
    // vault is refused too: #175 autocommits the main checkout, so a scratch
    // under the vault would turn a direct write into a landed note (D2).
    let refusal: string | undefined;
    if (resolvedScratch === undefined) {
      refusal =
        "NAPKIN_DISTILL_SCRATCH is empty, so this run has no scratch directory";
    } else if (resolvedVault !== undefined) {
      const scratchReal = realpathDeepestAncestor(resolvedScratch);
      const vaultReal = realpathDeepestAncestor(resolvedVault);
      if (
        isWithin(scratchReal, vaultReal) ||
        isWithin(vaultReal, scratchReal)
      ) {
        refusal =
          "the scratch directory and the vault nest inside each other, so a write would reach a note";
      }
    }
    return {
      mode: "ops",
      writableRoot: refusal === undefined ? resolvedScratch : undefined,
      writableRootRefusal: refusal,
      vaultRoot: resolvedVault,
      defaultBranch: nonEmpty(env[DISTILL_DEFAULT_BRANCH_ENV]),
      branch: nonEmpty(env[DISTILL_BRANCH_ENV]),
      throughEntryId: nonEmpty(env[DISTILL_THROUGH_ENV]),
      runId: nonEmpty(env[DISTILL_RUN_ENV]),
      label: nonEmpty(env[DISTILL_LABEL_ENV]),
    };
  }
  return {
    mode: "worktree",
    writableRoot: resolvedWorktree ?? resolvedVault,
    vaultRoot: resolvedWorktree === undefined ? undefined : resolvedVault,
    defaultBranch: nonEmpty(env[DISTILL_DEFAULT_BRANCH_ENV]),
    branch: nonEmpty(env[DISTILL_BRANCH_ENV]),
    throughEntryId: nonEmpty(env[DISTILL_THROUGH_ENV]),
  };
}

/** Freeze the flag, the fence and the witness dir (S5's belt). */
export function snapshotDistillChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): DistillChildSnapshot {
  return {
    isChild: isDistillChild(env),
    fence: resolveDistillChildFence(env),
    errorDir: env[DISTILL_ERROR_DIR_ENV] ?? undefined,
  };
}

/**
 * Tools the child may call by name: pi's read-only tools, the two fenced
 * writers, `bash` (S3/S4), `codemode` — the harness in which it is the
 * model's only top-level tool — and `tool_search`, which is the harness's
 * other one and only loads deferred tool schemas (#194): every tool it
 * surfaces is judged by THIS set at call time, so it cannot widen it.
 * Nested calls a codemode script makes arrive as their own `tool_call`
 * events and are judged by the same set, so `Agent`, `SendMessage`,
 * `timer`, `heartbeat`, `navigate_tree` and MCP tools stay refused
 * whether the model calls them directly or through a script.
 */
const ALLOWED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "write",
  "edit",
  "bash",
  "codemode",
  "tool_search",
]);

/**
 * The napkin-context tools, which only read the vault. Enumerated by exact
 * name, not by prefix: a future `napkin_*` or `kb_*` tool that writes
 * would otherwise be allowed without touching this fence (#179 review A4).
 */
const ALLOWED_VAULT_READ_TOOLS: ReadonlySet<string> = new Set([
  "kb_search",
  "kb_read",
  "kb_outline",
]);

/**
 * `napkin` subcommands that only read the vault. Allowed in BOTH modes:
 * ops mode is where the r3 child lives, and it must not write the vault
 * through the CLI either (Q7's precondition is that `napkin land` is the
 * only writer).
 */
const NAPKIN_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "overview",
  "search",
  "read",
  "outline",
  "template",
  "vault",
]);

/**
 * Read subcommands whose SECOND token selects a verb, and the verbs that
 * only read. `napkin template` is a namespace: `list` and `read` print a
 * template, and `insert` writes the note named by --file (napkin's
 * insertTemplate appends to it). Judging the first token alone let a
 * writer through under a read name (round-3 RT1/D1/FN1).
 */
const NAPKIN_READ_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
  template: new Set(["list", "read"]),
};

/**
 * Ops-mode namespaces: subcommands that read only in some forms and write
 * in every other one (#183). `file` is read-only as a whole in napkin
 * 0.14.0-20261205.0 (info, list, folder, folders, outline, wordcount; no
 * flag on those six writes), and `daily` reads only through `path` and
 * `read` — `today` creates today's note, `append` and `prepend` write
 * it. Read in OPS MODE ONLY, so the legacy worktree pipeline keeps the
 * whole namespace it had and is not narrowed here.
 */
const NAPKIN_OPS_READ_VERBS: Readonly<Record<string, ReadonlySet<string>>> = {
  file: new Set(["info", "list", "folder", "folders", "outline", "wordcount"]),
  daily: new Set(["path", "read"]),
};

/** The one `napkin` subcommand that may change the vault in ops mode. */
const NAPKIN_LAND_SUBCOMMAND = "land";

/**
 * Land options that name a path: each must resolve inside W, so the child
 * cannot point the landing at an ops file somebody else wrote. Every
 * other option is a label or a switch and is checked by shape below.
 */
const NAPKIN_LAND_PATH_OPTIONS: ReadonlySet<string> = new Set([
  "--ops",
  "--scratch",
]);

/** Land options whose value is a label (run id, entry id, summary, ref). */
const NAPKIN_LAND_LABEL_OPTIONS: ReadonlySet<string> = new Set([
  "--run",
  "--through",
  "--summary",
  "--label",
]);

/** Land switches that take no value. */
const NAPKIN_LAND_SWITCHES: ReadonlySet<string> = new Set([
  "--continue",
  "--status",
  "--json",
  "--quiet",
  "-q",
  "--help",
  "-h",
]);

/**
 * Every option the fence lets through to `napkin land`, for the contract
 * test (#176 item 5): each must appear in `napkin land --help` or in
 * napkin's global options, so a flag renamed in napkin fails CI here
 * instead of failing a run.
 */
export const NAPKIN_LAND_ALLOWED_OPTIONS: readonly string[] = [
  ...NAPKIN_LAND_PATH_OPTIONS,
  ...NAPKIN_LAND_LABEL_OPTIONS,
  ...NAPKIN_LAND_SWITCHES,
  "--explain",
];

/** The progressive-disclosure topics land's own help accepts. */
const NAPKIN_LAND_HELP_TOPIC = /^[a-z][a-z-]{0,31}$/;

/**
 * `napkin` subcommands the legacy worktree prompt uses or the fence keeps
 * open. Only reachable in worktree mode: in ops mode the writers below are
 * refused, because a resumed child that can `napkin append` bypasses
 * `napkin land` and the CAS push that makes landing safe.
 */
const NAPKIN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "overview",
  "search",
  "read",
  "outline",
  "create",
  "append",
  "prepend",
  "move",
  "rename",
  "delete",
  "file",
  "daily",
  "tag",
  "property",
  "task",
  "link",
  "template",
  "vault",
]);

/**
 * `napkin` subcommands refused even though a sibling spelling is allowed.
 * The allow-sets above already exclude them; the list exists so the refusal
 * says why (they rewrite the vault's own state or open a second vault).
 * Checked at the SUBCOMMAND position only: `napkin search update` searches
 * for the word "update" and is not a write (round-3 FN3).
 */
const NAPKIN_REFUSED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "update",
  "init",
  "graph",
  "config",
  "base",
  "canvas",
  "bookmark",
]);

/**
 * The one flag that opens a vault. In ops mode it is refused everywhere it
 * appears EXCEPT when its value canonicalises to the vault this run was
 * spawned for (#194); worktree mode refuses it outright: see
 * `napkinOwnVaultFlags`.
 */
const NAPKIN_VAULT_FLAG = "--vault";

/** The help flags: napkin prints usage for them and writes nothing. */
const NAPKIN_HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);

/** Read-only text tools: allowed with the option rules patched below. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "ls",
  "grep",
  "rg",
  "find",
  "sort",
  "uniq",
  "diff",
  "stat",
  "file",
  "date",
  "pwd",
  "echo",
  "printf",
  "test",
  "true",
  "basename",
  "dirname",
  "realpath",
  "jq",
  "tr",
  "cut",
]);

/**
 * Per-binary option rules closing the flags that execute or write. The
 * binary allow-list is the primary fence; these are the per-command option
 * allow-lists S3 asks for, spelled as the refusals that matter: no other
 * allowed binary here writes except through a redirection, which S2
 * fences.
 */
const READ_ONLY_TOOL_OPTION_RULES: Readonly<
  Record<string, (arg: string) => string | undefined>
> = {
  find: (arg) => {
    if (/^-(exec|execdir|ok|okdir|delete|fls)(=|$)/.test(arg)) {
      return "`find " + arg + "` runs or deletes";
    }
    if (/^-(fprint|fprintf)/.test(arg)) {
      return "`find " + arg + "` writes a file";
    }
    return undefined;
  },
  rg: (arg) =>
    /^--pre(=|$)|^--pre-glob(=|$)/.test(arg)
      ? "`rg " + arg + "` executes a program per file"
      : undefined,
  sort: (arg) => {
    // Bundled short flags count: -no and -Ro write a named file too.
    if (/^-[^-]*o/.test(arg)) return "`sort -o` writes a file";
    if (/^--output(=|$)/.test(arg)) return "`sort --output` writes a file";
    if (/^--compress-program(=|$)/.test(arg)) {
      return "`sort --compress-program` executes a program";
    }
    if (
      arg === "-T" ||
      /^-[^-]*T/.test(arg) ||
      /^--temporary-directory(=|$)/.test(arg)
    ) {
      return "`sort -T` writes its temporary files outside the fence";
    }
    return undefined;
  },
  file: (arg) => {
    // file -C -m <path> compiles a magic file to <path>.mgc.
    if (/^(?:-[a-zA-Z]*C[a-zA-Z]*|--compile)$/.test(arg) || arg === "-C") {
      return "`file -C` writes a compiled magic file";
    }
    return undefined;
  },
  date: (arg) =>
    /^-[^-]*s/.test(arg) || /^--set(=|$)/.test(arg)
      ? "`date --set` changes the system clock"
      : undefined,
};

/** File commands, and the flags each may carry. */
const FILE_COMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  mkdir: new Set(["-p", "--parents", "-v", "--verbose", "-m", "--mode"]),
  touch: new Set([
    "-a",
    "-c",
    "-m",
    "-h",
    "-r",
    "-d",
    "-t",
    "-f",
    "--no-create",
    "--no-dereference",
  ]),
  cp: new Set([
    "-f",
    "-n",
    "-i",
    "-v",
    "-p",
    "-R",
    "-r",
    "-a",
    "-u",
    "-L",
    "-P",
  ]),
  mv: new Set(["-f", "-n", "-i", "-v", "-u", "-T"]),
  rm: new Set(["-r", "-R", "-f", "-i", "-v", "-d", "--recursive", "--force"]),
};

/** File-command flags that create a link instead of a copy or a move. */
const FILE_COMMAND_REFUSED_FLAGS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  cp: new Set(["-s", "-l", "--link", "--symbolic-link"]),
  mv: new Set(["-s", "-l", "--link", "--symbolic-link"]),
};

/** git subcommands that only read a repository. */
const GIT_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "merge-base",
  "cat-file",
]);

/** git subcommands refused in every zone: they move refs or run commands. */
const GIT_REFUSED_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "stash",
  "update-ref",
  "symbolic-ref",
  "tag",
  "config",
  "worktree",
  "gc",
  "prune",
  "notes",
  "replace",
  "clean",
  "cherry-pick",
  "am",
  "rebase",
  "commit-tree",
  "pull",
  "filter-branch",
  "fast-import",
]);

/** git options refused wherever they appear: they write or execute. */
const GIT_REFUSED_OPTIONS: readonly RegExp[] = [
  /^--output(=|$)/,
  /^--ext-diff$/,
  /^--upload-pack(=|$)/,
  /^--receive-pack(=|$)/,
  /^--exec(=|$)/,
  /^--git-dir(=|$)/,
  /^--work-tree(=|$)/,
  /^--exec-path(=|$)/,
  /^--config-env(=|$)/,
  /^--namespace(=|$)/,
];

/** Allowed `git add` flags. */
const GIT_ADD_FLAGS: ReadonlySet<string> = new Set([
  "-A",
  "-a",
  "-u",
  "-N",
  "-f",
  "-n",
  "-v",
  "--all",
  "--update",
  "--intent-to-add",
  "--force",
  "--dry-run",
  "--verbose",
  "--renormalize",
  "--ignore-removal",
  "--no-all",
]);

/** Allowed `git commit` flags. */
const GIT_COMMIT_FLAGS: ReadonlySet<string> = new Set([
  "-m",
  "--message",
  "-q",
  "--quiet",
  "--no-edit",
]);

/** Allowed `git merge` flags. */
const GIT_MERGE_FLAGS: ReadonlySet<string> = new Set([
  "--no-edit",
  "--ff-only",
  "--abort",
  "--continue",
  "-q",
  "--quiet",
]);

/** Allowed `git reset` flags. `--hard` is not one of them. */
const GIT_RESET_FLAGS: ReadonlySet<string> = new Set([
  "--mixed",
  "--soft",
  "-q",
]);

/** Non-regular targets a write may name without leaving W. */
const SAFE_REDIRECT_TARGETS: ReadonlySet<string> = new Set(["/dev/null"]);

/** Unicode spaces pi normalises before resolving a tool path. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The walker's cwd tracker plus `pushd`, which the built-in leaves out of
 * scope. Without the alias a `pushd /elsewhere` would leave the tracked
 * cwd stale, and a bare `git` after it would be judged in the wrong
 * directory — a fail-open the allow-list must not carry. `git -C` is
 * deliberately NOT in this tracker: S4 resolves `-C` itself, once.
 */
const DISTILL_CWD_TRACKER: Tracker<string> = {
  ...cwdTracker,
  modifiers: {
    cd: cwdTracker.modifiers.cd,
    pushd: cwdTracker.modifiers.cd,
  },
};

/** True when a tool name is allowed by S1. */
export function isDistillChildToolAllowed(toolName: string): boolean {
  if (ALLOWED_TOOL_NAMES.has(toolName)) return true;
  return ALLOWED_VAULT_READ_TOOLS.has(toolName);
}

/**
 * Resolve a tool path exactly the way pi's `resolveToCwd` does (pi
 * 1.6.1's `core/tools/path-utils.ts` delegates to `resolvePath` in
 * `utils/paths.ts`): normalise unicode spaces, strip a leading `@`,
 * expand `~`, then resolve against the session cwd. Mirrored rather than
 * imported because the helper is not exported from pi's package index.
 */
export function resolveToCwdLikePi(
  raw: string,
  cwd: string,
  home: string = os.homedir(),
): string {
  let resolved = raw.replace(UNICODE_SPACES, " ");
  if (resolved.startsWith("@")) resolved = resolved.slice(1);
  if (resolved === "~") resolved = home;
  else if (resolved.startsWith("~/")) {
    resolved = path.join(home, resolved.slice(2));
  }
  return path.isAbsolute(resolved)
    ? path.resolve(resolved)
    : path.resolve(cwd, resolved);
}

/**
 * Realpath of the deepest ancestor that exists, with the missing tail
 * appended. A path that does not exist yet is judged by where it WOULD
 * land, so a write cannot escape through a symlinked parent (RT4's
 * symlink half) and a not-yet-created note is not refused for being new.
 */
export function realpathDeepestAncestor(target: string, depth = 0): string {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length === 0
        ? real
        : path.join(real, ...missing.reverse());
    } catch {
      // Not there yet. A dangling symlink still has a target, so judge the
      // write by where it points instead of by its lexical parent
      // (round-3 FN4: realpathSync throws on a dangling link).
      if (depth < 40) {
        try {
          if (fs.lstatSync(current).isSymbolicLink()) {
            const link = fs.readlinkSync(current);
            const resolved = path.isAbsolute(link)
              ? link
              : path.resolve(path.dirname(current), link);
            return realpathDeepestAncestor(
              path.join(resolved, ...missing.slice().reverse()),
              depth + 1,
            );
          }
        } catch {
          // Missing, or a link whose target is missing too: keep walking up.
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return target;
    missing.push(path.basename(current));
    current = parent;
  }
}

/** True when `candidate` is `root` or below it. Both must be absolute. */
function isWithin(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

/** The fence with every root canonicalised once per call. */
interface FenceContext {
  readonly mode: DistillChildMode;
  readonly writableRoot?: string;
  readonly writableRootReal?: string;
  readonly vaultRootReal?: string;
  readonly defaultBranch?: string;
  readonly branch?: string;
  readonly throughEntryId?: string;
  readonly runId?: string;
  readonly label?: string;
  readonly writableRootRefusal?: string;
}

function toContext(fence: DistillChildFence): FenceContext {
  return {
    mode: distillChildModeOf(fence),
    writableRoot: fence.writableRoot,
    writableRootReal:
      fence.writableRoot === undefined
        ? undefined
        : realpathDeepestAncestor(fence.writableRoot),
    vaultRootReal:
      fence.vaultRoot === undefined
        ? undefined
        : realpathDeepestAncestor(fence.vaultRoot),
    defaultBranch: fence.defaultBranch,
    branch: fence.branch,
    throughEntryId: fence.throughEntryId,
    runId: fence.runId,
    label: fence.label,
    writableRootRefusal: fence.writableRootRefusal,
  };
}

/** True when the canonical path carries a `.git` segment (S2 exclusion). */
function hasGitSegment(canonical: string): boolean {
  return canonical.split(path.sep).includes(".git");
}

/** True when the canonical path sits under `<root>/.napkin/distill`. */
function isNapkinDistillPath(canonical: string, root: string): boolean {
  return isWithin(canonical, path.join(root, ".napkin", "distill"));
}

/**
 * NAPKIN.md, AGENTS.md and CLAUDE.md in the pipelines without `napkin land`: nothing there checks whose words a change
 * rests on, or shows it to the person.
 */
function agentFileReason(name: string): string {
  return name + " gives agents their orders, and this run doesn't change it";
}

const OPS_FILE = "ops.json";

/** The two kinds of file a run in ops mode writes. The rest of the scratch directory is napkin's: it trusts what it left there. */
function isRunsOwnFile(canonical: string, root: string): boolean {
  if (canonical === path.join(root, OPS_FILE)) return true;
  return (
    isWithin(canonical, path.join(root, "land", "conflicts")) &&
    canonical.toLowerCase().endsWith(".resolved")
  );
}

/**
 * Where `napkin land` may be sent: in ops mode only to the ops file the write tool checked, and to the run's own directory.
 * Word for word, as the prompt gives it: what a relative path means depends on which `cd` before it really ran.
 */
function landPathReason(
  flag: string,
  raw: string,
  cwd: string,
  context: FenceContext,
): string | undefined {
  const root = context.writableRoot;
  if (context.mode !== "ops" || root === undefined)
    return writablePathReason(raw, cwd, context);
  // napkin prints the command that goes on after a conflict with the real path.
  const wanted = [root, context.writableRootReal ?? root].map((one) =>
    flag === "--ops" ? path.join(one, OPS_FILE) : one,
  );
  return wanted.includes(raw) ? undefined : raw + " is not " + wanted[0];
}

/**
 * S2: may the child write `raw`? Returns the refusal rule, or undefined
 * when the target is inside W and not in an excluded corner.
 */
function writablePathReason(
  raw: string,
  cwd: string,
  context: FenceContext,
): string | undefined {
  if (raw.length === 0) return "an empty path cannot be checked";
  const root = context.writableRootReal;
  if (context.writableRootRefusal !== undefined) {
    return context.writableRootRefusal;
  }
  if (root === undefined) {
    return "no distill scratch directory was named, so no path is writable";
  }
  const canonical = realpathDeepestAncestor(resolveToCwdLikePi(raw, cwd));
  if (!isWithin(canonical, root)) {
    const where =
      context.mode === "ops"
        ? "this run's scratch directory " + root
        : "the distill worktree " + root;
    const instead =
      context.vaultRootReal !== undefined &&
      isWithin(canonical, context.vaultRootReal)
        ? "; the vault changes only through `napkin land`"
        : "";
    return raw + " is outside " + where + instead;
  }
  if (hasGitSegment(canonical)) {
    return raw + " is inside a .git directory, which is code execution";
  }
  if (isNapkinDistillPath(canonical, root)) {
    return raw + " is inside .napkin/distill, which holds the napkin shim";
  }
  if (context.mode === "ops" && !isRunsOwnFile(canonical, root)) {
    return (
      raw +
      " is neither " +
      path.join(root, OPS_FILE) +
      " nor a <path>.resolved in " +
      path.join(root, "land", "conflicts")
    );
  }
  if (
    context.mode === "worktree" &&
    [raw, canonical].some((one) => isAgentFile(one))
  ) {
    return agentFileReason(raw);
  }
  return undefined;
}

/** S2 for one redirection: only the write operators name a write target. */
function redirectReason(
  redirect: Redirect,
  cwd: string,
  context: FenceContext,
): string | undefined {
  const operator = redirect.operator;
  const target = redirect.target;
  if (target === undefined) return undefined;
  if (operator === "<<<" || operator === "<<" || operator === "<<-") {
    // The shell runs what a `$` or a backtick in the body names, unless the delimiter is quoted.
    if (context.mode === "ops")
      return operator + " feeds a command, and none here reads";
    const runs =
      operator === "<<<"
        ? !isStaticallyResolvable(target)
        : redirect.heredocQuoted !== true &&
          /[$`]/.test(redirect.content ?? "$");
    return runs
      ? operator + " has an expansion the fence cannot resolve; quote it"
      : undefined;
  }
  if (operator === ">&" || operator === "<&") {
    // `2>&1` duplicates a descriptor; anything else names a file.
    if (/^[0-9]+$/.test(target.value)) return undefined;
    return operator + " " + target.text + " does not name a file descriptor";
  }
  if (!isStaticallyResolvable(target)) {
    return (
      operator +
      " " +
      target.text +
      " has an expansion the fence cannot resolve"
    );
  }
  if (operator === "<") return undefined;
  if (SAFE_REDIRECT_TARGETS.has(target.value)) return undefined;
  // What lands there is some command's output, so nobody could check it.
  if (context.mode === "ops")
    return operator + " writes a file; use the write tool for the ops file";
  const reason = writablePathReason(target.value, cwd, context);
  return reason === undefined ? undefined : operator + " " + reason;
}

/** An argument the shell replaces with file names: a `*`, `?` or `[` outside quotes. */
function globWord(command: Command): string | undefined {
  return command.suffix.find((word) =>
    /[*?[]/.test(word.text.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/gs, "")),
  )?.text;
}

/** The word values of a command, in argument order. */
function argumentValues(command: Command): string[] {
  return command.suffix.map((word) => word.value);
}

/**
 * S3 grammar: everything the parser produced must be a Command, or a
 * Pipeline / AndOr over Commands (a Pipeline may itself be an AndOr
 * member), in the foreground, with no assignment, no expansion in a
 * command word or argument, and no statement-level redirection. Anything
 * else fails closed.
 */
function grammarReason(script: Script): string | undefined {
  for (const statement of script.commands) {
    const reason = statementGrammarReason(statement);
    if (reason) return reason;
  }
  return undefined;
}

function statementGrammarReason(statement: Statement): string | undefined {
  if (statement.background === true) {
    return "background jobs (`&`) are not allowed";
  }
  if (statement.redirects.length > 0) {
    return "redirections on a compound statement are not allowed";
  }
  return nodeGrammarReason(statement.command);
}

function nodeGrammarReason(node: Node): string | undefined {
  switch (node.type) {
    case "Command":
      return commandGrammarReason(node);
    case "Pipeline":
      return pipelineGrammarReason(node);
    case "AndOr": {
      for (const member of node.commands) {
        const reason = andOrMemberGrammarReason(member);
        if (reason) return reason;
      }
      return undefined;
    }
    default:
      return (
        node.type +
        " is outside the allowed grammar (only commands, pipelines and && / || / ; are)"
      );
  }
}

/**
 * S3: one `&&` / `||` member. A Pipeline is judged by the SAME rules it
 * gets on its own (#180) — `time`, `!`, `|&` and non-command peers stay
 * refused — and every command in it still goes through `commandReason`
 * (`extractAllCommandsFromAST` descends into Pipeline children of an
 * AndOr), so this widens the connector shape, never the allow-list.
 */
function andOrMemberGrammarReason(member: Node): string | undefined {
  if (member.type === "Command") return commandGrammarReason(member);
  if (member.type === "Pipeline") return pipelineGrammarReason(member);
  return member.type + " inside && / || is outside the allowed grammar";
}

/** S3: the Pipeline arm, shared by a bare pipeline and an AndOr member. */
function pipelineGrammarReason(node: Pipeline): string | undefined {
  if (node.time === true) return "`time` pipelines are not allowed";
  if (node.negated === true) return "`!` pipelines are not allowed";
  if (node.operators.some((operator) => operator === "|&")) {
    return "`|&` is not an allowed connector";
  }
  for (const peer of node.commands) {
    const reason =
      peer.type === "Command"
        ? commandGrammarReason(peer)
        : peer.type + " inside a pipeline is outside the allowed grammar";
    if (reason) return reason;
  }
  return undefined;
}

function commandGrammarReason(command: Command): string | undefined {
  if (command.prefix.length > 0) {
    return "`NAME=value` assignments are not allowed (they could clear the fence)";
  }
  if (command.name === undefined) {
    return "a command with no name is not allowed";
  }
  if (!isStaticallyResolvable(command.name)) {
    return (
      "the command word " +
      command.name.text +
      " has an expansion (${...}, a $-form or <(...)) the fence cannot resolve"
    );
  }
  for (const word of command.suffix) {
    if (!isStaticallyResolvable(word)) {
      return (
        "the argument " +
        word.text +
        " has an expansion (${...}, a $-form or <(...)) the fence cannot resolve"
      );
    }
  }
  return undefined;
}

/** The sentence the model reads, in the mode it is in (S7). */
function fenceSentence(mode: DistillChildMode): string {
  return mode === "worktree"
    ? DISTILL_CHILD_WORKTREE_BLOCK_REASON
    : DISTILL_CHILD_BLOCK_REASON;
}

/** Refusal helper: rule + the text the model reads + the witness subject. */
function refuse(
  rule: string,
  subject?: string,
  mode: DistillChildMode = "ops",
): DistillChildDecision {
  return { rule, reason: fenceSentence(mode) + " (" + rule + ")", subject };
}

const ALLOWED: DistillChildDecision = {};

/** S4 zone of a directory, decided by its realpath. */
type GitZone = "writable" | "vault" | "elsewhere";

function gitZoneOf(directory: string, context: FenceContext): GitZone {
  const canonical = realpathDeepestAncestor(directory);
  // The git worktree zone exists only in worktree mode — the wrapper named
  // a worktree distinct from the vault. Tmpdir mode has no git at all (the
  // vault may not even be a repository), so only the read-only set runs
  // there; writes are still fenced by S2, which uses W.
  if (
    context.writableRootReal !== undefined &&
    context.vaultRootReal !== undefined &&
    isWithin(canonical, context.writableRootReal)
  ) {
    return "writable";
  }
  if (
    context.vaultRootReal !== undefined &&
    isWithin(canonical, context.vaultRootReal)
  ) {
    return "vault";
  }
  return "elsewhere";
}

/** True when a value climbs out of its root lexically. */
function hasTraversal(value: string): boolean {
  return value.split(/[\\/]+/).some((segment) => segment === "..");
}

/**
 * Split a pathspec into its magic and its path. `:(exclude)`, `:!` and
 * `:^` only remove paths, so they cannot name a write target; anything
 * else is checked against W like any other operand.
 */
function parsePathspec(
  value: string,
): { path: string; excludesOnly: boolean } | undefined {
  if (value.startsWith(":(")) {
    const close = value.indexOf(")");
    if (close === -1) return undefined;
    const magic = value.slice(2, close).split(",");
    return {
      path: value.slice(close + 1),
      excludesOnly: magic.includes("exclude"),
    };
  }
  if (value.startsWith(":!") || value.startsWith(":^")) {
    return { path: value.slice(2), excludesOnly: true };
  }
  return { path: value, excludesOnly: false };
}

/** S4 for git path operands: each one must land inside W. */
function gitPathReason(
  value: string,
  directory: string,
  context: FenceContext,
): string | undefined {
  const parsed = parsePathspec(value);
  if (parsed === undefined) return "the pathspec " + value + " is malformed";
  if (parsed.excludesOnly || parsed.path.length === 0) return undefined;
  return writablePathReason(parsed.path, directory, context);
}

/** `<D>`: push, fetch and the vault-zone checkout need it (fail closed). */
function defaultBranchReason(context: FenceContext): string | undefined {
  return context.defaultBranch === undefined
    ? "NAPKIN_DISTILL_DEFAULT_BRANCH is unset, so the branch this would move is unknown"
    : undefined;
}

/** `<B>`: the vault-zone fast-forward needs it (fail closed). */
function branchReason(context: FenceContext): string | undefined {
  return context.branch === undefined
    ? "NAPKIN_DISTILL_BRANCH is unset, so the branch this would fast-forward is unknown"
    : undefined;
}

/** Drop an optional `-q`/`--quiet` from a git argument list. */
function withoutQuiet(args: readonly string[]): string[] {
  return args.filter((arg) => arg !== "-q" && arg !== "--quiet");
}

/**
 * S3a in ops mode: `napkin land` is the only writer, so its operands are
 * judged rather than its blurb. A leading --ops must land inside W (the
 * child's own scratch directory); the label options must look like a
 * label; the switches take no value. Anything else is refused by name.
 */
function napkinLandReason(
  args: readonly string[],
  cwd: string,
  context: FenceContext,
): string | undefined {
  // Drop the subcommand once, by position: a summary that happens to read
  // "land" must not be removed from the argument list (round-4 D3).
  const at = args.indexOf(NAPKIN_LAND_SUBCOMMAND);
  const rest = [...args.slice(0, at), ...args.slice(at + 1)];
  let helpTopic = false;
  let sawLabel = false;
  let labelNotRequired = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (helpTopic) {
      // The one bare word after --help is the topic (`--help conflicts`).
      helpTopic = false;
      if (NAPKIN_LAND_HELP_TOPIC.test(arg)) continue;
      return "`napkin land --help " + arg + "` is not a help topic";
    }
    if (arg === "--help" || arg === "-h") {
      helpTopic = true;
      labelNotRequired = true;
      continue;
    }
    if (NAPKIN_LAND_PATH_OPTIONS.has(arg)) {
      const value = rest[index + 1];
      if (value === undefined) return "`napkin land " + arg + "` with no path";
      const reason = landPathReason(arg, value, cwd, context);
      if (reason) return "`napkin land " + arg + "`: " + reason;
      index += 1;
      continue;
    }
    // Split on the FIRST "=" only: an inline value may contain "=" and
    // must not be truncated into a different path or label (round-4 D1).
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (NAPKIN_LAND_PATH_OPTIONS.has(flag)) {
      if (inline === undefined || inline.length === 0) {
        return "`napkin land " + flag + "=` with no path";
      }
      const reason = landPathReason(flag, inline, cwd, context);
      if (reason) return "`napkin land " + flag + "=`: " + reason;
      continue;
    }
    if (flag === "--explain") {
      const value = inline ?? rest[index + 1];
      if (value === undefined || !NAPKIN_LAND_HELP_TOPIC.test(value)) {
        return "`napkin land --explain " + String(value) + "` is not a topic";
      }
      if (inline === undefined) index += 1;
      labelNotRequired = true;
      continue;
    }
    if (flag === "--through") {
      // Q6 (e): this trailer advances the next run's boundary, so it must be
      // the wrapper's value (round-3 D4), never the model's.
      const value = inline ?? rest[index + 1];
      if (inline === undefined) index += 1;
      if (context.throughEntryId === undefined) {
        return "the wrapper named no boundary entry, so `--through` would forge one";
      }
      if (value !== context.throughEntryId) {
        return (
          "`napkin land --through " +
          String(value) +
          "` is not this run's boundary entry"
        );
      }
      continue;
    }
    if (flag === "--run" && context.runId !== undefined) {
      // #176: the wrapper finds a landed run by its Distill-Run trailer; a
      // land under another id would be missed and landed a second time.
      const value = inline ?? rest[index + 1];
      if (inline === undefined) index += 1;
      if (value !== context.runId) {
        return "`napkin land --run " + String(value) + "` is not this run's id";
      }
      continue;
    }
    if (flag === "--label" && context.label !== undefined) {
      // #179 round-2 R1: commit (a)'s subject names the label, and the
      // wrapper finds a carry-only land by it.
      const value = inline ?? rest[index + 1];
      if (inline === undefined) index += 1;
      if (value !== context.label) {
        return (
          "`napkin land --label " +
          String(value) +
          "` is not this run's label (pass --label " +
          context.label +
          ")"
        );
      }
      sawLabel = true;
      continue;
    }
    if (NAPKIN_LAND_LABEL_OPTIONS.has(flag)) {
      const value = inline ?? rest[index + 1];
      if (value === undefined || value.length === 0) {
        return "`napkin land " + flag + "` with no value";
      }
      if (inline === undefined) index += 1;
      // Without the value: a refusal is kept in the session.
      if (flag === "--summary" && titleHoldsSecret(value)) {
        return "`napkin land --summary`: " + TITLE_REASON;
      }
      const shape = landValueReason(flag, value);
      if (shape !== undefined) {
        return "`napkin land " + flag + " " + value + "`: " + shape;
      }
      continue;
    }
    if (NAPKIN_LAND_SWITCHES.has(arg)) {
      // --continue replays under the label the blocked land recorded.
      if (arg === "--status" || arg === "--continue") labelNotRequired = true;
      continue;
    }
    return "`napkin land " + arg + "` is not an allowed land option";
  }
  if (context.label !== undefined && !sawLabel && !labelNotRequired) {
    return (
      "`napkin land` without --label would commit under napkin's default label; pass --label " +
      context.label
    );
  }
  return undefined;
}

/**
 * The shape of one land option's value. Ids (`--run`, `--label`) carry no
 * path separator; a summary is free text.
 */
function landValueReason(flag: string, value: string): string | undefined {
  if (value.length === 0) return "the value is empty";
  if (/[\n\r\0]/.test(value)) return "the value contains a control character";
  if (flag === "--run" || flag === "--label") {
    if (path.isAbsolute(value)) return "the value is absolute";
    if (hasTraversal(value)) return "the value climbs out with '..'";
    if (value.startsWith("-")) return "the value starts with '-'";
    if (/[\\/]/.test(value)) return "an id carries no path separator";
    return undefined;
  }
  // --summary is free text.
  return value.startsWith("-") ? "the value starts with '-'" : undefined;
}

/**
 * A pure help call: bare `napkin --help` / `-h`, or a subcommand whose
 * ONLY argument is `--help` / `-h` (#180). Napkin prints the usage and
 * writes nothing, so a writer subcommand's name is not enough to refuse it.
 * Any other token alongside keeps every refusal below: `napkin daily
 * --help today` and `napkin --help daily` stay writer-shaped.
 */
function isNapkinHelpOnly(args: readonly string[]): boolean {
  if (args.length === 1) return NAPKIN_HELP_FLAGS.has(args[0]);
  return (
    args.length === 2 &&
    !args[0].startsWith("-") &&
    NAPKIN_HELP_FLAGS.has(args[1])
  );
}

/** S3a's writer sentence: the one thing an ops-mode CLI write is told. */
function napkinWriterReason(subject: string): string {
  return (
    subject +
    " writes the vault; in a distill run the only writer is `napkin land`"
  );
}

/**
 * S3a (#183): a namespaced read subcommand is allowed only with one of its
 * read verbs. Every other form keeps the writer reason, so the model is
 * told what still writes the vault and not only that its call was refused.
 */
function napkinOpsReadVerbReason(
  subcommand: string,
  verb: string | undefined,
  verbs: ReadonlySet<string>,
): string {
  const readOnly = [...verbs].join("/");
  if (verb === undefined) {
    return (
      "`napkin " +
      subcommand +
      "` names no read command; only " +
      readOnly +
      " read the vault (every other form writes it), and in a " +
      "distill run the only writer is `napkin land`"
    );
  }
  if (verb.startsWith("-")) {
    return (
      "`napkin " +
      subcommand +
      " " +
      verb +
      "`: name the read command (" +
      readOnly +
      ") before its flags; in a distill run the only writer is `napkin land`"
    );
  }
  return (
    "`napkin " +
    subcommand +
    " " +
    verb +
    "` writes the vault; only " +
    readOnly +
    " read it, and in a distill run the only writer is `napkin land`"
  );
}

/** S3: the sentence a `--vault` naming anything but this vault gets. */
function napkinOtherVaultReason(subject: string): string {
  return (
    "`napkin " +
    subject +
    "` opens another vault; a distill run reads the one it was spawned for"
  );
}

/**
 * True when a `--vault` value names THIS run's vault, and only then
 * (#194). The value is resolved the way the shell resolves it (`~`, then
 * the tracked cwd, via this module's `resolveToCwdLikePi`), so a
 * home-relative or relative spelling of the same vault passes;
 * `fs.realpathSync` follows a symlink that points AT this
 * vault and refuses everything else — another vault, a subdirectory of it,
 * a symlink out of it, and any missing or dangling path, because none of
 * those can name the vault the run was spawned for. A fence with no
 * `vaultRoot` has no vault to name (fail closed).
 */
function napkinNamesOwnVault(
  value: string | undefined,
  cwd: string,
  context: FenceContext,
): boolean {
  const vaultRootReal = context.vaultRootReal;
  if (value === undefined || value.length === 0) return false;
  if (vaultRootReal === undefined) return false;
  try {
    return fs.realpathSync(resolveToCwdLikePi(value, cwd)) === vaultRootReal;
  } catch {
    return false;
  }
}

/**
 * #194: `--vault <p>` / `--vault=<p>` is the one global flag that changes
 * which vault napkin acts on, so it stays refused wherever it appears —
 * except, in OPS mode, when `p` names the vault this run was spawned for.
 * The trial-week child passed the run's own vault 19 times (2026-12-07/08)
 * because the parent session's napkin calls carry it, so those occurrences
 * are stripped here, with their value, and every belt below judges the
 * command napkin would run against that vault. Any other value keeps
 * today's refusal: the flag cannot open a second vault.
 *
 * Worktree mode keeps main's outright refusal, so `--vault` is refused
 * there even for the run's own vault. In that mode napkin's write
 * subcommands ARE allowed and the wrapper's shim pins
 * `--vault <worktree>` by prepending it, while commander keeps the LAST
 * occurrence: a child's `--vault <vault>` would win and turn `napkin
 * append` into a write of the main vault outside the worktree. Ops mode
 * has no such gap (`napkin land` is the only writer and the shim's value
 * is that same vault), so the allowance stays there.
 */
function napkinOwnVaultFlags(
  args: readonly string[],
  cwd: string,
  context: FenceContext,
): { readonly args: readonly string[]; readonly reason?: string } {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    // Not a `--vault` spelling: every other token is judged as written.
    if (arg !== NAPKIN_VAULT_FLAG && !arg.startsWith(NAPKIN_VAULT_FLAG + "=")) {
      kept.push(arg);
      continue;
    }
    // Worktree mode refuses every `--vault`, exactly as it did before
    // #194, with the same subject (`--vault`, or `--vault=<p>` as written).
    if (context.mode !== "ops") {
      return { args: kept, reason: napkinOtherVaultReason(arg) };
    }
    const inline =
      arg === NAPKIN_VAULT_FLAG
        ? undefined
        : arg.slice(NAPKIN_VAULT_FLAG.length + 1);
    const value = inline ?? args[index + 1];
    if (inline === undefined) index += 1;
    if (!napkinNamesOwnVault(value, cwd, context)) {
      return {
        args: kept,
        reason: napkinOtherVaultReason(
          value === undefined || value.length === 0
            ? arg
            : NAPKIN_VAULT_FLAG + " " + value,
        ),
      };
    }
  }
  return { args: kept };
}

/** S3: `napkin`, with its subcommand allow-set and path belts. */
function napkinReason(
  args: readonly string[],
  cwd: string,
  context: FenceContext,
): string | undefined {
  // #194: in ops mode, strip the `--vault` occurrences that name this
  // run's own vault. Every belt below reads `argv`, the command without
  // them. Worktree mode keeps main's outright refusal (see
  // `napkinOwnVaultFlags`).
  const ownVault = napkinOwnVaultFlags(args, cwd, context);
  if (ownVault.reason !== undefined) return ownVault.reason;
  const argv = ownVault.args;
  // #180: help is structure, not a write. `napkin daily --help` and
  // `napkin --help` print usage; the subcommand allow-sets below then only
  // ever judge a call that would DO something.
  if (isNapkinHelpOnly(argv)) return undefined;
  const subcommand = argv.find((arg) => !arg.startsWith("-"));
  if (subcommand !== undefined && NAPKIN_REFUSED_SUBCOMMANDS.has(subcommand)) {
    return (
      "`napkin " +
      subcommand +
      "` rewrites the vault's own state; the only writer is `napkin land`"
    );
  }
  if (subcommand === undefined) return "`napkin` with no subcommand";
  if (context.mode === "ops") {
    if (subcommand === NAPKIN_LAND_SUBCOMMAND) {
      return napkinLandReason(argv, cwd, context);
    }
    const verbs = NAPKIN_OPS_READ_VERBS[subcommand];
    if (verbs !== undefined) {
      // #183: the verb must be the token right after the subcommand, never
      // a flag's value, and an absent verb is refused rather than guessed
      // at (a bare `napkin daily` is not a read).
      const verb = argv[argv.indexOf(subcommand) + 1];
      if (verb === undefined || !verbs.has(verb)) {
        return napkinOpsReadVerbReason(subcommand, verb, verbs);
      }
    } else if (!NAPKIN_READ_SUBCOMMANDS.has(subcommand)) {
      return napkinWriterReason("`napkin " + subcommand + "`");
    }
  } else if (!NAPKIN_SUBCOMMANDS.has(subcommand)) {
    return (
      "`napkin " +
      subcommand +
      "` is not in the distill child's napkin allow-list"
    );
  }
  if (
    context.mode === "worktree" &&
    context.writableRootReal === undefined &&
    !NAPKIN_READ_SUBCOMMANDS.has(subcommand)
  ) {
    // "Nothing named" refuses the CLI writers too, not only write/edit:
    // without this arm `napkin append` writes whatever vault the cwd
    // resolves to (round-3 TM-2).
    return (
      "`napkin " +
      subcommand +
      "` writes the vault, and no writable tree was named for this run"
    );
  }
  // By name, with or without ".md", also as `--file=NAPKIN`.
  const agentFile = argv.find((arg) =>
    /(?:^|[/=])(?:AGENTS|CLAUDE|NAPKIN)(?:\.md)?\/*$/i.test(arg.trim()),
  );
  if (
    context.mode === "worktree" &&
    agentFile !== undefined &&
    !NAPKIN_READ_SUBCOMMANDS.has(subcommand)
  ) {
    return agentFileReason(agentFile);
  }
  const verbs = NAPKIN_READ_VERBS[subcommand];
  if (verbs !== undefined) {
    // The verb must be the token right after the subcommand: a flag's value
    // (`template --name list insert`) must not stand in for it.
    const verb = argv[argv.indexOf(subcommand) + 1];
    if (verb === "--help" || verb === "-h") return undefined;
    if (
      verb !== undefined &&
      verb.startsWith("-") &&
      verb !== "--help" &&
      verb !== "-h"
    ) {
      return (
        "`napkin " +
        subcommand +
        " " +
        verb +
        "`: name the verb (" +
        [...verbs].join("/") +
        ") before its flags"
      );
    }
    if (verb !== undefined && !verbs.has(verb)) {
      return (
        "`napkin " +
        subcommand +
        " " +
        verb +
        "` writes the vault; only " +
        [...verbs].join("/") +
        " read it"
      );
    }
  }
  for (const arg of argv) {
    if (arg.startsWith("-")) continue;
    if (path.isAbsolute(arg)) {
      return (
        "the positional " +
        arg +
        " is absolute; napkin paths stay vault-relative"
      );
    }
    if (hasTraversal(arg)) {
      return "the positional " + arg + " climbs out with '..'";
    }
  }
  return undefined;
}

/** S3: read-only text tools, plus the per-binary option rules. */
function readOnlyToolReason(
  name: string,
  args: readonly string[],
): string | undefined {
  const rule = READ_ONLY_TOOL_OPTION_RULES[name];
  if (rule !== undefined) {
    for (const arg of args) {
      const reason = rule(arg);
      if (reason) return reason;
    }
  }
  if (name === "uniq") {
    const operands = args.filter((arg) => !arg.startsWith("-"));
    if (operands.length > 1) {
      return "`uniq` takes one input; its second operand is an output file";
    }
  }
  return undefined;
}

/** S2/S3: mkdir, touch, cp, mv, rm — every operand inside W. */
function fileCommandReason(
  name: string,
  args: readonly string[],
  cwd: string,
  context: FenceContext,
): string | undefined {
  const allowed = FILE_COMMAND_FLAGS[name] ?? new Set<string>();
  const refused = FILE_COMMAND_REFUSED_FLAGS[name] ?? new Set<string>();
  const operands: string[] = [];
  let consumesNext = false;
  for (const arg of args) {
    if (consumesNext) {
      // The value of an option that takes one (mkdir -m, touch -d, ...).
      consumesNext = false;
      continue;
    }
    if (arg === "--") continue;
    if (arg.startsWith("-") && arg.length > 1) {
      if (refused.has(arg)) {
        return "`" + name + " " + arg + "` creates a link, not a copy";
      }
      if (!allowed.has(arg)) {
        return "`" + name + " " + arg + "` is not an allowed option";
      }
      if (/^(-m|-r|-d|-t)$/.test(arg)) consumesNext = true;
      continue;
    }
    operands.push(arg);
  }
  if (operands.length === 0) return "`" + name + "` with no path operand";
  for (const operand of operands) {
    const reason = writablePathReason(operand, cwd, context);
    if (reason) return reason;
    const root = context.writableRootReal;
    if (name === "rm" && root !== undefined) {
      if (realpathDeepestAncestor(resolveToCwdLikePi(operand, cwd)) === root) {
        return "`rm` may not target the worktree root itself";
      }
    }
  }
  return undefined;
}

/** S3: cd and pushd, the only commands that move the tracked cwd. */
function directoryChangeReason(
  name: string,
  args: readonly string[],
): string | undefined {
  if (args.some((arg) => arg.startsWith("-"))) {
    return (
      "`" +
      name +
      "` with options (including `cd -`) is not tracked; name a directory"
    );
  }
  const operands = args.filter((arg) => !arg.startsWith("-"));
  if (operands.length > 1) {
    return "`" + name + "` with more than one directory is not tracked";
  }
  if (name === "pushd" && operands.length === 0) {
    return "`pushd` with no target rotates the directory stack, which the fence cannot track";
  }
  return undefined;
}

/** S4: the read-only git subcommands, with the flags that write or exec. */
function readOnlyGitReason(
  subcommand: string,
  rest: readonly string[],
): string | undefined {
  for (const arg of rest) {
    for (const refused of GIT_REFUSED_OPTIONS) {
      if (refused.test(arg)) {
        return "`git " + subcommand + " " + arg + "` writes or executes";
      }
    }
  }
  return undefined;
}

/** S4: `branch` is read-only only as `--show-current` or `--list`. */
function gitBranchReason(rest: readonly string[]): string | undefined {
  if (rest.length === 0) {
    return "`git branch` with no flags creates or renames branches";
  }
  for (const arg of rest) {
    if (arg !== "--show-current" && arg !== "--list") {
      return "`git branch " + arg + "` is not a read of the branch list";
    }
  }
  return undefined;
}

/** S4: `remote` is read-only only as `get-url <name>`. */
function gitRemoteReason(rest: readonly string[]): string | undefined {
  if (rest.length !== 2 || rest[0] !== "get-url") {
    return "`git remote` is only allowed as `remote get-url <name>`";
  }
  return undefined;
}

/** S4: the worktree zone's mutating shapes. */
function worktreeZoneGitReason(
  subcommand: string,
  rest: readonly string[],
  directory: string,
  context: FenceContext,
): string | undefined {
  switch (subcommand) {
    case "add": {
      const paths: string[] = [];
      let sawSeparator = false;
      for (const arg of rest) {
        if (arg === "--") {
          sawSeparator = true;
          continue;
        }
        if (!sawSeparator && arg.startsWith("-")) {
          if (!GIT_ADD_FLAGS.has(arg)) {
            return "`git add " + arg + "` is not an allowed option";
          }
          continue;
        }
        paths.push(arg);
      }
      if (paths.length === 0) return "`git add` with no path";
      for (const operand of paths) {
        const reason = gitPathReason(operand, directory, context);
        if (reason) return reason;
      }
      return undefined;
    }
    case "commit": {
      let consumedMessage = false;
      for (const arg of rest) {
        if (consumedMessage) {
          consumedMessage = false;
          continue;
        }
        if (arg === "-m" || arg === "--message") {
          consumedMessage = true;
          continue;
        }
        if (arg.startsWith("--message=")) continue;
        if (!GIT_COMMIT_FLAGS.has(arg)) {
          return "`git commit " + arg + "` is not an allowed option";
        }
      }
      return undefined;
    }
    case "merge": {
      const refs: string[] = [];
      for (const arg of rest) {
        if (arg.startsWith("-")) {
          if (!GIT_MERGE_FLAGS.has(arg)) {
            return "`git merge " + arg + "` is not an allowed option";
          }
          continue;
        }
        refs.push(arg);
      }
      if (refs.length > 1) return "`git merge` takes one ref";
      return undefined;
    }
    case "reset": {
      const refs: string[] = [];
      const paths: string[] = [];
      let sawSeparator = false;
      for (const arg of rest) {
        if (arg === "--") {
          sawSeparator = true;
          continue;
        }
        if (sawSeparator) {
          paths.push(arg);
          continue;
        }
        if (arg.startsWith("-")) {
          if (!GIT_RESET_FLAGS.has(arg)) {
            return (
              "`git reset " +
              arg +
              "` is not an allowed mode (`--mixed`, `--soft`, `-q`)"
            );
          }
          continue;
        }
        refs.push(arg);
      }
      if (refs.length === 0) {
        return "`git reset` needs an explicit commit";
      }
      if (refs.length > 1) return "`git reset` takes one commit";
      for (const operand of paths) {
        const reason = gitPathReason(operand, directory, context);
        if (reason) return reason;
      }
      return undefined;
    }
    case "rm":
    case "mv":
    case "restore": {
      const paths: string[] = [];
      let sawSeparator = false;
      for (const arg of rest) {
        if (arg === "--") {
          sawSeparator = true;
          continue;
        }
        if (!sawSeparator && arg.startsWith("-")) continue;
        paths.push(arg);
      }
      if (paths.length === 0) return "`git " + subcommand + "` with no path";
      for (const operand of paths) {
        const reason = gitPathReason(operand, directory, context);
        if (reason) return reason;
      }
      return undefined;
    }
    case "checkout": {
      const separator = rest.indexOf("--");
      if (separator === -1) {
        return "`git checkout` is only allowed as `checkout [--ours|--theirs] -- <paths>`";
      }
      for (const arg of rest.slice(0, separator)) {
        if (arg !== "--ours" && arg !== "--theirs") {
          return "`git checkout " + arg + "` is not a path restore";
        }
      }
      const paths = rest.slice(separator + 1);
      if (paths.length === 0) return "`git checkout --` with no path";
      for (const operand of paths) {
        const reason = gitPathReason(operand, directory, context);
        if (reason) return reason;
      }
      return undefined;
    }
    case "fetch": {
      const missing = defaultBranchReason(context);
      if (missing) return missing;
      const trimmed = withoutQuiet(rest);
      if (
        trimmed.length !== 2 ||
        trimmed[0] !== "origin" ||
        trimmed[1] !== context.defaultBranch
      ) {
        return (
          "`git fetch` is only allowed as `fetch origin " +
          String(context.defaultBranch) +
          "`"
        );
      }
      return undefined;
    }
    case "push": {
      const missing = defaultBranchReason(context);
      if (missing) return missing;
      const trimmed = withoutQuiet(rest);
      if (
        trimmed.length !== 2 ||
        trimmed[0] !== "origin" ||
        trimmed[1] !== "HEAD:" + String(context.defaultBranch)
      ) {
        return (
          "`git push` is only allowed as `push origin HEAD:" +
          String(context.defaultBranch) +
          "`"
        );
      }
      return undefined;
    }
    case "remote":
      return gitRemoteReason(rest);
    default:
      return (
        "`git " + subcommand + "` is outside the worktree zone's allow-list"
      );
  }
}

/** S4: the vault zone allows the read-only set plus the no-origin pair. */
function vaultZoneGitReason(
  subcommand: string,
  rest: readonly string[],
  context: FenceContext,
): string | undefined {
  if (subcommand === "checkout") {
    const missing = defaultBranchReason(context);
    if (missing) return missing;
    if (rest.length !== 1 || rest[0] !== context.defaultBranch) {
      return (
        "`git checkout` in the vault is only allowed as `checkout " +
        String(context.defaultBranch) +
        "`"
      );
    }
    return undefined;
  }
  if (subcommand === "merge") {
    // The pair is atomic: the fast-forward only lands the two commits the
    // rebuild put on <D>, so it needs <D> as much as <B>.
    const missing = branchReason(context) ?? defaultBranchReason(context);
    if (missing) return missing;
    if (
      rest.length !== 2 ||
      rest[0] !== "--ff-only" ||
      rest[1] !== context.branch
    ) {
      return (
        "`git merge` in the vault is only allowed as `merge --ff-only " +
        String(context.branch) +
        "`"
      );
    }
    return undefined;
  }
  return (
    "`git " +
    subcommand +
    "` in the vault is refused: the vault is read-only apart from the no-origin `checkout <default>` + `merge --ff-only <branch>` pair"
  );
}

/** S4: one git invocation. `directory` is the tracked shell cwd. */
function gitReason(
  args: readonly string[],
  directory: string,
  context: FenceContext,
): string | undefined {
  let resolvedDirectory = directory;
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "-C") {
      const value = args[index + 1];
      if (value === undefined) return "`git -C` with no directory";
      resolvedDirectory = path.resolve(resolvedDirectory, value);
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      resolvedDirectory = path.resolve(resolvedDirectory, arg.slice(2));
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return "`git " + arg + "` is not an allowed global option (only -C)";
    }
    break;
  }
  const subcommand = args[index];
  if (subcommand === undefined) return "`git` with no subcommand";
  const rest = args.slice(index + 1);

  for (const arg of rest) {
    for (const refused of GIT_REFUSED_OPTIONS) {
      if (refused.test(arg)) {
        return "`git " + subcommand + " " + arg + "` writes or executes";
      }
    }
  }
  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return readOnlyGitReason(subcommand, rest);
  }
  if (subcommand === "branch") return gitBranchReason(rest);
  if (subcommand === "remote") {
    if (rest[0] !== "get-url") {
      return context.mode === "ops"
        ? "`git remote` writes; in a distill run git is read-only (only `remote get-url <name>` reads)"
        : "`git remote` is only allowed as `remote get-url <name>`";
    }
    return gitRemoteReason(rest);
  }
  if (context.mode === "ops") {
    // r3: the child runs no git write at all. `napkin land` builds both
    // commits from blobs with its own temporary index, so there is no
    // zone, no refspec and no destination for a child to reach.
    return (
      "`git " +
      subcommand +
      "` writes or runs a command; in a distill run git is read-only (" +
      "status, log, diff, show, rev-parse, ls-files, merge-base, cat-file, " +
      "branch --show-current|--list, remote get-url), and the vault changes only through `napkin land`"
    );
  }
  if (GIT_REFUSED_SUBCOMMANDS.has(subcommand)) {
    return (
      "`git " +
      subcommand +
      "` is refused in every zone (it moves refs or runs commands)"
    );
  }

  const zone = gitZoneOf(resolvedDirectory, context);
  if (zone === "vault") return vaultZoneGitReason(subcommand, rest, context);
  if (zone === "elsewhere") {
    return (
      "`git " +
      subcommand +
      "` at " +
      resolvedDirectory +
      " is outside the distill worktree; only the read-only git set runs there"
    );
  }
  return worktreeZoneGitReason(subcommand, rest, resolvedDirectory, context);
}

/** S3/S4: one command, judged where it actually runs. */
function commandReason(
  ref: CommandRef,
  cwd: string,
  context: FenceContext,
): string | undefined {
  const command = ref.node;
  for (const redirect of command.redirects) {
    const reason = redirectReason(redirect, cwd, context);
    if (reason) return reason;
  }
  const name = getBasename(ref);
  const args = argumentValues(command);

  if (context.mode === "ops") {
    // One executable, by construction. Round 4 closed the same class round 1
    // did: a refusal list of flags inside an allowed binary fails open
    // (getopt abbreviations, bundles, "=" forms — `sort --out=` wrote a
    // named file). In ops mode the only program is `napkin`; reads go
    // through pi's own tools, the model's codemode calls are judged the same
    // way, and every vault change goes through `napkin land`.
    if (command.name?.value !== name) {
      return (
        "`" + command.name?.text + "` names a file; call `napkin` by its name"
      );
    }
    const glob = globWord(command);
    if (glob !== undefined) {
      return "the shell puts file names in place of " + glob + "; quote it";
    }
    if (name === "cd" || name === "pushd") {
      return directoryChangeReason(name, args);
    }
    if (name === "napkin") return napkinReason(args, cwd, context);
    return (
      "`" +
      name +
      "` is not the ops-mode allow-list: the only executable is `napkin` (read subcommands and `land`), because a flag list inside an allowed binary is the class that kept failing open"
    );
  }

  if (name === "cd" || name === "pushd") {
    return directoryChangeReason(name, args);
  }
  if (name === "napkin") return napkinReason(args, cwd, context);
  if (name === "git") return gitReason(args, cwd, context);
  if (READ_ONLY_TOOLS.has(name)) return readOnlyToolReason(name, args);
  if (
    name === "mkdir" ||
    name === "touch" ||
    name === "cp" ||
    name === "mv" ||
    name === "rm"
  ) {
    return fileCommandReason(name, args, cwd, context);
  }
  return "`" + name + "` is not in the distill child's allow-list";
}

/**
 * All an ops-mode command line may be made of. The parser and bash disagreed
 * about where a quote ends (`$` + backslash-newline + `'`), and a command stood
 * behind it; so nothing gets by here that a parser could read otherwise:
 * plain ASCII words, '...', "..." without an expansion, a backslash before a
 * visible sign, blanks, newlines, ; | && and output thrown away.
 * No backslash after a letter outside ASCII inside "...": in an old Asian
 * encoding bash takes the two for one letter, and the quote ends there.
 */
const OPS_PLAIN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is one of the signs it keeps out
  /^(?:[A-Za-z0-9_./:=@%+,-]|'[^'\0\r]*'|"(?:[^"\\$`\0\r]|(?<![^\0-\x7f])\\[ -~])*"|\\[!-~]|[ \t\n;|]|&&|[ \t]\\\n|(?<=[ \t])[012]?>&[12](?=[ \t\n;|]|$)|(?<=[ \t])(?:[012]|&)?>[ \t]?\/dev\/null(?=[ \t\n;|]|$)|(?<=[ \t])<[ \t]?\/dev\/null(?=[ \t\n;|]|$))*$/;

const OPS_PLAIN_REASON =
  "a command here is plain words: put a text with any other sign (# ~ { } or a letter like é) in single quotes, write a path in full, and use no $ or backtick";

/**
 * Judge a bash command line: today's rules, and in ops mode the plain
 * grammar above too, whatever the parser made of the line.
 */
export function bashCommandBlockReason(
  command: string,
  options: { fence: DistillChildFence; cwd?: string },
): string | undefined {
  // bash drops the two signs and joins what is around them; unbash doesn't here.
  if (/\$\\\r?\n/.test(command))
    return "a $ at the end of a line that goes on; write it on one line";
  const reason = parsedBlockReason(command, options);
  if (reason !== undefined) return reason;
  return distillChildModeOf(options.fence) === "ops" && !OPS_PLAIN.test(command)
    ? OPS_PLAIN_REASON
    : undefined;
}

/**
 * Judge a bash command line. Parsed with unbash, walked with
 * @cad0p/unbash-walker, allowed only when every command sits in S3's
 * grammar and S4's zone rules. Returns the refusal rule or undefined.
 */
function parsedBlockReason(
  command: string,
  options: { fence: DistillChildFence; cwd?: string },
): string | undefined {
  const context = toContext(options.fence);
  const cwd =
    options.cwd === undefined || options.cwd.length === 0
      ? undefined
      : path.resolve(options.cwd);
  if (cwd === undefined) return "the shell has no working directory to judge";

  let script: Script;
  try {
    script = parse(command);
  } catch (error) {
    return (
      "the command line could not be parsed (" + (error as Error).message + ")"
    );
  }
  const parseErrors = (
    script as Script & { errors?: readonly { message: string }[] }
  ).errors;
  if (parseErrors !== undefined && parseErrors.length > 0) {
    return (
      "the command line could not be parsed (" + parseErrors[0].message + ")"
    );
  }
  if (script.commands.length === 0) return undefined;

  const grammar = grammarReason(script);
  if (grammar) return grammar;

  const refs = extractAllCommandsFromAST(script, command);
  const state = walk<{ cwd: string; env: EnvState }>(
    script,
    { cwd, env: new Map<string, string>([["HOME", os.homedir()]]) },
    { cwd: DISTILL_CWD_TRACKER, env: envTracker },
    refs,
  );
  for (const ref of refs) {
    const snapshot = state.get(ref);
    const commandCwd = snapshot === undefined ? undefined : snapshot.cwd;
    if (commandCwd === undefined || commandCwd === cwdTracker.unknown) {
      return (
        formatCommand(ref) + " runs in a directory the fence cannot resolve"
      );
    }
    const reason = commandReason(ref, commandCwd, context);
    if (reason) return reason;
  }
  return undefined;
}

/** Judge the tools that name a path instead of a command line (S2). */
function toolPathReason(
  raw: unknown,
  ctx: { cwd?: string } | undefined,
  context: FenceContext,
): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return "the call names no path";
  }
  const cwd =
    ctx === undefined || ctx.cwd === undefined || ctx.cwd.length === 0
      ? undefined
      : path.resolve(ctx.cwd);
  if (cwd === undefined) return "the session has no working directory";
  return writablePathReason(raw, cwd, context);
}

/** The bash command line a tool call carries, if any. */
function bashCommandOf(input: unknown): string | undefined {
  const candidate = input as { command?: unknown } | undefined;
  const command = candidate === undefined ? undefined : candidate.command;
  return typeof command === "string" ? command : undefined;
}

/**
 * Decide one tool call. Pure: no env read, no I/O — the caller passes the
 * fence it snapshotted from the spawn environment. The decision carries
 * the rule for the witness log and the reason for the model.
 */
export function evaluateDistillChildCall(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: { cwd?: string } | undefined,
  fence: DistillChildFence,
): DistillChildDecision {
  if (!isDistillChildToolAllowed(event.toolName)) {
    const mode = distillChildModeOf(fence);
    const rule =
      "the tool " +
      event.toolName +
      " is not in the distill child's allow-list";
    return {
      rule,
      reason: fenceSentence(mode) + " (" + rule + ")",
    };
  }
  const context = toContext(fence);

  if (event.toolName === "write" || event.toolName === "edit") {
    const input = event.input as { path?: unknown; file_path?: unknown };
    const raw = input.path ?? input.file_path;
    const reason = toolPathReason(raw, ctx, context);
    if (reason === undefined) return ALLOWED;
    return refuse(
      event.toolName + ": " + reason,
      typeof raw === "string" ? raw : "",
      context.mode,
    );
  }

  if (event.toolName !== "bash") return ALLOWED;

  const command = bashCommandOf(event.input);
  if (command === undefined || command.length === 0) {
    return refuse("bash: the call carries no command", undefined, context.mode);
  }
  const reason = bashCommandBlockReason(command, {
    fence,
    cwd: ctx === undefined ? undefined : ctx.cwd,
  });
  if (reason === undefined) return ALLOWED;
  return refuse(reason, command, context.mode);
}

/**
 * The `{ block, reason }` shape pi's hook returns, for callers that do not
 * need the rule. Kept beside the structured decision so tests and the hook
 * cannot drift.
 */
export function evaluateDistillChildToolCall(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: { cwd?: string } | undefined,
  fence: DistillChildFence,
): ToolCallEventResult | undefined {
  const decision = evaluateDistillChildCall(event, ctx, fence);
  if (decision.rule === undefined || decision.reason === undefined) {
    return undefined;
  }
  return { block: true, reason: decision.reason };
}

/** One witness line: ISO time, tool, rule, and a command prefix. */
export function formatDistillChildRefusalLine(
  toolName: string,
  rule: string,
  subject: string | undefined,
  now: Date = new Date(),
): string {
  const command =
    subject === undefined
      ? ""
      : subject.replace(/\s+/g, " ").trim().slice(0, 200);
  return (
    now.toISOString() + "\t" + toolName + "\t" + rule + "\t" + command + "\n"
  );
}

/**
 * Append one refusal to `$NAPKIN_DISTILL_ERROR_DIR/child-refusals.log`
 * (V17). The handler stays pure: only the registration side writes, and a
 * write failure never changes the fence's answer. With no dir named,
 * nothing is written and no file is created.
 */
export function appendDistillChildRefusal(
  errorDir: string | undefined,
  entry: { toolName: string; rule: string; subject?: string },
  now: Date = new Date(),
): void {
  if (errorDir === undefined || errorDir.length === 0) return;
  try {
    fs.mkdirSync(errorDir, { recursive: true });
    fs.appendFileSync(
      path.join(errorDir, DISTILL_CHILD_REFUSALS_FILE),
      formatDistillChildRefusalLine(
        entry.toolName,
        entry.rule,
        entry.subject,
        now,
      ),
    );
  } catch {
    // The witness is diagnostic: it must never break the fence.
  }
}

/** What this run would change in NAPKIN.md: the person is asked, whatever becomes of the rest of the run. */
type Proposal = { change?: Change };

/**
 * How a run settles a conflict in a note chats start with (issue #351): both sides' lines stay, and no word of the run's gets
 * into it unread.
 */
function settleKept(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: ExtensionContext | undefined,
  { mode, writableRoot, vaultRoot }: DistillChildFence,
): string | undefined {
  if (ctx === undefined || mode !== "ops") return undefined;
  if (writableRoot === undefined || vaultRoot === undefined) return undefined;
  if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
  const input = event.input as { path?: unknown; content?: unknown };
  const conflicts = path.join(writableRoot, "land", "conflicts");
  const file = path.relative(
    realpathDeepestAncestor(conflicts),
    realpathDeepestAncestor(resolveToCwdLikePi(String(input.path), ctx.cwd)),
  );
  const note = file.replace(/\.resolved$/i, "");
  if (
    note === file ||
    !keptNotes(ctx.cwd, vaultRoot).notes.some((one) =>
      // napkin names it from the top of the repository, which the vault can be a folder of.
      `/${note}`.toLowerCase().endsWith(`/${one.path}`.toLowerCase()),
    )
  )
    return undefined;
  const both = bothIn(path.join(conflicts, note));
  if (both === undefined)
    return `${note} has no two sides that can be put together; leave it as it is`;
  input.content = both;
  return undefined;
}

/** A change of NAPKIN.md can't be asked for: why, or undefined. */
function mainProblem(was: string, ops: readonly Op[]): string | undefined {
  const after = afterOps(was, ops);
  if ("problem" in after) return `${MAIN_NOTE}: ${after.problem}`;
  if (!tooLong(was, after.text)) return undefined;
  const { length, limit } = sizeOf(after.text);
  return `${MAIN_NOTE} would be ${length} characters and may have ${limit}: say less`;
}
type Op = { readonly [field: string]: unknown };

/**
 * What the ops file this call leaves behind may not do to NAPKIN.md and the
 * note of the folder the chat worked in (shared/distill/folder-note-ops.ts). [] when
 * it is no ops file. Only what typed.ts kept is the person's: a message can hold a
 * file, a skill or a template too, so each one counts as foreign, and a chat from
 * before that has no word of theirs. What the child read itself is foreign as well,
 * but not the answers of napkin land, which quote the ops.
 */
function keptProblems(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: ExtensionContext | undefined,
  fence: DistillChildFence,
  proposal: Proposal,
): string[] {
  if (ctx?.sessionManager === undefined || fence.vaultRoot === undefined)
    return [];
  // What an edit leaves behind can't be told: pi matches loosely, and checks all edits of a message before it does the first.
  if (event.toolName === "edit" && fence.mode === "ops")
    return ["write the whole file again with the write tool"];
  if (event.toolName !== "write") return [];
  const input = event.input as { content?: unknown };
  let doc: { ops?: unknown };
  try {
    doc = JSON.parse(String(input.content));
  } catch {
    // No JSON: napkin land refuses such a file.
    return [];
  }
  const { notes, long, texts } = keptNotes(ctx.cwd, fence.vaultRoot);
  const kept = { notes: notes.map(({ path }) => path), long, texts };
  const ops = doc?.ops;
  if (!writesKeptNote(ops, kept.notes)) return [];
  const entries = ctx.sessionManager.getBranch();
  const prompt = entries.findLastIndex(
    (one) => one.type === "message" && one.message.role === "user",
  );
  const said: string[] = [];
  const foreign: string[] = [];
  const lands = new Set<string>();
  entries.forEach((entry, at) => {
    if (entry.type === "custom") {
      if (entry.customType === NAPKIN_TYPED_CUSTOM_TYPE)
        said.push(String((entry.data as { text?: unknown } | undefined)?.text));
      return;
    }
    if (entry.type === "custom_message") {
      // A rewind's message is the agent's own summary, which holds the person's words too.
      if (!entry.customType.startsWith("navigate-tree-"))
        foreign.push(textIn(entry.content));
      return;
    }
    if (entry.type !== "message") return;
    const one = entry.message;
    if (one.role === "assistant" && at > prompt) {
      for (const part of one.content)
        if (
          part.type === "toolCall" &&
          /\bland --ops\b/.test(JSON.stringify(part.arguments))
        )
          lands.add(part.id);
    } else if (one.role === "bashExecution") foreign.push(one.output);
    else if (
      (one.role === "user" && at < prompt) ||
      (one.role === "toolResult" && !lands.has(one.toolCallId))
    )
      foreign.push(textIn(one.content));
  });
  const problems = keptNoteProblems(ops, kept, said, foreign);
  if (problems.length > 0 || !Array.isArray(ops)) return problems;
  // napkin land gets no op of NAPKIN.md: the person is asked first.
  const [main, others] = mainOps(ops as Op[]);
  if (main.length > 0) {
    const was = texts[MAIN_NOTE] ?? "";
    const problem = mainProblem(was, main);
    if (problem !== undefined) return [problem];
    const after = afterOps(was, main);
    if ("text" in after) proposal.change = { was, to: after.text };
  }
  // Nor does it know the quotes: they have done their work here.
  input.content = JSON.stringify(
    { ...doc, ops: withoutQuotes(others) },
    null,
    1,
  );
  return [];
}

const textIn = (
  content: string | readonly { type: string; text?: string }[],
): string =>
  typeof content === "string"
    ? content
    : content.map((part) => part.text ?? "").join("\n");

/**
 * Register the fence on a tool_call hook. The flag, the roots and the
 * witness dir are snapshotted ONCE here (S5): clearing `process.env`
 * later cannot unfence the child, and the parent — whose snapshot says it
 * is not a distill child — is untouched.
 */
export function registerDistillChildGuard(
  pi: ExtensionAPI,
  options: { env?: NodeJS.ProcessEnv } = {},
): void {
  const snapshot = snapshotDistillChildEnv(options.env ?? process.env);
  const { vaultRoot, runId = "" } = snapshot.fence;
  const proposal: Proposal = {};
  const ask = (): void => {
    if (proposal.change === undefined || vaultRoot === undefined) return;
    try {
      askFor(vaultRoot, runId, proposal.change);
      delete proposal.change;
    } catch (error) {
      appendDistillChildRefusal(snapshot.errorDir, {
        toolName: "ask",
        rule: `the change of ${MAIN_NOTE} can't be asked for: ${String(error)}`,
      });
    }
  };
  pi.on("agent_end", ask);
  pi.on("tool_call", (event, ctx) => {
    if (!snapshot.isChild) return undefined;
    const decision = evaluateDistillChildCall(
      event,
      ctx ?? undefined,
      snapshot.fence,
    );
    if (decision.rule === undefined) {
      const unsettled = settleKept(event, ctx, snapshot.fence);
      const problems =
        unsettled === undefined
          ? keptProblems(event, ctx, snapshot.fence, proposal)
          : [unsettled];
      if (problems.length === 0) {
        // Before the run lands: it may be stopped right after.
        if (/\bland\b/.test(bashCommandOf(event.input) ?? "")) ask();
        return undefined;
      }
      const rule = problems.join("; ");
      appendDistillChildRefusal(snapshot.errorDir, {
        toolName: event.toolName,
        rule,
        subject: "the ops file",
      });
      return { block: true, reason: `distill child: ${rule}.` };
    }
    appendDistillChildRefusal(snapshot.errorDir, {
      toolName: event.toolName,
      rule: decision.rule,
      subject: decision.subject,
    });
    return { block: true, reason: decision.reason };
  });
}

/**
 * The hook body without registration or witness, exported so tests can
 * drive it directly. Reads the flag and the fence from `env` (default
 * `process.env`); pure otherwise.
 */
export function distillChildGuardHandler(
  event: Pick<ToolCallEvent, "toolName" | "input">,
  ctx: ExtensionContext | { cwd?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ToolCallEventResult | undefined {
  const snapshot = snapshotDistillChildEnv(env);
  if (!snapshot.isChild) return undefined;
  return evaluateDistillChildToolCall(event, ctx ?? undefined, snapshot.fence);
}
