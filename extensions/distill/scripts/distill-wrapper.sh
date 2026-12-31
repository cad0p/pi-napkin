#!/usr/bin/env bash
# distill-wrapper — orchestrates a single auto-distill attempt inside a
# per-distill git worktree.
#
# PR #12 architecture: the distill AGENT owns distill content production
# AND the integration phases (merge, squash, push, cleanup). The wrapper
# is a thin shell:
#   1. Worktree setup is already done by createDistillWorkspace before
#      this script runs (git worktree add, session fork, meta.json).
#   2. Wrapper installs the napkin shim (POST-R6-CACHE), cds to PARENT_CWD
#      for cache parity, then invokes `pi --session ... -p $PROMPT` ONCE
#      under a hard `timeout(1)` budget.
#   3. Agent executes the full agent-driven prompt (extensions/distill/
#      distill-prompt.md): distill content + git merge + git merge --squash
#      + git push + git worktree remove + git branch -D.
#   4. Post-agent-exit, wrapper validates the agent's output (markers
#      absent, HEAD on default, commit count) and salvages on failure.
#   5. Wrapper writes the outcome sidecar and exits.
#
# Implementation history: validation (A3) and salvage (A4) landed in
# commits afed6ae and 0d0a262 respectively. The numbered lifecycle
# below reflects the current shape; see git log for the staged
# rollout.
#
# Usage:
#   distill-wrapper.sh <vault> <worktree> <branch> <sessionFork> <prompt> <errorDir> [<model>] [<defaultBranch>] [<parentCwd>] [<maxDurationSecs>] [<expectedCacheRoot>]
#
# Arguments:
#   <vault>          absolute path to the main vault (NOT the worktree)
#   <worktree>       absolute path to the distill worktree (lives under
#                    `$XDG_CACHE_HOME/napkin-distill/<vault-hash>/<suffix>/`;
#                    see `resolveCacheRoot` in extensions/distill/distill-workspace.ts)
#   <branch>         distill branch name (`distill/<hex>-<epoch>`)
#   <sessionFork>    absolute path to the forked session .jsonl inside the worktree
#   <prompt>         resolved agent-driven distill prompt (steps 1–10 with
#                    placeholders already substituted by `buildDistillPrompt`)
#   <errorDir>       absolute path to `<vault.configPath>/distill/errors/`
#   <model>          optional "<provider>/<id>" to pass to `pi --model`
#   <defaultBranch>  optional name of the vault's mainline branch (e.g. `main`,
#                    `master`). When empty/absent, defaults to `main`. The JS
#                    side resolves this via `git symbolic-ref refs/remotes/origin/HEAD`
#                    or a HEAD-ref lookup so the wrapper doesn't hardcode `main`.
#   <parentCwd>      REQUIRED. Absolute path of the parent pi session's cwd.
#                    Pi is spawned at this cwd so the system prompt's
#                    `<cwd>` section is byte-identical
#                    to the parent's, preserving prompt-cache hits. Vault
#                    writes are still routed to the worktree via the
#                    napkin shim installed at
#                    `<worktree>/.napkin/distill/bin/napkin`. The wrapper
#                    hard-fails if this is empty (R7-PERF-7, R7-CI-6) —
#                    silently falling back to <worktree> would re-
#                    introduce the cache regression POST-R6-CACHE fixed.
#   <maxDurationSecs> hard wall-clock budget for the agent task, in
#                    seconds. Wired into `timeout(1)` so the agent is
#                    SIGTERMed (then SIGKILLed after grace) on overrun.
#                    Required: the wrapper hard-fails at startup if
#                    absent or empty. Derived from
#                    `distill.maxDurationMinutes` config; the JS side's
#                    `getMaxDistillDurationMs` (extensions/distill/index.ts)
#                    is the single source of truth for the production default.
#   <expectedCacheRoot> Absolute path to the resolved XDG cache root
#                    (`<XDG_CACHE_HOME or ~/.cache>/napkin-distill/<vault-hash>`)
#                    that contains <worktree>. Used by safe_rm_worktree
#                    to require any path it `rm -rf`s to be a descendant
#                    of THIS root, not just any path containing a
#                    `/napkin-distill/<x>/<y>/` segment (SEC-2 / CORR-3).
#                    Computed JS-side by `resolveCacheRoot()` in
#                    `extensions/distill/distill-workspace.ts` (the same
#                    function that built <worktree>'s parent dir), so the
#                    two sides stay in sync. Required: the wrapper hard-fails
#                    at startup if absent or empty.
#   <distillSessionName> Optional. The distill child's own session name
#                    (`<parent name>-distill`), handed to the child as
#                    `pi --name` in mode A. In mode B the helper emits it
#                    from the run-state record (DISTILL_SESSION_NAME) and
#                    this positional is absent. Empty/absent means "pass no
#                    --name", the pre-#223 behaviour: the session fork
#                    inherits the parent's name entry, so a named parent's
#                    run is listed as a second copy of the interactive
#                    session (issue #223).
#
# Lifecycle (happy path, PR #12):
#   1. install napkin shim at <worktree>/.napkin/distill/bin/napkin and
#      prepend it to PATH (auto-routes agent napkin calls to the worktree)
#   2. cd <parentCwd>                            (cache parity — keeps pi's
#                                                 system prompt cwd line
#                                                 byte-identical to parent's)
#   3. timeout <maxDurationSecs> pi --session <sessionFork>
#      [--name <distillSessionName>] -p <prompt>
#                                                (single agent task: produces
#                                                 content, runs git merge into
#                                                 distill branch, squashes to
#                                                 main, pushes if origin, cleans
#                                                 up worktree+branch — see
#                                                 extensions/distill/distill-prompt.md)
#   4. validate agent output                     (unresolved conflicts,
#                                                 HEAD on default,
#                                                 commit count; see
#                                                 validate_no_unresolved_conflicts /
#                                                 validate_head_on_default /
#                                                 validate_commit_count below)
#   5. salvage if validation fails               (force-cleanup worktree+
#                                                 branch + write
#                                                 `failed:<reason>` outcome
#                                                 with recovery hint; see
#                                                 salvage() below)
#   6. write outcome sidecar                     (`merged-content` on happy path;
#                                                 `merged-local` when local diverges
#                                                 from origin; `no-content` on 0
#                                                 commits since startSha; `failed:<reason>`
#                                                 on validation failure)
#   7. cleanup (trap): force-remove worktree, prune, force-delete branch
#
# Error handling:
#   Any fatal failure writes a log entry to:
#     <errorDir>/<ISO-timestamp>-<pid>-<branch-short-hash>.log
#   and proceeds to cleanup. We never `exit` before the trap so worktrees and
#   branches are always torn down.
#
# Environment:
#   NAPKIN_DISTILL_NO_RECURSE=1  exported so the nested `pi` won't auto-distill
#   NAPKIN_DISTILL_WORKTREE      absolute path to <worktree>, set on the child
#                                `pi` invocation only. The distill extension's
#                                tool_call fence (#111) treats it as one of the
#                                two roots the child may act on.
#   NAPKIN_DISTILL_VAULT         absolute path to <vault>, same fence: the only
#                                other root the child may reach (no-origin
#                                fast-forward fallback in step 8).
#
# Testing hooks:
#   NAPKIN_DISTILL_PI_BIN        path to a stub `pi` binary (integration tests).
#                                The agent-driven design means tests that want
#                                to simulate specific outcomes (clean-distill,
#                                conflict-leave-markers, agent-timeout, …) do
#                                so via a stub pi that produces the right
#                                filesystem effects on each invocation.
#   NAPKIN_DISTILL_SKIP_PI=1     skip the agent invocation entirely. Tests
#                                that pre-stage filesystem state directly use
#                                this hook; the wrapper proceeds straight to
#                                outcome write. NOTE: at A2 the wrapper still
#                                writes `merged-content` unconditionally on
#                                this path — A3 wires real validation that
#                                fires on the SKIP_PI path too.
#   NAPKIN_DISTILL_HALT_AFTER_META=1
#                                halt right after rewriting meta.json's pid to
#                                the wrapper's pid — lets tests inspect the
#                                updated meta without the cleanup trap
#                                wiping the worktree.
#   NAPKIN_DISTILL_HALT_AFTER_SHIM=1
#                                halt right after the per-distill napkin shim
#                                is installed at <worktree>/.napkin/distill/bin/napkin
#                                — lets tests inspect the shim contents and PATH
#                                injection without the cleanup trap wiping it.
#   NAPKIN_DISTILL_FORCE_CLEANUP=1
#                                trigger the cleanup trap from a controlled
#                                exit point post-shim-install. Unlike the
#                                HALT_AFTER_* hooks this does NOT clear
#                                the EXIT trap — the cleanup function
#                                fires and tests assert on its post-state
#                                (rm-rf fallback, rmdir parent, etc.).
#   NAPKIN_DISTILL_TIMEOUT_KILL_GRACE_SECS=<n>
#                                override TIMEOUT_KILL_GRACE_SECS (the
#                                seconds the SIGTERM→SIGKILL escalation
#                                waits before killing a stuck agent).
#                                Production default is 30s; tests assert
#                                escalation against SIGTERM-ignoring stubs
#                                with a short grace so the assertion
#                                completes within the outer test timeout.

set -uo pipefail

# --- Mode detection (issue #173) -------------------------------------------
#
# FIRST statement with side effects, deliberately: every later failure path
# must already know which invocation shape it is in, so it can write the
# right forensic artifacts. Two shapes:
#
#   Mode A (positional, pre-#173 contract — the integration tests pin it):
#     distill-wrapper.sh <vault> <worktree> <branch> <sessionFork> <prompt>
#       <errorDir> [<model>] [<defaultBranch>] [<parentCwd>] [<maxDurationSecs>]
#       [<expectedCacheRoot>] [<distillSessionName>]
#   Mode B (request file, production since #173):
#     distill-wrapper.sh --request <stateFile> <errorDir> <cacheRoot>
#
# In mode B the workspace does NOT exist yet: pi only wrote the run-state
# request and spawned us, keeping its main-thread block under 10 ms. This
# script first runs the bundled Node build helper (create-workspace.mjs,
# resolved next to this script), which performs the sweep, the full health
# check, `git worktree add`, the session-prefix fork, the session-writes
# copy + autocommit and the prompt build — the work that used to stall pi
# for 3-5 s.
#
# Mode B's three positional arguments are the ONLY inputs every early-exit
# path can rely on (the run-state file may be unreadable, and the node
# runtime may be missing). The branch suffix and the worktree path are
# therefore DERIVED here, from the state file name and the cache root,
# exactly as the helper derives them — so the outcome sidecar this script
# writes on any pre-helper failure carries a branch suffix the parent
# poller can match (review round-1 functional finding 5), and the cleanup
# trap already knows what to remove if the helper dies mid-build.
DISTILL_MODE="A"
DISTILL_STATE_FILE=""
if [ "${1:-}" = "--request" ]; then
  DISTILL_MODE="B"
  DISTILL_STATE_FILE="${2:-}"
  # Positional by design: the helper cannot run and cannot be trusted yet,
  # so the error dir and cache root must arrive out-of-band.
  MODE_B_ERROR_DIR="${3:-}"
  MODE_B_CACHE_ROOT="${4:-}"
  # The vault is passed positionally as well as through --emit-env: the
  # emitted copy comes from the same record as the worktree and cache root,
  # so comparing one against the other is circular. These positionals are
  # what pi itself spawned us with and are the only non-file inputs every
  # cross-check can trust (N6).
  MODE_B_VAULT="${5:-}"
  _state_base="${DISTILL_STATE_FILE##*/}"
  _state_base="${_state_base%.request.json}"
  BRANCH="distill/${_state_base}"
  BRANCH_SHORT="${_state_base}"
  ERROR_DIR="${MODE_B_ERROR_DIR}"
  WORKTREE="${MODE_B_CACHE_ROOT:+${MODE_B_CACHE_ROOT}/${_state_base}}"
  EXPECTED_CACHE_ROOT="${MODE_B_CACHE_ROOT}"
  # F2 (round-2 adversarial): the trap's git teardown must work BEFORE
  # emit-env populated VAULT, otherwise a helper SIGKILL or an emit-env
  # failure leaves the branch and a phantom worktree registration behind
  # (the directory is removed by the safe-rm path, the git metadata is
  # not). The vault is a positional argument, so it is available from the
  # first line.
  VAULT="${MODE_B_VAULT}"
fi

# N2 (review round 2): `set -u` turns ANY unset variable inside the
# cleanup trap into a fatal error, and the trap is the only thing that
# reclaims a mid-build death. Every variable the trap reads is therefore
# defaulted here, before the trap is installed. A trap that dies on an
# unset `VAULT` leaks exactly the multi-hundred-MB worktree it exists for.
VAULT="${VAULT:-}"
BRANCH="${BRANCH:-}"
SESSION_FORK="${SESSION_FORK:-}"
PROMPT="${PROMPT:-}"
MODEL="${MODEL:-}"
PARENT_CWD="${PARENT_CWD:-}"
MAX_DURATION_SECS="${MAX_DURATION_SECS:-}"
EXPECTED_CACHE_ROOT="${EXPECTED_CACHE_ROOT:-}"
# #223: the child's own session name. Absent/empty means no `pi --name`.
DISTILL_SESSION_NAME="${DISTILL_SESSION_NAME:-}"
# #176: the pipeline and the ops run's pins, emitted by the helper in mode
# B. Mode A (positional) is always the worktree pipeline.
PIPELINE="${PIPELINE:-worktree}"
RUN_ID="${RUN_ID:-}"
THROUGH_ENTRY_ID="${THROUGH_ENTRY_ID:-}"
RUN_LABEL="${RUN_LABEL:-unknown}"
# The distilled chat's name and id, for the commit's Distill-Chat lines.
RUN_CHAT="${RUN_CHAT:-}"
RUN_CHAT_ID="${RUN_CHAT_ID:-}"
NAPKIN_CLI="${NAPKIN_CLI:-}"
# Set when this wrapper discovers it does NOT own the run (another wrapper
# already owns the request, or the build helper refused as a non-owner).
# Everything destructive in the trap is skipped in that case: a losing
# duplicate invocation must not delete the winner's workspace or overwrite
# its state (review round-2 adversarial N4).
FOREIGN_RUN=0

# meta.json path, defaulted HERE rather than at its old definition point
# below: the cleanup trap can fire from a mode-B preflight failure, before
# the worktree (and therefore meta.json) exists, and `set -u` turns an
# unset META_PATH into a fatal error inside the trap.
META_PATH=""
if [ -n "${WORKTREE:-}" ]; then
  META_PATH="${WORKTREE}/.napkin/distill/meta.json"
fi
# The node runtime the wrapper uses for JSON reads and the helper. Empty
# until resolved; the cleanup trap tolerates that.
REAL_NODE="${NAPKIN_DISTILL_NODE:-}"

# Forensic early exit for mode B, used by every check that runs BEFORE the
# build helper (and therefore before the outcome/log helpers below exist).
# Writes the same artifacts the helper and the trap write, so a run that
# never reaches the helper is still visible to the parent poller, the
# ledger and the sweep — instead of dying silently (review round-1
# adversarial blocking finding 4).
mode_b_fail() {
  local reason="$1"
  local detail="${2:-}"
  if [ -n "${ERROR_DIR:-}" ] && [ -n "${BRANCH_SHORT:-}" ]; then
    mkdir -p "$ERROR_DIR" 2>/dev/null || true
    local ts
    ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '%s\n%s\n' "failed:${reason}" "${detail}" \
      > "$ERROR_DIR/${ts}-$$-${BRANCH_SHORT}.outcome.tmp" 2>/dev/null \
      && mv "$ERROR_DIR/${ts}-$$-${BRANCH_SHORT}.outcome.tmp" \
        "$ERROR_DIR/${ts}-$$-${BRANCH_SHORT}.outcome" 2>/dev/null || true
    {
      printf '%s\n' "# napkin distill error log"
      printf 'branch: %s\n' "${BRANCH:-unknown}"
      printf 'worktree: %s\n' "${WORKTREE:-unknown}"
      printf 'started: %s\n' "$ts"
      printf 'pid: %s\n' "$$"
      printf '\n%s wrapper preflight failed (%s): %s\n' "$ts" "$reason" "$detail"
    } > "$ERROR_DIR/${ts}-$$-${BRANCH_SHORT}.log" 2>/dev/null || true
    printf '%s failed:%s branch=%s %s\n' "$ts" "$reason" "${BRANCH:-unknown}" "$detail" \
      >> "$ERROR_DIR/failures.log" 2>/dev/null || true
  fi
  echo "distill-wrapper: ${detail:-preflight failed}" >&2
  exit 2
}

# coreutils timeout(1) is required for the agent task's hard wall-clock
# budget. macOS without `brew install coreutils` doesn't ship `timeout`
# at all; Homebrew installs it as `gtimeout` by default. Detect both
# names and prefer whichever is present so the wrapper works on Linux
# (`timeout`) and stock macOS-with-Homebrew-coreutils (`gtimeout`)
# without further configuration. Fail fast with an actionable error if
# neither is on PATH — silently routing through the no-timeout path
# would let a misbehaving agent leak the wrapper indefinitely
# (CI-A-1, CLEAN-A-1, SEC-A-3).
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"
if [ -z "$TIMEOUT_BIN" ]; then
  _timeout_msg="distill-wrapper: GNU coreutils timeout(1) not found on PATH (looked for 'timeout' and 'gtimeout'). Install coreutils (e.g. \`brew install coreutils\` on macOS) and re-run."
  # In mode B the helper has not run yet and the outcome/log helpers below
  # do not exist, so the forensic path is the preflight one — otherwise a
  # missing timeout(1) is a silently-dead distill.
  if [ "$DISTILL_MODE" = "B" ]; then
    mode_b_fail "workspace-build" "$_timeout_msg"
  fi
  echo "$_timeout_msg" >&2
  exit 2
fi

# SIGKILL escalation grace period: after timeout(1) sends SIGTERM at
# the budget boundary, wait this many seconds before escalating to
# SIGKILL. Without `-k` on the timeout invocation, escalation never
# happens — a SIGTERM-ignoring agent (a stuck-in-libc-syscall pi
# process, a tool subprocess that traps SIGTERM, OOM-killing-deadlock)
# would hang the wrapper indefinitely. 30s is comfortably longer than
# typical SIGTERM-handler shutdown paths and short enough that a
# stuck distill clears within ~30s+budget total. Per the methodology
# guide's never-deferrable magic-number rule.
#
# Tests can override via NAPKIN_DISTILL_TIMEOUT_KILL_GRACE_SECS so a
# SIGTERM-ignoring stub assertion completes within the test timeout
# budget without waiting the full 30s grace.
TIMEOUT_KILL_GRACE_SECS="${NAPKIN_DISTILL_TIMEOUT_KILL_GRACE_SECS:-30}"

# --- Build helper location and mode-B request check ------------------------
#
# Mode detection itself already happened at the top of this file (see
# "Mode detection (issue #173)"); the helper is INVOKED much later, after
# the cleanup trap is installed, so a helper that dies mid-build still has
# its partial worktree reclaimed by the trap (review round-1 adversarial
# blocking finding 4).
HELPER_SCRIPT="$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)/../create-workspace.mjs"
if [ "$DISTILL_MODE" = "B" ]; then
  if [ -z "$DISTILL_STATE_FILE" ] || [ -z "$ERROR_DIR" ] || \
     [ -z "$EXPECTED_CACHE_ROOT" ]; then
    mode_b_fail "workspace-build" "--request mode requires <stateFile> <errorDir> <cacheRoot>"
  fi
else
  VAULT="${1:-}"
  WORKTREE="${2:-}"
  BRANCH="${3:-}"
  SESSION_FORK="${4:-}"
  PROMPT="${5:-}"
  ERROR_DIR="${6:-}"
  MODEL="${7:-}"
  DEFAULT_BRANCH="${8:-main}"
  PARENT_CWD="${9:-}"
  # Required: the wrapper hard-fails at startup if absent or empty. The
  # production default (10 minutes) lives JS-side in
  # `getMaxDistillDurationMs` (extensions/distill/index.ts) so there's a
  # single source of truth for the default; duplicating it here would be
  # drift waiting to happen.
  MAX_DURATION_SECS="${10:-}"
  # SEC-2 / CORR-3: explicit cache root the worktree must live under.
  # Required: validated below after the lower-numbered positional args.
  EXPECTED_CACHE_ROOT="${11:-}"
  # #223: optional, so mode A callers that predate it stay valid. Mode B
  # supplies the same variable through the helper's --emit-env.
  DISTILL_SESSION_NAME="${12:-}"
fi
# Treat empty string as "use fallback", not "literal empty branch name".
# `:-{}` because `set -u` makes a bare "$DEFAULT_BRANCH" fatal in mode B,
# where the value arrives later from `--emit-env`.
if [ -z "${DEFAULT_BRANCH:-}" ]; then
  DEFAULT_BRANCH="main"
fi
# The argument-contract checks below are mode A's. In mode B the values
# arrive from `--emit-env` AFTER the trap is installed and the build has
# run, so the same checks are re-run there (see "Mode B: build, then
# populate the shared variables").
if [ "$DISTILL_MODE" = "A" ]; then
# parentCwd (arg 9) is required since POST-R6-CACHE: pi spawns at
# parentCwd to keep the system prompt's `<cwd>` section
# byte-identical to the parent's, preserving prompt-cache hits.
# Falling back silently to $WORKTREE (pre-R7) re-introduces the cache
# regression with no observable signal — hard-fail instead so any
# out-of-tree caller surfaces the contract violation immediately.
# (R7-PERF-7, R7-CI-6.)
if [ -z "$PARENT_CWD" ]; then
  echo "distill-wrapper: missing required argument 9 (parentCwd) — cache-preserving spawn requires the parent pi session's cwd" >&2
  exit 2
fi
# maxDurationSecs (arg 10) required: timeout(1) needs an explicit
# wall-clock budget. The JS side always passes
# Math.round(getMaxDistillDurationMs(config) / 1000); silently falling
# back to a hardcoded default would let two sources of truth drift.
if [ -z "$MAX_DURATION_SECS" ]; then
  echo "distill-wrapper: missing required argument 10 (maxDurationSecs) — timeout(1) wall-clock budget is mandatory; JS side derives it from distill.maxDurationMinutes config" >&2
  exit 2
fi
# expectedCacheRoot (arg 11) required: safe_rm_worktree's descendant
# check requires it; the JS side always passes resolveCacheRoot(vault)
# (the same function that built <worktree>'s parent dir). Validated
# AFTER parentCwd so positional-order error reporting matches arg
# numbering.
if [ -z "$EXPECTED_CACHE_ROOT" ]; then
  echo "distill-wrapper: missing required argument 11 (expectedCacheRoot) — safe_rm_worktree's descendant check requires the resolved XDG cache root" >&2
  exit 2
fi

if [ -z "$VAULT" ] || [ -z "$WORKTREE" ] || [ -z "$BRANCH" ] || \
   [ -z "$SESSION_FORK" ] || [ -z "$PROMPT" ] || [ -z "$ERROR_DIR" ]; then
  echo "distill-wrapper: missing required argument" >&2
  exit 2
fi
fi

# Validate maxDurationSecs is a positive integer. timeout(1) accepts
# decimal seconds and unit suffixes (`30s`, `5m`, `1h`); we restrict
# to integer seconds for predictability and to surface contract drift
# loud and early. A function because both modes must apply it: mode A
# right here, mode B after `--emit-env` populates the variable.
validate_max_duration() {
  case "${MAX_DURATION_SECS:-}" in
    ''|*[!0-9]*)
      _msg="distill-wrapper: maxDurationSecs (arg 10) must be a positive integer (got '${MAX_DURATION_SECS:-}')"
      if [ "$DISTILL_MODE" = "B" ]; then mode_b_fail "workspace-build" "$_msg"; fi
      echo "$_msg" >&2
      exit 2
      ;;
  esac
  if [ "$MAX_DURATION_SECS" -le 0 ]; then
    _msg="distill-wrapper: maxDurationSecs (arg 10) must be > 0 (got '$MAX_DURATION_SECS')"
    if [ "$DISTILL_MODE" = "B" ]; then mode_b_fail "workspace-build" "$_msg"; fi
    echo "$_msg" >&2
    exit 2
  fi
}
if [ "$DISTILL_MODE" = "A" ]; then
  validate_max_duration
fi

# Export so any subprocess (the agent's bash tool, downstream pi
# subprocesses) inherits the error dir for forensic logging.
export NAPKIN_DISTILL_ERROR_DIR="$ERROR_DIR"

# Defense-in-depth for CLEAN-11: the agent's `git -C {{worktreePath}}
# merge --no-edit {{defaultBranch}}` step would, without `--no-edit`,
# open `core.editor` on a clean auto-merge — the agent's bash tool
# has no TTY, so the editor would hang or fail. The prompt now passes
# `--no-edit`, but a future prompt revision (or an agent that crafts
# a `git pull` / `git revert` / `git commit -a` of its own) could
# still trip the same trap. `GIT_TERMINAL_PROMPT=0` makes git fail
# fast on credential prompts (push to a private origin without
# cached creds, etc.) instead of waiting for tty input. `GIT_EDITOR=true`
# substitutes a no-op for any editor invocation — git proceeds with
# whatever default message it composed instead of blocking on user
# input. Both apply to the wrapper, the agent's pi process, and any
# git subprocess launched from the agent's bash tool.
export GIT_TERMINAL_PROMPT=0
export GIT_EDITOR=true

# Compute error log path. `branch-short-hash` is the portion after `distill/`
# (already unique per invocation — hex nonce + epoch).
BRANCH_SHORT="${BRANCH#distill/}"
TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# Single fatal-error log per branch. The agent owns merge resolution
# end-to-end so there's no per-attempt 3-strike forensic to capture.
# The presence of *.log is the JS-side signal that the wrapper failed
# (R7-SC-3 + R8-CC-1). Lazily created on first `log_error` call.
ERROR_LOG="$ERROR_DIR/${TIMESTAMP}-$$-${BRANCH_SHORT}.log"
# Outcome sidecar (POST-CONV-5) — one-line classification of why the
# wrapper exited 0. The detached wrapper's exit status is unobservable
# to the parent (`stdio:ignore` + `unref()`); the filesystem is the
# only signal channel.
#
# JS-side runDistillWith poller dispatches UI severity per outcome class.
# See formatOutcomeNotification in extensions/distill/index.ts for the
# canonical mapping. Per the locked notification severity contract:
# merged-content → info; no-content → warning; merged-local → warning;
# failed:<reason> → error.
OUTCOME_PATH="$ERROR_DIR/${TIMESTAMP}-$$-${BRANCH_SHORT}.outcome"

# Pre-distill unresolved-conflict snapshot (CORR-1). Captured right before
# the agent runs (after START_SHA is recovered from meta.json) so the
# post-agent validate_no_unresolved_conflicts can distinguish
# agent-induced conflicts from pre-existing ones. A plain shell variable
# (no tmp file) — `git ls-files -u` output is small and the EXIT trap has
# nothing to clean up.
PRE_DISTILL_CONFLICT_FILES=""

# Lazy-create error log on first write. Empty file is the "no error" signal.
ERROR_LOG_TOUCHED=0
log_error() {
  if [ "$ERROR_LOG_TOUCHED" -eq 0 ]; then
    mkdir -p "$ERROR_DIR"
    {
      echo "# napkin distill error log"
      echo "branch: $BRANCH"
      echo "vault: $VAULT"
      echo "worktree: $WORKTREE"
      echo "started: $TIMESTAMP"
      echo "pid: $$"
      echo
    } >> "$ERROR_LOG"
    ERROR_LOG_TOUCHED=1
  fi
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$ERROR_LOG"
}

# Soft-warning entries are written to a separate `.warning.log` file
# (distinct from `.log` which is the fatal-error signal the JS-side
# `findDistillErrorLogForBranch` picks up). Used for observed-but-
# accepted invariant breaches the wrapper does NOT escalate to a
# `failed:*` outcome (e.g. agent committed multiple times to default
# without squashing — design.md "Mocked-pi behaviors" #6: accepted
# as `merged-content` but the squash-invariant is documented and
# worth logging for forensic clarity).
#
# Naming convention follows `<base>.warning.log`:
# `findDistillErrorLogForBranch` matches only the suffix
# `-<branchShort>.log`, so any sibling forensic file with a longer
# pre-`.log` suffix (e.g. `<base>.warning.log`) is naturally excluded
# from the JS-side fatal-failure poller.
WARNING_LOG="$ERROR_DIR/${TIMESTAMP}-$$-${BRANCH_SHORT}.warning.log"
WARNING_LOG_TOUCHED=0
log_warning() {
  if [ "$WARNING_LOG_TOUCHED" -eq 0 ]; then
    mkdir -p "$ERROR_DIR"
    {
      echo "# napkin distill warning log"
      echo "branch: $BRANCH"
      echo "vault: $VAULT"
      echo "worktree: $WORKTREE"
      echo "started: $TIMESTAMP"
      echo "pid: $$"
      echo
    } >> "$WARNING_LOG"
    WARNING_LOG_TOUCHED=1
  fi
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) WARNING: $*" >> "$WARNING_LOG"
}

# Capture the dangling commit SHA for forensic recovery (git gc grace period
# is 2 weeks by default; `git reflog` holds 90 days). Printed into the error
# log on any fatal failure path so the user can `git cat-file -p <sha>` to
# resurrect the distill's work.
record_dangling_sha() {
  local sha
  sha="$(git -C "$WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$sha" ]; then
    log_error "dangling distill commit SHA: $sha"
  fi
}

# Write the outcome sidecar (POST-CONV-5). The first line is the
# outcome class (one-token, machine-readable); subsequent lines
# (optional) are a human-readable recovery hint.
#
# Caller must invoke this immediately before any successful `exit 0`
# OR `exit 1` path. Idempotent: a double call rewrites the same file.
#
# JS-side parser (`findDistillOutcomeForBranch`) reads the first line
# as the outcome class for severity dispatch and exposes the remaining
# lines as a `recoveryHint?: string` for inclusion in the failure
# notification.
#
# Recovery hint is OPTIONAL because the happy-path classes
# (`merged-content`, `merged-local`, `no-content`) need no recovery
# action — only the `failed:<reason>` classes do.
#
# Atomicity (SEC-A-4): write to `<sidecar>.tmp` then `mv` to the final
# path. POSIX `rename(2)` is atomic on the same filesystem, so the
# JS-side poller (`findDistillOutcomeForBranch`) either sees the file
# absent or sees the complete contents — never a partial write where
# line 1 is present but line 2 (recovery hint) hasn't landed yet.
# Without this guard, the multi-line write path (two `printf`s into
# the same redirect) could race a poller that opens between the
# kernel's write of line 1 and line 2 and misclassify a failed
# distill as having no recovery hint.
write_outcome() {
  local class="$1"
  local recovery_hint="${2:-}"
  mkdir -p "$ERROR_DIR" 2>/dev/null || true
  local tmp="$OUTCOME_PATH.tmp"
  if [ -n "$recovery_hint" ]; then
    printf '%s\n%s\n' "$class" "$recovery_hint" > "$tmp" 2>/dev/null || {
      rm -f "$tmp" 2>/dev/null || true
      return 0
    }
  else
    printf '%s\n' "$class" > "$tmp" 2>/dev/null || {
      rm -f "$tmp" 2>/dev/null || true
      return 0
    }
  fi
  mv "$tmp" "$OUTCOME_PATH" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null || true
    return 0
  }
}

# Durable failure surface. The outcome sidecar is consumed by the parent
# session's poller when that session is still alive, but shutdown distills
# often finish after the parent is gone. Append one line here for the next
# session-start surface pass (extensions/distill/health-notify.ts); the
# line deliberately names both the outcome class and the dangling commit
# so the notification carries the recovery anchor without opening the
# forensic log first.
FAILURE_SURFACE_PATH="$ERROR_DIR/failures.log"
append_failure_surface() {
  local class="$1"
  local sha
  sha="$(git -C "$WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  if [ -z "$sha" ]; then
    sha="unknown"
  fi
  mkdir -p "$ERROR_DIR" 2>/dev/null || true
  printf '%s %s branch=%s dangling=%s\n'     "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$class" "$BRANCH" "$sha"     >> "$FAILURE_SURFACE_PATH" 2>/dev/null || true
}

# Mark the run as finished in meta.json before cleanup. The normal path
# removes the worktree immediately afterwards, so this marker is only
# observable when cleanup partially fails; it then lets the JS-side sweep
# distinguish a finished run from a live one even if the wrapper pid was
# never recorded or has been reused. Best-effort by design: cleanup must
# never be blocked by a metadata write.
mark_meta_finished() {
  [ -f "$META_PATH" ] || return 0
  local node_bin="${REAL_NODE:-}"
  if [ -z "$node_bin" ]; then
    node_bin="$(command -v node || true)"
  fi
  [ -n "$node_bin" ] || return 0
  local finished_at
  finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # Also write a sibling marker that no pid rewrite can overwrite. The meta
  # update below is useful schema evidence, but parent/wrapper metadata
  # rewrites are independent read-modify-write sequences; the one-way marker
  # is the race-proof terminal signal.
  local finished_tmp="$META_PATH.finished.tmp.$$"
  if printf '%s\n' "$finished_at" > "$finished_tmp" 2>/dev/null; then
    mv "$finished_tmp" "$META_PATH.finished" 2>/dev/null || rm -f "$finished_tmp" 2>/dev/null || true
  else
    rm -f "$finished_tmp" 2>/dev/null || true
  fi
  "$node_bin" -e '
    const fs = require("fs");
    const metaPath = process.argv[1];
    const finishedAt = process.argv[2];
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (meta && typeof meta === "object" && typeof meta.finishedAt !== "string") {
        meta.finishedAt = finishedAt;
        const tmp = metaPath + ".finished." + process.pid + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n");
        fs.renameSync(tmp, metaPath);
      }
    } catch {
      // Metadata is advisory; cleanup still proceeds without it.
    }
  ' "$META_PATH" "$finished_at" >/dev/null 2>&1 || true
}

# safe_rm_worktree <worktree_path> <expected_cache_root>
#
# Defense-in-depth path-safety guard before `rm -rf <worktree>`. The
# wrapper's primary defense is JS-side construction: `resolveCacheRoot`
# in distill-workspace.ts always builds worktrees under
# `<XDG_CACHE_HOME or ~/.cache>/napkin-distill/<vault-hash>/<branch-suffix>/`,
# and `git worktree remove --force <path>` refuses paths not registered
# as worktrees of the vault. But if either control failed (upstream
# refactor bug, malformed test fixture, future code path that passes
# a different path through), the bare `rm -rf "$worktree"` after
# `worktree remove` would run on whatever path was passed in —
# `rm -rf /etc` if the upstream was that broken (SEC-A-2).
#
# This guard adds the wrapper-side check: the worktree's canonical
# path must be a descendant of `<expected_cache_root>` (SEC-2 / CORR-3).
# A bug elsewhere that constructed a path like
# `/some/random/dir/napkin-distill/foo/bar` cannot bypass this check —
# even though it contains the napkin-distill segment, it isn't under
# the resolved root.
#
# `pwd -P` resolves symlinks (and is portable across BSD/GNU,
# unlike `readlink -f` which is GNU-only).
#
# Returns 0 on successful removal (or already-removed). Returns 1
# when the path didn't pass the safety guard — caller must log and
# proceed, never abort: salvage's contract is best-effort cleanup,
# and the outcome-write path matters more than perfectly cleaning up
# a malformed worktree path.
safe_rm_worktree() {
  local worktree="$1"
  local expected_cache_root="$2"
  if [ -z "$worktree" ]; then
    log_error "safe_rm_worktree: empty worktree path; refusing to rm-rf"
    return 1
  fi
  if [ ! -d "$worktree" ]; then
    # Already gone — nothing to do.
    return 0
  fi
  # Canonicalise to defeat symlink/relative-path tricks. `pwd -P`
  # yields the absolute physical path of the cwd; cd'ing into the
  # worktree first means we get its physical path even if the input
  # was a symlink.
  local resolved
  resolved="$(cd "$worktree" 2>/dev/null && pwd -P)" || resolved=""
  if [ -z "$resolved" ]; then
    log_error "safe_rm_worktree: could not resolve canonical path for '$worktree'; refusing to rm-rf"
    return 1
  fi
  # Resolve the cache root canonically too — if it's a symlink the
  # JS side might have given us the symlink's target via
  # `fs.realpathSync`, but defending against the case where it
  # didn't is cheap and removes a footgun.
  local resolved_root
  if [ -d "$expected_cache_root" ]; then
    resolved_root="$(cd "$expected_cache_root" 2>/dev/null && pwd -P)" || resolved_root=""
  else
    # Cache root may not exist yet (e.g. test scaffold that built
    # the worktree but never instantiated the parent vault-hash
    # dir). Fall back to the literal value — the prefix match
    # below still works on logically-equivalent absolute paths.
    resolved_root="$expected_cache_root"
  fi
  if [ -z "$resolved_root" ]; then
    log_error "safe_rm_worktree: could not resolve canonical path for cache root '$expected_cache_root'; refusing to rm-rf '$worktree'"
    return 1
  fi
  # Require `$resolved` to start with `$resolved_root/`. Trailing
  # slash on the prefix prevents a sibling-directory false-accept
  # like `/cache/napkin-distill/abc` matching `/cache/napkin-distill/abc-evil`.
  case "$resolved" in
    "$resolved_root"/*)
      rm -rf "$resolved" 2>/dev/null || true
      return 0
      ;;
    *)
      log_error "safe_rm_worktree: refusing to rm-rf '$resolved' (resolved from '$worktree') — not a descendant of expected cache root '$resolved_root'"
      return 1
      ;;
  esac
}

# salvage <vault> <worktree_path> <branch_name> <reason>
#
# Force-cleans the per-distill worktree and branch, validates the
# vault is back on its default branch, and writes a `failed:<reason>`
# outcome sidecar with a recovery hint. Per V3 verification
# (research/v2-v3-verification.md) the salvage path NEVER touches the
# main vault's commit history — the agent's mutations on main are
# trusted, and `git reset --hard $START_SHA` would silently destroy
# concurrent user commits in the autosave-while-editing scenario.
#
# Reason codes (must match the JS-side dispatch table):
#   markers-after-agent-exit
#   pre-existing-markers
#   internal-validator-error
#   head-not-on-default
#   agent-exit-nonzero
#   agent-timeout
#   divergent-history
#
# Cleanup operations are best-effort: a failed `worktree remove` or
# `branch -D` does NOT prevent the outcome write — the JS-side
# UI dispatch on the outcome class is the user-facing signal that
# matters.
#
# INVARIANT: write_outcome ALWAYS runs before any worktree-removal
# step in this function, mirroring the EXIT trap's ordering. The
# JS-side poller in runDistillWith watches the worktree path and
# calls findDistillOutcomeForBranch as soon as fs.existsSync returns
# false. If any worktree-removal step ran before write_outcome, the
# JS dispatch would surface a spurious 'terminated abnormally
# — no outcome record' warning instead of the correct
# 'failed:<reason>' notification. wrapper-invariant.test.ts pins
# this invariant for both the happy path (EXIT trap) and the
# salvage path (this function).
salvage() {
  local vault="$1"
  local worktree="$2"
  local branch="$3"
  local reason="$4"

  # cd out of the worktree so `git worktree remove --force` doesn't
  # refuse on "cwd inside worktree".
  cd "$vault" 2>/dev/null || cd /

  # Capture the worktree HEAD before cleanup deletes the branch ref. This
  # is the commit the user can inspect with git cat-file when recovering
  # content; it is also the dangling anchor written to the failure surface.
  local dangling_sha
  dangling_sha="$(git -C "$worktree" rev-parse HEAD 2>/dev/null || true)"

  # Compose recovery hint per reason. Each hint points the user at the
  # specific recovery action that fits the failure mode — the design
  # spec calls out `git revert HEAD --no-edit` and `git reflog` as the
  # primary recovery levers ("the dangling distill branch is
  # recoverable from `git reflog` for ~2 weeks").
  local hint
  case "$reason" in
    markers-after-agent-exit)
      hint="Unresolved merge conflicts landed in the vault. Inspect '$vault' and resolve them with 'git -C $vault mergetool' (or edit the conflicted files + 'git add' them), then commit the resolution. Distill content is recoverable from 'git -C $vault reflog' for ~90 days."
      ;;
    pre-existing-markers)
      hint="Unresolved merge conflicts were already present in the vault before this distill ran (likely from a prior failed merge or an in-progress manual merge). The agent did NOT introduce them, so this distill was rejected to avoid compounding the corruption. Inspect '$vault' (the error log lists the affected files) and resolve the merge manually — edit the conflicted files, 'git add' them, and commit. Once clean, re-run distill."
      ;;
    internal-validator-error)
      hint="The post-distill conflict validator could NOT run (git ls-files failed — likely a corrupt or unreadable vault git dir). The vault was NOT scanned for unresolved conflicts after the agent exited, so the wrapper cannot say whether the squash commit introduced a conflict state. Inspect '$vault' manually with 'git -C $vault status' and 'git -C $vault ls-files -u'; if clean, the squash is keepable, otherwise resolve the conflicts. Distill content is recoverable from 'git -C $vault reflog' for ~90 days."
      ;;
    head-not-on-default)
      hint="Vault HEAD is not on '$DEFAULT_BRANCH'. Run 'git -C $vault checkout $DEFAULT_BRANCH' before the next distill. Distill content is recoverable from 'git -C $vault reflog'."
      ;;
    agent-exit-nonzero)
      hint="Agent crashed before completing the distill. See the error log alongside this outcome for stderr. Distill content (if any) is recoverable from 'git -C $vault reflog'."
      ;;
    agent-timeout)
      hint="Agent task exceeded the maxDurationMinutes budget and was killed. Bump 'distill.maxDurationMinutes' in vault config.json if this happens repeatedly. Distill content (if any) is recoverable from 'git -C $vault reflog'."
      ;;
    push-not-landed)
      hint="The distill commit was produced in the worktree but origin/$DEFAULT_BRANCH does not contain it after the agent stopped (push rejected, unreachable, or never attempted). Inspect the dangling commit with 'git -C $vault cat-file -p $dangling_sha', then fetch origin, merge in a scratch worktree, re-squash, and push manually if the content should be kept. Never force-push."
      ;;
    uncommitted-worktree)
      hint="The agent exited with uncommitted or unintegrated changes in the distill worktree, so the wrapper could not prove a distill commit landed. Inspect the dangling worktree HEAD with 'git -C $vault cat-file -p $dangling_sha' and the forensic log; uncommitted copied files may need to be re-copied from the shared vault checkout."
      ;;
    divergent-history)
      hint="origin/$DEFAULT_BRANCH and local $DEFAULT_BRANCH have diverged — typically because someone (you or a teammate) pushed to origin from another clone before this distill ran. Less commonly, someone force-pushed there. Inspect with 'git -C $vault log origin/$DEFAULT_BRANCH..$DEFAULT_BRANCH' (your local commits not on origin) and 'git -C $vault log $DEFAULT_BRANCH..origin/$DEFAULT_BRANCH' (origin commits not local), then resolve by pulling-and-merging or by inspecting the divergence and choosing the right recovery (revert, manual merge, etc.). Distill content is recoverable from 'git -C $vault reflog' for ~90 days."
      ;;
    *)
      hint="Distill failed with an unrecognised reason. See the error log for diagnostics. Distill content (if any) is recoverable from 'git -C $vault reflog'."
      ;;
  esac

  if [ -n "$dangling_sha" ]; then
    hint="$hint Dangling commit: $dangling_sha."
  fi

  # Write the outcome BEFORE any worktree-removal step. Pins the
  # function-level invariant noted above.
  write_outcome "failed:$reason" "$hint"
  append_failure_surface "failed:$reason"

  # Verify HEAD is on default. Per V3, the salvage path NEVER moves
  # HEAD on the user's behalf — if the user manually checked out a
  # different branch mid-distill, that's their state, not ours to
  # rewrite. Log a critical-error so it surfaces in the failure
  # notification, but don't `git checkout`.
  local vault_head
  vault_head="$(git -C "$vault" symbolic-ref --short HEAD 2>/dev/null || true)"
  if [ -z "$vault_head" ]; then
    log_error "salvage: vault HEAD is detached after agent exit; user must checkout '$DEFAULT_BRANCH' manually before next distill"
  elif [ "$vault_head" != "$DEFAULT_BRANCH" ]; then
    log_error "salvage: vault HEAD is '$vault_head' after agent exit (expected '$DEFAULT_BRANCH'); not rewriting per never-touch-main lockdown"
  fi

  # Force-remove worktree. Ignore errors (already gone, never created,
  # other concurrent salvage racing).
  if [ -d "$worktree" ]; then
    git -C "$vault" worktree remove --force "$worktree" 2>/dev/null || true
  fi
  # Belt-and-braces: gitignored shim survives `worktree remove --force`.
  # rm -rf the leaf if anything's left (POST-CONV-3 pattern). Routed
  # through safe_rm_worktree so an upstream bug that passed a non-
  # napkin-distill path can't escalate to `rm -rf /etc`-class damage
  # via this code path (SEC-A-2 defense-in-depth). Pass
  # EXPECTED_CACHE_ROOT so safe_rm_worktree's descendant check
  # (SEC-2 / CORR-3) verifies the worktree is under the cache root.
  if [ -d "$worktree" ]; then
    safe_rm_worktree "$worktree" "$EXPECTED_CACHE_ROOT" || true
  fi
  # Prune any stale worktree entry whose dir is gone.
  git -C "$vault" worktree prune 2>/dev/null || true
  # Force-delete branch. -D because squash-merge leaves the branch
  # marked as unmerged.
  git -C "$vault" branch -D "$branch" 2>/dev/null || true
  # Best-effort rmdir of the parent vault-hash dir — succeeds when
  # this was the last distill (POST-CONV-4 pattern).
  rmdir "$(dirname "$worktree")" 2>/dev/null || true
}


# --- Post-agent-exit validation helpers (PR #12 A3) -------------------------
#
# Each helper inspects the vault's post-agent state and returns 0 (pass) or
# 1 (fail). Diagnostics go to the error log on failure so the user can see
# what tripped the validator. Helpers are intentionally side-effect-free
# beyond logging — the salvage path (A4) is the only thing that mutates
# the worktree/branch on validation failure.

# validate_no_unresolved_conflicts <vault> <pre_conflict_files>
#
# Checks the vault for UNRESOLVED MERGE CONFLICTS via the authoritative
# git index state (`git ls-files -u`: entries with stages 1/2/3 exist
# only during an unresolved merge) and classifies any conflicts against
# the pre-distill snapshot captured just before the agent ran:
#
#   pass (rc 0) — no unresolved conflicts post-distill
#   fail rc 1   — at least one NEW conflict path (agent-induced)
#   fail rc 2   — only pre-existing conflict paths (NOT agent-induced —
#                 the user's vault was already mid-merge; the agent
#                 didn't make it worse)
#   fail rc 3   — validator could not run (git ls-files failed);
#                 internal-validator-error (graceful degradation; do
#                 NOT blame the agent for state nobody observed)
#
# rc 1 takes priority when both new and pre-existing conflicts are
# present: the agent's run made things worse, which is the dominant
# signal even if it didn't touch the pre-existing files.
#
# Why the index state instead of scanning file contents (CORR-A-1,
# SEC-A-7, issue #95): a REAL merge conflict is recorded in the index
# by git itself — no regex can beat that signal. A documented conflict
# EXAMPLE inside a fenced code block is ordinary committed content, not
# an unmerged index entry, so it can never false-positive a distill.
# The old content scan needed fence-aware parsing precisely because it
# grepped marker TEXT anywhere in tracked *.md files, which is
# inherently ambiguous with documentation.
#
# `git ls-files -u` emits three entries per conflicted path (stages
# 1/2/3); `cut -f2` isolates the path column and `sort -u` dedupes.
# The caller passes the pre-distill snapshot as a newline-separated
# path list (empty string when none was captured), and /dev/null when
# the pre-capture failed, which collapses to "every post conflict is
# NEW" and routes to failed:markers-after-agent-exit.
validate_no_unresolved_conflicts() {
  local vault="$1"
  local pre_files="$2"
  if [ -z "$vault" ]; then
    log_error "validate_no_unresolved_conflicts: <vault> is required"
    return 3
  fi

  local post_files post_rc
  # `ls-files -u` exit status is load-bearing: a git failure must route
  # to rc 3 (internal-validator-error), NOT be mistaken for "no
  # conflicts" (empty output). The pipe to cut/sort would mask git's
  # exit code (the last command's status wins), so capture it first.
  post_files="$(git -C "$vault" ls-files -u 2>/dev/null)"
  post_rc=$?
  if [ "$post_rc" -ne 0 ]; then
    log_error "validate_no_unresolved_conflicts: git ls-files failed (rc $post_rc) — cannot scan vault for unresolved conflicts; routing to internal-validator-error (NOT markers-after-agent-exit) to avoid misattributing unobserved state to the agent"
    return 3
  fi
  post_files="$(printf '%s\n' "$post_files" | cut -f2 | sort -u)"
  if [ -z "$post_files" ]; then
    # No unresolved conflicts post-distill = pass.
    return 0
  fi

  # Diff against the pre-distill snapshot. `comm` requires sorted input;
  # /dev/null as pre collapses to "every post conflict is NEW".
  local new_conflicts pre_existing_conflicts
  new_conflicts="$(comm -23 <(printf '%s\n' "$post_files") <(printf '%s\n' "$pre_files" 2>/dev/null | sort -u) 2>/dev/null || printf '%s\n' "$post_files")"
  pre_existing_conflicts="$(comm -12 <(printf '%s\n' "$post_files") <(printf '%s\n' "$pre_files" 2>/dev/null | sort -u) 2>/dev/null || true)"

  if [ -n "$new_conflicts" ]; then
    # Agent-induced conflicts present (alone or alongside pre-existing).
    # Dominant signal: the run made things worse.
    log_error "validate_no_unresolved_conflicts: NEW unresolved merge conflicts (agent-induced) in vault \`$vault\`:"
    while IFS= read -r file; do
      [ -n "$file" ] && log_error "  $vault/$file"
    done <<< "$new_conflicts"
    if [ -n "$pre_existing_conflicts" ]; then
      log_error "validate_no_unresolved_conflicts: also pre-existing conflicts (present before agent ran) in:"
      while IFS= read -r file; do
        [ -n "$file" ] && log_error "  $vault/$file"
      done <<< "$pre_existing_conflicts"
    fi
    return 1
  fi

  # Only pre-existing conflicts post-distill — the agent didn't touch
  # those files (or touched them but didn't make things worse). Not
  # agent-induced; route to a different reason code so the user can
  # resolve the merge manually.
  log_error "validate_no_unresolved_conflicts: pre-existing unresolved merge conflicts (NOT agent-induced) in vault \`$vault\`:"
  while IFS= read -r file; do
    [ -n "$file" ] && log_error "  $vault/$file"
  done <<< "$pre_existing_conflicts"
  return 2
}

# validate_head_on_default <vault> <default_branch>
#
# Confirms the vault's HEAD is the symbolic ref `refs/heads/<default>`.
# Per V3 verification (research/v2-v3-verification.md), use
# `git symbolic-ref --short HEAD` — it returns the short branch name on
# a normal checkout and exits non-zero on detached HEAD. The other two
# options (`branch --show-current` returns empty on detached;
# `rev-parse --abbrev-ref HEAD` returns literal `HEAD` on detached)
# silently false-positive.
#
# Returns 0 (pass) when HEAD == default. Returns 1 (fail) on any other
# state, including detached HEAD. Refusing to act on detached HEAD is
# correct: the agent should have exited with HEAD on default after
# step 8, and the wrapper must not silently accept a vault in the
# wrong state.
validate_head_on_default() {
  local vault="$1"
  local default="$2"
  local head
  head="$(git -C "$vault" symbolic-ref --short HEAD 2>/dev/null || true)"
  if [ -z "$head" ]; then
    log_error "validate_head_on_default: vault HEAD is detached (not on a branch); expected '$default'"
    return 1
  fi
  if [ "$head" != "$default" ]; then
    log_error "validate_head_on_default: vault HEAD is '$head', expected '$default'"
    return 1
  fi
  return 0
}

# validate_commit_count <vault> <start_sha>
#
# Prints (to stdout) the number of commits on the vault's current HEAD
# since `<start_sha>` (exclusive). Returns 0 unless the rev-list call
# itself fails (which would be a hard error — startSha must be reachable
# from HEAD or the wrapper's invariants are broken).
#
# Used by the wrapper to dispatch among:
#   - 0 commits   -> no-content (agent ran but produced nothing)
#   - 1+ commits  -> merged-content / merged-local (agent landed work)
#
# This is intentionally a count, not a boolean: future telemetry
# (POST-CONV-7-TELEM) wants the number for outcome distribution
# analysis. The wrapper's own dispatch only needs `>= 1`.
#
# Rev-list semantics: `<start_sha>..HEAD` includes commits reachable
# from HEAD that are NOT reachable from start_sha. If main moved since
# distill spawn (concurrent user commit + agent's squash), both are
# counted — acceptable looseness for the no-content vs has-content
# dispatch (we err on the side of "has content").
validate_commit_count() {
  local vault="$1"
  local start_sha="$2"
  local count
  count="$(git -C "$vault" rev-list --count "$start_sha..HEAD" 2>/dev/null || true)"
  if [ -z "$count" ]; then
    log_error "validate_commit_count: git rev-list failed for $start_sha..HEAD in $vault"
    return 1
  fi
  printf '%s\n' "$count"
  return 0
}

# detect_local_only <worktree> <default_branch> <distill_sha>
#
# Legacy helper name retained for the wrapper's dispatch table, but the
# integration contract is now origin-first: when origin exists, success is
# not "local fast-forward pending"; success is exactly that
# `origin/<default_branch>` contains the squash commit the agent produced
# in the worktree. The shared vault checkout is intentionally irrelevant
# here — the vault's own sync brings it forward after the push.
#
# Return codes:
#   0 — origin is configured AND `origin/<default>` contains <distill_sha>
#       (verified after a fresh fetch). This is `merged-content`.
#   1 — no origin configured. Caller uses the legacy local integration path
#       and may classify a landed commit as `merged-local`.
#   2 — origin is configured but does NOT contain <distill_sha>. The agent
#       either never pushed or exhausted its non-fast-forward retries; caller
#       classifies `failed:push-not-landed`.
#   3 — verification itself failed (fetch failed or the remote-tracking ref
#       is unavailable). Caller also classifies `failed:push-not-landed`
#       because success cannot be proven; the forensic log carries the
#       underlying git diagnostic.
detect_local_only() {
  local worktree="$1"
  local default="$2"
  local distill_sha="$3"

  if ! git -C "$worktree" remote get-url origin >/dev/null 2>&1; then
    return 1
  fi
  if [ -z "$distill_sha" ]; then
    log_error "detect_local_only: empty distill sha; cannot verify origin/$default integration"
    return 3
  fi
  if ! git -C "$worktree" fetch origin "$default" >/dev/null 2>&1; then
    log_error "detect_local_only: git fetch origin $default failed in worktree; cannot verify whether origin contains distill commit $distill_sha"
    return 3
  fi
  local remote_sha
  remote_sha="$(git -C "$worktree" rev-parse "origin/$default" 2>/dev/null || true)"
  if [ -z "$remote_sha" ]; then
    log_error "detect_local_only: origin/$default unavailable after fetch; cannot verify distill commit $distill_sha"
    return 3
  fi
  if git -C "$worktree" merge-base --is-ancestor "$distill_sha" "origin/$default"; then
    return 0
  fi
  log_error "detect_local_only: origin/$default at $remote_sha does not contain distill commit $distill_sha"
  return 2
}


# Trap-based cleanup: always remove the worktree + branch on exit (success or
# failure). `git worktree remove --force` also handles partially-initialized
# worktrees. Errors from cleanup are logged but don't affect our exit status.
#
# PR #12 cleanup is unchanged from PR #11: agent SHOULD do its own cleanup
# in step 10 of the prompt, but the wrapper's trap is the safety net for
# any path the agent didn't reach (timeout, crash, error, salvage). Idempotent
# against the agent having already removed the worktree (`git worktree
# remove` errors on a missing path; we discard the error).
cleanup() {
  local rc=$?
  # Ownership gate (N4): in mode B the run-state names the wrapper that owns
  # the run. When it names someone else, this process is a losing duplicate
  # (or a replay) and every destructive step below would hit the OWNER's
  # workspace. Decide once, here, before anything else runs.
  if [ "$DISTILL_MODE" = "B" ] && [ -f "${DISTILL_STATE_FILE:-}" ]; then
    local owner_pid=""
    local owner_node="${REAL_NODE:-}"
    if [ -z "$owner_node" ]; then
      owner_node="$(command -v node || true)"
    fi
    if [ -n "$owner_node" ]; then
      owner_pid="$("$owner_node" -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(s.wrapperPid || "")); } catch { /* unreadable: no proof of ownership either way */ }' "$DISTILL_STATE_FILE" 2>/dev/null || true)"
    fi
    if [ -n "$owner_pid" ] && [ "$owner_pid" != "$$" ]; then
      FOREIGN_RUN=1
    elif [ -z "$owner_pid" ] && [ ! -e "${WORKTREE:-}/.napkin/distill/meta.json" ]; then
      # F4 (round-2 adversarial): ownership could not be established (no
      # node, unreadable record) and no meta.json proves this wrapper built
      # anything. Fail CLOSED — delete nothing. A leaked worktree is
      # recoverable by the sweep; deleting another run's live one is not.
      FOREIGN_RUN=1
    fi
  fi
  # Record terminal state before any removal step. If removal fails, the
  # sweep can still prove this wrapper finished instead of relying on pid
  # liveness alone.
  if [ "$FOREIGN_RUN" -eq 0 ]; then
    mark_meta_finished
  fi
  # Run-state terminal transition (#173, mode B only): mirror the terminal
  # signal into the run-state file so the sweep can reclaim crashed builds
  # and garbage-collect terminal records. Best-effort — the outcome sidecar
  # and meta.finishedAt remain the primary terminal signals, and a missing
  # write is covered by the sweep's dead-pid recovery.
  if [ "$FOREIGN_RUN" -eq 0 ] && [ -n "${DISTILL_STATE_FILE:-}" ] && [ -f "$DISTILL_STATE_FILE" ] && [ -f "$HELPER_SCRIPT" ]; then
    local term_node="${NAPKIN_DISTILL_NODE:-}"
    if [ -z "$term_node" ] || ! "$term_node" --version >/dev/null 2>&1; then
      term_node="$(command -v node || true)"
    fi
    if [ -n "$term_node" ]; then
      local outcome_class=""
      if [ -f "$OUTCOME_PATH" ]; then
        outcome_class="$(head -n 1 "$OUTCOME_PATH" 2>/dev/null || true)"
      fi
      local new_state="finished"
      case "$outcome_class" in
        failed:*|"") new_state="failed" ;;
        *) new_state="finished" ;;
      esac
      "$term_node" "$HELPER_SCRIPT" --transition "$DISTILL_STATE_FILE" "$new_state" "$outcome_class" >/dev/null 2>&1 || true
    fi
  fi
  # Foreign run (N4): we lost the lock or the request already left
  # `queued`. Touch NOTHING — not the worktree, not the branch, not the
  # state (already skipped above by the same flag), not the parent dir.
  if [ "$FOREIGN_RUN" -eq 1 ]; then
    exit "$rc"
  fi
  # cd out of the worktree before removing it, otherwise git refuses.
  # `${VAULT:-/}` because mode B may reach the trap before the build
  # populated VAULT (N2).
  cd "${VAULT:-/}" 2>/dev/null || cd /
  # An ops run has no worktree and no branch (#179 review F10): its scratch
  # is a plain directory, removed below; no git runs here for it. PIPELINE
  # arrives with --emit-env, so a mode-B run that fails before the build
  # finished still runs the worktree teardown below; on a scratch path it
  # is a no-op (no registration, no branch) — #179 round-2 R5.
  local is_ops=0
  if [ "${PIPELINE:-worktree}" = "ops" ]; then
    is_ops=1
  fi
  if [ "$is_ops" -eq 0 ] && [ -n "${VAULT:-}" ] && [ -n "${WORKTREE:-}" ] && [ -d "$WORKTREE" ]; then
    git -C "$VAULT" worktree remove --force "$WORKTREE" 2>/dev/null || true
  fi
  # In production this fires on every exit because the gitignored
  # .napkin/distill/ shim survives `git worktree remove --force`. The
  # `[ -d ]` guard is defensive against future scenarios where the shim
  # is removed before this point. Mirrors cleanupDistillWorkspace's
  # contract in distill-workspace.ts. Routed through
  # safe_rm_worktree so an upstream bug that passed a non-napkin-distill
  # path can't escalate to `rm -rf /etc`-class damage via this code
  # path (SEC-A-2 defense-in-depth). Pass EXPECTED_CACHE_ROOT so
  # safe_rm_worktree's descendant check (SEC-2 / CORR-3) verifies the
  # worktree is under the cache root.
  # An ops run blocked on a conflict keeps its scratch for --continue
  # (#179 review A2); the sweep reclaims it after the kept window.
  if [ -n "${WORKTREE:-}" ] && [ -d "$WORKTREE" ] && [ "${OPS_KEEP_SCRATCH:-0}" != "1" ]; then
    safe_rm_worktree "$WORKTREE" "${EXPECTED_CACHE_ROOT:-}" || true
  fi
  if [ "$is_ops" -eq 0 ] && [ -n "${VAULT:-}" ]; then
    # Prune in case the worktree entry is stale but the dir is gone.
    git -C "$VAULT" worktree prune 2>/dev/null || true
    # -D (force) because the distill branch is never marked "merged" (we
    # use squash merge on main, which leaves the branch dangling).
    if [ -n "${BRANCH:-}" ]; then
      git -C "$VAULT" branch -D "$BRANCH" 2>/dev/null || true
    fi
  fi
  # Best-effort rmdir of the parent vault-hash dir — succeeds when this
  # was the last distill for the vault. ENOTEMPTY (other concurrent
  # distills) and ENOENT (race) are both expected and benign.
  if [ -n "${WORKTREE:-}" ]; then
    rmdir "$(dirname "$WORKTREE")" 2>/dev/null || true
  fi
  # The pre-distill conflict snapshot is a plain variable — nothing to
  # clean up on exit (the old mktemp-backed marker snapshot file is gone;
  # issue #95 simplification).
  # SEC-2 R3: pi_stderr is the agent's stderr capture file (allocated
  # via mktemp before invoking pi). Normal-path cleanup happens inline
  # at the post-agent block, but a SIGTERM-on-grace, OOM kill, or any
  # crash before that block leaves the file orphaned in $TMPDIR. The
  # EXIT trap doesn't fire on SIGKILL (kernel-enforced) but DOES fire
  # on SIGTERM grace and on every normal exit — register the cleanup
  # here for defense-in-depth. Empty string when pi was skipped
  # (NAPKIN_DISTILL_SKIP_PI=1) or we crashed before the mktemp.
  if [ -n "${pi_stderr:-}" ]; then
    rm -f "$pi_stderr" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT

# --- Mode B: build, then populate the shared variables (issue #173) ---------
#
# Runs AFTER the trap above on purpose: the helper can die at any point
# inside `git worktree add` or the session fork, and the trap's
# worktree/branch teardown is the only thing that reclaims the debris.
# WORKTREE and BRANCH are already set (derived from the state-file name
# and the cache root at the top of this file), so the trap is meaningful
# even before the helper says a word.
if [ "$DISTILL_MODE" = "B" ]; then
  if [ ! -f "$DISTILL_STATE_FILE" ]; then
    mode_b_fail "workspace-build" "run-state file missing or unreadable at $DISTILL_STATE_FILE"
  fi
  # Resolve the node runtime for the helper: prefer the very binary pi
  # itself runs on (handed down as NAPKIN_DISTILL_NODE — version-manager
  # and stripped-PATH proof), fall back to PATH lookup.
  NODE_BIN="${NAPKIN_DISTILL_NODE:-}"
  if [ -z "$NODE_BIN" ] || ! "$NODE_BIN" --version >/dev/null 2>&1; then
    NODE_BIN="$(command -v node || true)"
  fi
  if [ -z "$NODE_BIN" ] || ! "$NODE_BIN" --version >/dev/null 2>&1; then
    mode_b_fail "workspace-build" "no runnable node runtime for the build helper (NAPKIN_DISTILL_NODE='${NAPKIN_DISTILL_NODE:-}')"
  fi
  if [ ! -f "$HELPER_SCRIPT" ]; then
    mode_b_fail "workspace-build" "build helper not found at $HELPER_SCRIPT (broken installation?)"
  fi
  # The helper writes meta.json with this shell's pid as the run's liveness
  # token — one continuous owner from build through agent phase.
  export NAPKIN_DISTILL_WRAPPER_PID=$$
  # Hold the wrapper's own stdout/stderr out of the way: pi spawned us with
  # stdio=ignore, and the helper's diagnostics belong in the forensic log
  # the helper writes, not on a discarded fd.
  # Snapshot of the outcome directory BEFORE the helper runs, so the
  # fallback below can tell "the helper reported its own failure" from
  # "the helper died without saying anything" (N3).
  # Count, don't regex: a glob keeps `$BRANCH_SHORT` expanded (an earlier
  # revision single-quoted the pattern, so it searched for the literal text
  # and always matched nothing — which made this fallback fire on top of the
  # helper's own report, producing two outcomes for one failure).
  _outcome_count_before="$(find "$ERROR_DIR" -maxdepth 1 -name "*-$BRANCH_SHORT.outcome" -print 2>/dev/null | wc -l | tr -d ' ')"
  "$NODE_BIN" "$HELPER_SCRIPT" "$DISTILL_STATE_FILE"
  helper_rc=$?
  if [ "$helper_rc" -eq 75 ]; then
    # NOT_OWNER_EXIT: another builder owns this request. Stay completely
    # silent — no outcome, no ledger line, no state transition, no cleanup
    # of the owner's workspace (N4).
    FOREIGN_RUN=1
    exit 75
  fi
  if [ "$helper_rc" -ne 0 ]; then
    # Did the helper report a failure of its own? If not — SIGKILL/OOM
    # during `git worktree add`, a crash before its first forensic write —
    # nothing else will ever tell the user or the ledger (N3). Write the
    # same artifacts a helper failure writes, then let the trap reclaim
    # what a mid-build death left behind.
    _outcome_count_after="$(find "$ERROR_DIR" -maxdepth 1 -name "*-$BRANCH_SHORT.outcome" -print 2>/dev/null | wc -l | tr -d ' ')"
    if [ "$_outcome_count_after" = "$_outcome_count_before" ]; then
      mode_b_fail "workspace-build" "the build helper exited with status $helper_rc without writing an outcome (killed, out of memory, or crashed before its first forensic write)"
    fi
    exit "$helper_rc"
  fi
  # Populate the same variables mode A reads positionally. The helper
  # (owner of the run-state schema) emits shell-quoted assignments; eval
  # is safe here because both sides of the channel are this package.
  env_dump="$("$NODE_BIN" "$HELPER_SCRIPT" --emit-env "$DISTILL_STATE_FILE")" || env_dump=""
  if [ -z "$env_dump" ]; then
    # WORKTREE/BRANCH are set, so the trap tears down whatever the build
    # managed to create before this point.
    mode_b_fail "workspace-build" "build helper produced no environment (state file unreadable or build incomplete)"
  fi
  eval "$env_dump"

  # Cross-checks against the values this shell derived from its own
  # positional arguments. The helper validated the record it read; this
  # validates that the record describes THIS run, so a swapped or
  # tampered state file cannot point the wrapper at another worktree
  # (review round-1 adversarial finding: emit-env trusted the file).
  _derived_suffix="${DISTILL_STATE_FILE##*/}"
  _derived_suffix="${_derived_suffix%.request.json}"
  if [ "$BRANCH" != "distill/${_derived_suffix}" ]; then
    log_error "mode B cross-check failed: state file branch '$BRANCH' does not match its name 'distill/${_derived_suffix}'"
    write_outcome "failed:workspace-build" "The run-state record does not describe the run this wrapper was started for; refusing to continue."
    exit 1
  fi
  # Compare against the POSITIONAL cache root, not the emitted copy: the
  # emitted one comes from the same record as the worktree, so checking the
  # record against itself would be circular (N6).
  if [ "$EXPECTED_CACHE_ROOT" != "$MODE_B_CACHE_ROOT" ]; then
    log_error "mode B cross-check failed: record cache root '$EXPECTED_CACHE_ROOT' is not the one pi passed '$MODE_B_CACHE_ROOT'"
    write_outcome "failed:workspace-build" "The run-state record names a different cache root than the parent passed; refusing to continue."
    exit 1
  fi
  if [ "$WORKTREE" != "$MODE_B_CACHE_ROOT/$_derived_suffix" ]; then
    log_error "mode B cross-check failed: worktree '$WORKTREE' is not '$MODE_B_CACHE_ROOT/$_derived_suffix' (the parent's cache root)"
    write_outcome "failed:workspace-build" "The run-state record names a worktree outside the parent's cache root; refusing to continue."
    exit 1
  fi
  if [ -n "$MODE_B_VAULT" ] && [ "$VAULT" != "$MODE_B_VAULT" ]; then
    log_error "mode B cross-check failed: record vault '$VAULT' is not the one pi passed '$MODE_B_VAULT'"
    write_outcome "failed:workspace-build" "The run-state record names a different vault than the parent passed; refusing to continue."
    exit 1
  fi
  if [ "$ERROR_DIR" != "$MODE_B_ERROR_DIR" ]; then
    log_error "mode B cross-check failed: error dir '$ERROR_DIR' does not match the positional '$MODE_B_ERROR_DIR'"
    write_outcome "failed:workspace-build" "The run-state record names a different error dir than the parent passed; refusing to continue."
    exit 1
  fi
  # The fork must live inside the worktree the agent will run in.
  case "$SESSION_FORK" in
    "$WORKTREE"/*) : ;;
    *)
      log_error "mode B cross-check failed: session fork '$SESSION_FORK' is not inside '$WORKTREE'"
      write_outcome "failed:workspace-build" "The run-state record names a session fork outside its worktree; refusing to continue."
      exit 1
      ;;
  esac
  # Same argument-contract validation mode A applies, now that the values
  # exist.
  if [ -z "$VAULT" ] || [ -z "$WORKTREE" ] || [ -z "$BRANCH" ] || \
     [ -z "$SESSION_FORK" ] || [ -z "$PROMPT" ] || [ -z "$ERROR_DIR" ]; then
    log_error "mode B produced an incomplete environment (missing vault/worktree/branch/sessionFork/prompt/errorDir)"
    write_outcome "failed:workspace-build" "The build helper's environment is incomplete; refusing to run the agent."
    exit 1
  fi
  validate_max_duration
fi

# --- Update meta.json's pid to OUR pid ($$) -----------------------------------
#
# createDistillWorkspace() writes meta.json before this wrapper starts, with
# `pid` set to the parent pi session's pid — a pre-spawn placeholder. For
# liveness checks in `getActiveDistills` / `cleanupStaleWorktrees` to be
# accurate, the recorded pid must track THIS wrapper's lifetime: when this
# process dies, the worktree is defunct; when it runs, the worktree is live.
# Rewrite the pid field in place before doing anything else.
#
# The JSON is produced by node's JSON.stringify(obj, null, 2), so the `pid`
# line always has the shape `  "pid": <number>,`. A targeted sed replaces
# just that line. We use a temp file + mv for atomicity (cheap since it's
# same-filesystem).
META_PATH="$WORKTREE/.napkin/distill/meta.json"
if [ -f "$META_PATH" ]; then
  META_TMP="$META_PATH.tmp.$$"
  if sed -E "s/(\"pid\":[[:space:]]*)[0-9]+/\1$$/" "$META_PATH" > "$META_TMP"; then
    mv "$META_TMP" "$META_PATH"
  else
    rm -f "$META_TMP"
    log_error "failed to rewrite meta.json pid to wrapper pid ($$)"
  fi
fi

# Extract startSha from meta.json — used by record_dangling_sha and
# (in A3) by validate_commit_count to confirm the agent landed at
# least one commit beyond pre-distill HEAD.
#
# Use node for parsing instead of sed: a regex on JSON is fragile
# against future shape changes (multi-line values, embedded commas,
# nested objects) and would silently degrade to an empty extraction
# on shape drift. Node is normally on PATH inside the wrapper because
# pi-bun spawned us; the same JSON parser the JS side wrote with is
# the most robust reader.
#
# Hard-fail with a clear diagnostic if node is missing or unrunnable
# rather than letting the meta-missing-startSha hard-fail downstream
# mislead the user (R13-CI-1 / R13-CC-3).
REAL_NODE="${NAPKIN_DISTILL_NODE:-}"
if [ -z "$REAL_NODE" ] || ! "$REAL_NODE" --version >/dev/null 2>&1; then
  REAL_NODE="$(command -v node || true)"
fi
if [ -z "$REAL_NODE" ]; then
  log_error "node binary not found on wrapper PATH; required for startSha extraction. Set PATH to include node before launching pi."
  log_error "  PATH=$PATH"
  exit 1
fi
if ! "$REAL_NODE" --version >/dev/null 2>&1; then
  log_error "node binary not runnable on wrapper PATH (resolved to '$REAL_NODE'); shebang or binary issue."
  log_error "  PATH=$PATH"
  exit 1
fi

START_SHA=""
if [ -f "$META_PATH" ]; then
  START_SHA="$("$REAL_NODE" -e 'try { const d = require(process.argv[1]); process.stdout.write(d.startSha || ""); } catch { /* swallow — empty START_SHA triggers the hard-fail below */ }' "$META_PATH" 2>/dev/null || true)"
fi

# Hard-fail when startSha can't be recovered (consistent with PR #11).
if [ -z "$START_SHA" ]; then
  log_error "meta.json missing startSha; refusing to proceed (worktree from incompatible pi-napkin version?)"
  exit 1
fi

# Testing hook: halt right after the meta-pid rewrite so integration tests
# can inspect the updated meta.json before the cleanup trap removes the
# worktree. Clears the EXIT trap so cleanup is skipped.
if [ "${NAPKIN_DISTILL_HALT_AFTER_META:-}" = "1" ]; then
  trap - EXIT
  exit 0
fi

# --- Ops pipeline (issue #176): scratch directory + napkin land ------------
#
# r3 §9 Q1 (a'), Q2, Q7 (c), Q10 (a). The helper built a plain scratch
# directory at $WORKTREE instead of a git worktree: it holds the session
# fork, meta.json and the shim under .napkin/distill/ (which the fence
# keeps read-only), and the child's ops file. The child resumes the
# session at the parent's cwd (cache parity), reads the main vault, writes
# <scratch>/ops.json and runs `napkin land`, which is the only writer of
# the vault: commit (a) carries the main checkout's uncommitted files,
# commit (b) the ops, and the push is the compare-and-swap.
#
# After the child exits the wrapper decides from the vault, not from the
# child's word:
#   landed   a commit with `Distill-Run: $RUN_ID` is on the default branch
#            (`napkin land --status --run`) -> merged-content / merged-local
#   pending  land is blocked on a conflict the child did not resolve
#            -> failed:land-conflict (the ops file is kept in the error dir)
#   neither  the wrapper runs the final land itself, deterministically:
#            the child's ops file when it wrote one, else an empty op list so
#            commit (a) still lands; `nothing to land` -> no-content.
# An ops run never reaches the worktree code below this block.
if [ "$PIPELINE" = "ops" ]; then
  SCRATCH="$WORKTREE"
  OPS_FILE="$SCRATCH/ops.json"
  OPS_INTERNAL_DIR="$SCRATCH/.napkin/distill"
  # napkin land derives the vault's prefix inside the repo by comparing the
  # path it is given with git's (physical) top level, so a vault reached
  # through a symlink (macOS /var -> /private/var, a symlinked home) gets a
  # bogus prefix and every op misses its path. Hand it the physical path.
  LAND_VAULT="$(cd "$VAULT" 2>/dev/null && pwd -P)" || LAND_VAULT=""
  LAND_VAULT="${LAND_VAULT:-$VAULT}"
  OPS_TIMEOUT_TERM_RC=124
  OPS_TIMEOUT_KILL_RC=137

  ops_fail() {
    local reason="$1"
    local hint="${2:-}"
    mkdir -p "$ERROR_DIR" 2>/dev/null || true
    if [ -f "$OPS_FILE" ] && [ ! -L "$OPS_FILE" ]; then
      local kept="$ERROR_DIR/${TIMESTAMP}-$$-${BRANCH_SHORT}.ops.json"
      if cp "$OPS_FILE" "$kept" 2>/dev/null; then
        log_error "the run's ops file is kept at $kept"
        # First, so a hint that ends in a command stays runnable as written.
        hint="The ops file is kept at $kept.${hint:+ $hint}"
      fi
    fi
    write_outcome "failed:$reason" "$hint"
    printf '%s %s branch=%s dangling=none\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "failed:$reason" "$BRANCH" \
      >> "$FAILURE_SURFACE_PATH" 2>/dev/null || true
    exit 1
  }

  if [ -z "$RUN_ID" ] || [ -z "$THROUGH_ENTRY_ID" ]; then
    log_error "ops run without a run id or a boundary entry (RUN_ID='$RUN_ID' THROUGH_ENTRY_ID='$THROUGH_ENTRY_ID')"
    ops_fail "ops-setup" "The build helper named no run id or boundary entry; nothing was landed."
  fi

  # The napkin that lands: the dependency's CLI under pi's own node (the
  # global napkin may predate `land`), else a PATH napkin that has it.
  LAND_CMD=()
  _path_napkin=""
  if [ -n "$NAPKIN_CLI" ] && [ -f "$NAPKIN_CLI" ]; then
    LAND_CMD=("$REAL_NODE" "$NAPKIN_CLI")
  else
    _path_napkin="$(command -v napkin || true)"
    case "$_path_napkin" in
      */.napkin/distill/bin/napkin) _path_napkin="" ;;
    esac
    if [ -n "$_path_napkin" ]; then
      LAND_CMD=("$_path_napkin")
    fi
  fi
  if [ "${#LAND_CMD[@]}" -eq 0 ] || ! "${LAND_CMD[@]}" land --help >/dev/null 2>&1; then
    log_error "no napkin with 'land' is runnable (NAPKIN_CLI='$NAPKIN_CLI', PATH napkin='$_path_napkin')"
    log_error "  PATH=$PATH"
    ops_fail "napkin-land-missing" "No napkin with 'napkin land' was found (pi-napkin's own @cad0p/napkin dependency did not resolve)."
  fi

  # Pinned for the child and for the wrapper's own land alike: napkin land
  # reads the boundary, the branch and the scratch from the environment,
  # and refuses a flag that disagrees with them.
  export NAPKIN_DISTILL_SCRATCH="$SCRATCH"
  export NAPKIN_DISTILL_THROUGH="$THROUGH_ENTRY_ID"
  # Whichever land is the one that commits, the child's or the wrapper's own,
  # says which chat the notes came from. An older napkin ignores both.
  export NAPKIN_DISTILL_CHAT="$RUN_CHAT"
  export NAPKIN_DISTILL_CHAT_ID="$RUN_CHAT_ID"
  export NAPKIN_DISTILL_DEFAULT_BRANCH="$DEFAULT_BRANCH"
  # The remote too (#179 review A1): land refuses an --origin that disagrees
  # with this, and the wrapper's own status probe reads the same remote, so
  # a run can never land somewhere the probe does not look.
  export NAPKIN_DISTILL_ORIGIN="origin"

  # A run blocked on a conflict keeps its scratch (#179 review A2): napkin's
  # private state names <scratch>/ops.json and <scratch>/land/conflicts/,
  # and `--continue` needs both. The session fork is dropped (it is the
  # bulk and nothing resumes it); the marker tells the sweep to keep the
  # rest for OPS_KEPT_SCRATCH_DAYS days. The hint is the exact command.
  OPS_KEEP_SCRATCH=0
  OPS_CONFLICT_HINT=""
  ops_keep_for_conflict() {
    OPS_KEEP_SCRATCH=1
    rm -f "$SESSION_FORK" 2>/dev/null || true
    mkdir -p "$OPS_INTERNAL_DIR" 2>/dev/null || true
    date -u +%Y-%m-%dT%H:%M:%SZ > "$OPS_INTERNAL_DIR/kept-for-conflict" 2>/dev/null || true
    local cmd
    cmd="$(printf 'NAPKIN_DISTILL_SCRATCH=%q NAPKIN_DISTILL_THROUGH=%q NAPKIN_DISTILL_DEFAULT_BRANCH=%q NAPKIN_DISTILL_ORIGIN=origin' "$SCRATCH" "$THROUGH_ENTRY_ID" "$DEFAULT_BRANCH")"
    cmd="$cmd$(printf ' %q' "${LAND_CMD[@]}")"
    cmd="$cmd$(printf ' --vault %q land --ops %q --run %q --through %q --continue' "$LAND_VAULT" "$OPS_FILE" "$RUN_ID" "$THROUGH_ENTRY_ID")"
    # #179 round-2 R4: promise the kept window only when the marker exists,
    # and name what to fix by the conflict kind land reported.
    local keep_note fix_note
    if [ -f "$OPS_INTERNAL_DIR/kept-for-conflict" ]; then
      keep_note="The scratch is kept at $SCRATCH for 7 days."
    else
      keep_note="The scratch at $SCRATCH could not be marked as kept, so the next sweep may reclaim it after an hour."
    fi
    if [ -d "$SCRATCH/land/conflicts" ] && [ -n "$(ls -A "$SCRATCH/land/conflicts" 2>/dev/null)" ]; then
      fix_note="Read the sides in $SCRATCH/land/conflicts/ and write <path>.resolved there (napkin land --explain conflicts), or fix $OPS_FILE for an ops conflict."
    else
      fix_note="Fix the op land named in $OPS_FILE (napkin land --explain conflicts)."
    fi
    OPS_CONFLICT_HINT="$keep_note $fix_note Then run: $cmd"
  }

  ops_land() {
    "${LAND_CMD[@]}" --vault "$LAND_VAULT" land "$@"
  }

  if [ "${NAPKIN_DISTILL_SKIP_PI:-}" != "1" ]; then
    # The shim routes the child's `napkin` to the same CLI with --vault
    # pinned: pi runs at the parent's cwd, which need not be in the vault.
    # It lives under .napkin/distill/, which the fence never lets the child
    # write. It sees the words the shell made of the command, so it has the
    # last say on them: only this run's ops file, scratch and vault.
    SHIM_DIR="$OPS_INTERNAL_DIR/bin"
    if ! mkdir -p "$SHIM_DIR"; then
      log_error "failed to mkdir shim dir: $SHIM_DIR"
      ops_fail "ops-setup" "The napkin shim could not be installed."
    fi
    if ! {
      printf '#!/usr/bin/env bash\n'
      printf '# Auto-generated distill napkin shim (ops run): the vault is pinned\n'
      printf '# and napkin land is the only writer. Removed with the scratch dir.\n'
      printf 'ops=%q scratch=%q vault=%q\n' "$OPS_FILE" "$SCRATCH" "$LAND_VAULT"
      cat <<'SHIM'
own() {
  case "$1" in
    --ops) [ "$2" = "$ops" ] || [ "$2" -ef "$ops" ] ;;
    --scratch) [ "$2" -ef "$scratch" ] ;;
    --vault) [ "$2" -ef "$vault" ] ;;
  esac && return
  printf 'napkin: %s %s is not this distill run'"'"'s own\n' "$1" "$2" >&2
  exit 2
}
flag=
for word; do
  [ -z "$flag" ] || own "$flag" "$word"
  flag=
  case "$word" in
    --ops | --scratch | --vault) flag=$word ;;
    --ops=* | --scratch=* | --vault=*) own "${word%%=*}" "${word#*=}" ;;
  esac
done
SHIM
      printf 'exec'
      printf ' %q' "${LAND_CMD[@]}"
      printf ' --vault %q "$@"\n' "$LAND_VAULT"
    } > "$SHIM_DIR/napkin" || ! chmod +x "$SHIM_DIR/napkin"; then
      log_error "failed to write the napkin shim at $SHIM_DIR/napkin"
      ops_fail "ops-setup" "The napkin shim could not be installed."
    fi
    export PATH="$SHIM_DIR:$PATH"
  fi

  # Testing hooks, same contracts as the worktree path's HALT_AFTER_SHIM
  # and FORCE_CLEANUP below.
  if [ "${NAPKIN_DISTILL_HALT_AFTER_SHIM:-}" = "1" ]; then
    trap - EXIT
    exit 0
  fi
  if [ "${NAPKIN_DISTILL_FORCE_CLEANUP:-}" = "1" ]; then
    log_error "FORCE_CLEANUP hook fired post-shim-install (test hook); triggering cleanup trap"
    exit 1
  fi

  # Local commits origin lacks (the health check's scaffold commit on a
  # first run, or a commit the vault's own sync has not pushed yet): napkin
  # land builds on origin's tip and carries uncommitted files only, so a
  # local branch ahead of origin would be left diverged from the landing.
  # The worktree pipeline merged the local branch and pushed it with the
  # distill; the ops run pushes it first, as a plain push (the CAS). A
  # diverged local branch is left alone: that is the owner's to resolve.
  if git -C "$VAULT" remote get-url origin >/dev/null 2>&1 && \
     git -C "$VAULT" fetch -q origin "$DEFAULT_BRANCH" 2>/dev/null; then
    _local_tip="$(git -C "$VAULT" rev-parse -q --verify "refs/heads/$DEFAULT_BRANCH" 2>/dev/null || true)"
    _origin_tip="$(git -C "$VAULT" rev-parse -q --verify "refs/remotes/origin/$DEFAULT_BRANCH" 2>/dev/null || true)"
    if [ -n "$_local_tip" ] && [ -n "$_origin_tip" ] && \
       [ "$_local_tip" != "$_origin_tip" ] && \
       git -C "$VAULT" merge-base --is-ancestor "$_origin_tip" "$_local_tip" 2>/dev/null; then
      if git -C "$VAULT" push -q origin "refs/heads/$DEFAULT_BRANCH:refs/heads/$DEFAULT_BRANCH" 2>/dev/null; then
        # A record of what the run published before the agent ran (#179
        # review A5): every local commit origin lacked, not only a scaffold.
        log_warning "pushed the local $DEFAULT_BRANCH ahead of origin before the run: $(git -C "$VAULT" log --format=%h "$_origin_tip..$_local_tip" 2>/dev/null | tr '\n' ' ')"
      else
        log_warning "the local $DEFAULT_BRANCH is ahead of origin and could not be pushed; the landing will leave the checkout diverged"
      fi
    fi
  fi

  # The tip the run starts from (#179 round-2 R1): a carry-only land is
  # recognised only on commits past it, so an earlier run's autocommit on a
  # checkout that was behind origin can never be read as this run's.
  if git -C "$VAULT" remote get-url origin >/dev/null 2>&1; then
    OPS_PRE_TIP="$(git -C "$VAULT" rev-parse -q --verify "refs/remotes/origin/$DEFAULT_BRANCH" 2>/dev/null || true)"
  else
    OPS_PRE_TIP="$(git -C "$VAULT" rev-parse -q --verify "refs/heads/$DEFAULT_BRANCH" 2>/dev/null || true)"
  fi
  OPS_PRE_TIP="${OPS_PRE_TIP:-$START_SHA}"

  cd "$PARENT_CWD" || ops_fail "parent-cwd-missing" "The parent session's cwd is gone: $PARENT_CWD"

  AGENT_RC=0
  if [ "${NAPKIN_DISTILL_SKIP_PI:-}" != "1" ]; then
    PI_BIN="${NAPKIN_DISTILL_PI_BIN:-pi}"
    pi_args=(--session "$SESSION_FORK")
    # #223: the fork inherited the parent's session_info entry, so a named
    # parent's run is otherwise listed as a second copy of the interactive
    # session. `--name` appends a new session_info entry, which is what
    # getSessionName() resolves. Unnamed parents pass nothing.
    if [ -n "${DISTILL_SESSION_NAME:-}" ]; then
      pi_args+=(--name "$DISTILL_SESSION_NAME")
    fi
    if [ -n "$MODEL" ]; then
      pi_args+=(--model "$MODEL")
    fi
    pi_args+=(-p "$PROMPT")
    pi_stderr="$(mktemp -t napkin-distill-pi_stderr.XXXXXX)"
    # NAPKIN_DISTILL_SCRATCH (exported above) selects the fence's ops mode;
    # NAPKIN_DISTILL_WORKTREE is never set on an ops run. NAPKIN_DISTILL_RUN
    # pins `--run`; NAPKIN_DISTILL_ERROR_DIR is where refusals are logged.
    NAPKIN_DISTILL_NO_RECURSE=1 \
      NAPKIN_DISTILL_VAULT="$VAULT" \
      NAPKIN_DISTILL_RUN="$RUN_ID" \
      NAPKIN_DISTILL_LABEL="$RUN_LABEL" \
      NAPKIN_DISTILL_ERROR_DIR="$ERROR_DIR" \
      "$TIMEOUT_BIN" --foreground -k "$TIMEOUT_KILL_GRACE_SECS" "$MAX_DURATION_SECS" \
        "$PI_BIN" "${pi_args[@]}" > /dev/null 2> "$pi_stderr" || AGENT_RC=$?
    if [ "$AGENT_RC" -ne 0 ]; then
      log_error "agent subprocess exited $AGENT_RC; stderr follows:"
      cat "$pi_stderr" >> "$ERROR_LOG" 2>/dev/null || true
    fi
    rm -f "$pi_stderr"
  fi

  cd "$VAULT" 2>/dev/null || cd /

  ORIGIN_CONFIGURED=0
  if git -C "$VAULT" remote get-url origin >/dev/null 2>&1; then
    ORIGIN_CONFIGURED=1
  fi
  ops_landed_class() {
    if [ "$ORIGIN_CONFIGURED" -eq 1 ]; then
      echo "merged-content"
    else
      echo "merged-local"
    fi
  }
  ops_tip_ref() {
    if [ "$ORIGIN_CONFIGURED" -eq 1 ]; then
      echo "refs/remotes/origin/$DEFAULT_BRANCH"
    else
      echo "refs/heads/$DEFAULT_BRANCH"
    fi
  }
  # A carry-only land (ops that change nothing) ends at commit (a), which
  # carries no Distill-Run trailer (#179 review F1). It is still this run's
  # content: recognise it by its subject, which names this session's label,
  # on the range the run could have landed: past the tip it started from
  # (#179 round-2 R1). The fence pins --label to RUN_LABEL, so the subject
  # names this session whichever land made it.
  ops_carried_since_start() {
    [ -n "$OPS_PRE_TIP" ] || return 1
    if [ "$ORIGIN_CONFIGURED" -eq 1 ]; then
      git -C "$VAULT" fetch -q origin "$DEFAULT_BRANCH" 2>/dev/null || true
    fi
    local label_re
    label_re="$(printf '%s' "$RUN_LABEL" | sed 's/[^A-Za-z0-9_-]/./g')"
    git -C "$VAULT" log --format=%s "$OPS_PRE_TIP..$(ops_tip_ref)" 2>/dev/null \
      | grep -Exq "autocommit: [0-9]+ files? written by session $label_re"
  }
  # The landing stands either way, but a checkout that did not reach the
  # tip is silent otherwise (#179 review F4): land reports it only on the
  # child's discarded stdout.
  ops_check_checkout() {
    local head tip
    head="$(git -C "$VAULT" rev-parse -q --verify HEAD 2>/dev/null || true)"
    tip="$(git -C "$VAULT" rev-parse -q --verify "$(ops_tip_ref)" 2>/dev/null || true)"
    if [ -n "$tip" ] && [ "$head" != "$tip" ]; then
      log_warning "the vault checkout is at ${head:-?}, not at the landed tip $tip; the landing stands, the checkout needs a fast-forward"
    fi
  }

  # landed | pending | none | error, from land's own status for this run.
  # stderr goes to a scratch file, never straight into $ERROR_LOG: the
  # error log's existence is the parent's fatal-failure signal.
  STATUS_ERR="$OPS_INTERNAL_DIR/status.err"
  STATUS_JSON="$(ops_land --status --run "$RUN_ID" --json 2>"$STATUS_ERR")"
  STATUS_RC=$?
  RUN_STATE="error"
  if [ "$STATUS_RC" -eq 0 ]; then
    RUN_STATE="$(printf '%s' "$STATUS_JSON" | "$REAL_NODE" -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try {
          const j = JSON.parse(s);
          if (j.previous && j.previous.run === process.argv[1]) process.stdout.write("landed");
          else if (j.pending) process.stdout.write("pending");
          else process.stdout.write("none");
        } catch {
          process.stdout.write("error");
        }
      });' "$RUN_ID" 2>/dev/null || echo error)"
  fi

  case "$RUN_STATE" in
    landed)
      if [ "$AGENT_RC" -ne 0 ]; then
        log_warning "agent exited $AGENT_RC after its land succeeded; the landing stands"
      fi
      ops_check_checkout
      write_outcome "$(ops_landed_class)"
      exit 0
      ;;
    pending)
      log_error "napkin land is blocked on a conflict for run $RUN_ID; status follows:"
      printf '%s\n' "$STATUS_JSON" >> "$ERROR_LOG" 2>/dev/null || true
      ops_keep_for_conflict
      ops_fail "land-conflict" "$OPS_CONFLICT_HINT"
      ;;
    none) : ;;
    *)
      log_error "napkin land --status failed (rc $STATUS_RC); refusing to land blind; stderr follows:"
      cat "$STATUS_ERR" >> "$ERROR_LOG" 2>/dev/null || true
      ops_fail "land-status" "napkin land --status failed; see the error log."
      ;;
  esac

  if [ "$AGENT_RC" -eq "$OPS_TIMEOUT_TERM_RC" ] || [ "$AGENT_RC" -eq "$OPS_TIMEOUT_KILL_RC" ]; then
    log_error "agent task exceeded ${MAX_DURATION_SECS}s budget; SIGTERM/SIGKILL fired (rc $AGENT_RC)"
    ops_fail "agent-timeout" "Nothing was landed; the session's vault writes stay in the checkout for the next land."
  fi
  if [ "$AGENT_RC" -ne 0 ]; then
    ops_fail "agent-exit-nonzero" "Nothing was landed; the session's vault writes stay in the checkout for the next land."
  fi

  # The final land: deterministic, no model. An absent ops file is an
  # empty op list, so commit (a) still carries the checkout's writes.
  LAND_OPS="$OPS_FILE"
  if [ ! -f "$LAND_OPS" ]; then
    LAND_OPS="$OPS_INTERNAL_DIR/ops.empty.json"
    if ! { mkdir -p "$OPS_INTERNAL_DIR" && printf '{"version":1,"ops":[]}\n' > "$LAND_OPS"; }; then
      ops_fail "ops-setup" "The wrapper could not write an empty ops file."
    fi
  fi
  LAND_OUT="$(ops_land --ops "$LAND_OPS" --run "$RUN_ID" --label "$RUN_LABEL" 2>&1)"
  LAND_RC=$?
  case "$LAND_RC" in
    0)
      if printf '%s\n' "$LAND_OUT" | grep -Eq '^landed [0-9a-f]{7,64}$' || ops_carried_since_start; then
        ops_check_checkout
        write_outcome "$(ops_landed_class)"
      else
        write_outcome "no-content"
      fi
      exit 0
      ;;
    13)
      log_error "the wrapper's final napkin land is blocked on a conflict:"
      printf '%s\n' "$LAND_OUT" >> "$ERROR_LOG" 2>/dev/null || true
      ops_keep_for_conflict
      ops_fail "land-conflict" "$OPS_CONFLICT_HINT"
      ;;
    *)
      log_error "the wrapper's final napkin land failed (rc $LAND_RC):"
      printf '%s\n' "$LAND_OUT" >> "$ERROR_LOG" 2>/dev/null || true
      ops_fail "land-error" "napkin land failed; see the error log."
      ;;
  esac
fi

# --- Install per-distill napkin shim that auto-routes to the worktree -------
#
# Pi runs at PARENT_CWD (not the worktree) to keep the system prompt's
# `<cwd>` section byte-identical to the parent's,
# preserving prompt-cache hits across the spawn boundary. That means
# napkin's cwd-based vault walk-up resolves to the *parent's* vault
# (typically the same one we want, but the writes need to land in the
# worktree's checkout for the subsequent merge/squash/push to see them).
#
# The shim transparently injects `--vault $WORKTREE` into every napkin
# invocation from the agent's bash tool. The real napkin path is
# resolved here (via `command -v`) and baked in as an absolute path —
# so the shim, once invoked, doesn't depend on PATH lookup. PATH
# ordering is still required to ensure the agent's shell resolves
# `napkin` to THIS shim and not the global one: that's what the
# `export PATH="$SHIM_DIR:$PATH"` further down handles.
#
# Lives at `<worktree>/.napkin/distill/bin/napkin` so it's removed when
# the worktree is removed (no extra cleanup needed). The directory is
# already `.gitignore`d via the `.napkin/distill/` exclusion.
#
# CI / test note: when NAPKIN_DISTILL_SKIP_PI=1 the shim is skipped
# (no agent run → no napkin invocations to route). Lets the integration
# tests run in environments where napkin isn't installed (e.g. fresh
# CI runners). Production never sets SKIP_PI.
#
# See POST-R6-CACHE in features/pi-napkin-distill/deferred.md for the
# full design rationale.
if [ "${NAPKIN_DISTILL_SKIP_PI:-}" != "1" ]; then
  SHIM_DIR="$WORKTREE/.napkin/distill/bin"
  REAL_NAPKIN="$(command -v napkin || true)"
  if [ -z "$REAL_NAPKIN" ]; then
    # Include $PATH in the error log so the user can diagnose missing
    # PATH entries (e.g. cron / systemd / launchd-launched pi with a
    # stripped PATH) without further trial. The error log is vault-local
    # and never leaves the user's machine.
    log_error "napkin binary not found on wrapper PATH; cache-preserving shim cannot be installed"
    log_error "  PATH=$PATH"
    exit 1
  fi
  # Refuse to install on top of another distill shim (recursion footgun:
  # an inherited PATH from an aborted run could leave a stale shim ahead
  # of the real napkin, and the new shim would exec the OLD shim, which
  # exec's the real napkin with a stale --vault — multi-hop indirection
  # at every napkin call). The pattern matches our own shim path layout.
  case "$REAL_NAPKIN" in
    */.napkin/distill/bin/napkin)
      log_error "refusing to install shim — \`command -v napkin\` resolved to another distill shim ($REAL_NAPKIN); check PATH for a stale .napkin/distill/bin/ entry"
      log_error "  PATH=$PATH"
      exit 1
      ;;
  esac
  # Smoke-test that the resolved napkin actually executes. `command -v`
  # only verifies PATH resolution; bun installs napkin as a symlink to
  # `dist/main.js` with `#!/usr/bin/env node` shebang, which fails at
  # exec time if `node` isn't on PATH. Catching that here surfaces a
  # clean diagnostic instead of cryptic "node: not found" on every
  # agent napkin call.
  if ! "$REAL_NAPKIN" --version >/dev/null 2>&1; then
    log_error "napkin not runnable on wrapper PATH (resolved to '$REAL_NAPKIN'); cache-preserving shim cannot be installed"
    log_error "  PATH=$PATH"
    exit 1
  fi
  if ! mkdir -p "$SHIM_DIR"; then
    log_error "failed to mkdir shim dir: $SHIM_DIR"
    exit 1
  fi
  # Generate the shim with `printf %q` so $REAL_NAPKIN and $WORKTREE are
  # shell-escaped at install time. This is escape-safe: any `"`, `\`,
  # `$`, or backtick in either path is quoted so the resulting shim is
  # always well-formed. Plain heredoc-with-interpolation (used
  # previously) was a latent injection surface — see R7-SC-2 / R7-CI-4
  # in features/pi-napkin-distill/pr-11/reviews/.
  if ! {
    printf '#!/usr/bin/env bash\n'
    printf '# Auto-generated distill napkin shim. Routes every napkin command\n'
    printf '# to the distill worktree so vault writes from the agent'\''s bash\n'
    printf '# tool land inside the worktree even though pi'\''s cwd is the\n'
    printf '# parent session'\''s cwd (set that way to preserve prompt-cache\n'
    printf '# hits). Removed when the worktree is removed.\n'
    printf 'exec %q --vault %q "$@"\n' "$REAL_NAPKIN" "$WORKTREE"
  } > "$SHIM_DIR/napkin"; then
    log_error "failed to write shim to $SHIM_DIR/napkin"
    exit 1
  fi
  if ! chmod +x "$SHIM_DIR/napkin"; then
    log_error "failed to chmod +x shim: $SHIM_DIR/napkin"
    exit 1
  fi
  export PATH="$SHIM_DIR:$PATH"
fi

# Testing hook: halt right after the shim install so tests can inspect the
# shim file without the cleanup trap wiping the worktree. Clears the EXIT
# trap so cleanup is skipped — caller is responsible for tearing down the
# worktree afterward.
if [ "${NAPKIN_DISTILL_HALT_AFTER_SHIM:-}" = "1" ]; then
  trap - EXIT
  exit 0
fi

# Testing hook: trigger the cleanup trap from a controlled exit point
# so tests can drive the actual rm-rf fallback (POST-CONV-3) and rmdir
# parent (POST-CONV-4) paths through the wrapper instead of
# reproducing them in inline bash. Unlike HALT_AFTER_META and
# HALT_AFTER_SHIM, this hook does NOT clear the EXIT trap — cleanup
# fires normally and the test asserts on the post-cleanup state.
# Placement is post-shim-install so the worktree has gitignored
# content (.napkin/distill/bin/napkin shim) that survives
# `git worktree remove --force`, exercising the rm-rf fallback.
if [ "${NAPKIN_DISTILL_FORCE_CLEANUP:-}" = "1" ]; then
  log_error "FORCE_CLEANUP hook fired post-shim-install (test hook); triggering cleanup trap"
  exit 1
fi

# --- Pre-distill conflict snapshot (CORR-1) -------------------------------
#
# Capture the vault's UNRESOLVED MERGE CONFLICTS (index stage entries)
# BEFORE the agent runs. Used by validate_no_unresolved_conflicts
# post-agent to differentiate:
#
#   - Conflict paths post-distill but NOT pre-distill
#       → NEW (agent-induced) → failed:markers-after-agent-exit
#   - Conflict paths pre-distill AND post-distill
#       → pre-existing (NOT agent-induced) → failed:pre-existing-markers
#
# `git ls-files -u` is the authoritative "is this file in a conflicted
# merge state" signal: it lists index entries with stages 1/2/3, which
# git only writes during an unresolved merge. Documented conflict-marker
# EXAMPLES inside fenced code blocks are ordinary committed content, not
# unmerged index entries — they never appear here, so they can never
# false-positive a distill (issue #95). This replaces the old
# marker-text scan (which grepped file contents and needed fence-aware
# parsing to avoid flagging documentation).
#
# Best-effort: if the command fails, the variable is empty and any
# post-agent conflict routes to markers-after-agent-exit (treating the
# state as unobserved rather than pre-existing). Capture git's exit
# status before the pipe masks it (same load-bearing pattern as the
# post-distill validator).
PRE_DISTILL_CONFLICT_FILES_RAW="$(git -C "$VAULT" ls-files -u 2>/dev/null)"
if [ $? -ne 0 ]; then
  log_error "pre-distill conflict snapshot: git ls-files failed; treating vault as conflict-free (any post-agent conflict will route to markers-after-agent-exit)"
  PRE_DISTILL_CONFLICT_FILES=""
else
  PRE_DISTILL_CONFLICT_FILES="$(printf '%s\n' "$PRE_DISTILL_CONFLICT_FILES_RAW" | cut -f2 | sort -u)"
fi
unset PRE_DISTILL_CONFLICT_FILES_RAW

# --- Step: run the agent under a hard timeout (PR #12 architecture) --------
#
# A single bounded `pi -p` call. The agent's prompt (already resolved by
# `buildDistillPrompt` on the JS side) instructs it to:
#   - distill conversation content into the worktree (steps 1–6)
#   - git merge $DEFAULT_BRANCH into the distill branch from the worktree
#   - git merge --squash $BRANCH onto $DEFAULT_BRANCH from the main vault
#   - git push if origin exists (no force, pull-merge on contention)
#   - git worktree remove + git branch -D
#
# Wrapper guarantees: cwd = PARENT_CWD (cache parity), napkin shim on PATH,
# session is the parent's fork (so the agent has full conversation context),
# `timeout(1)` enforces a hard wall-clock bound, NAPKIN_DISTILL_NO_RECURSE=1
# inhibits the inner pi from auto-distilling.
#
# Agent responsibilities: everything between distill and cleanup. The
# wrapper validates the agent's output post-exit and salvages on
# validation failure (validate_* helpers + salvage() below).

cd "$PARENT_CWD" || { log_error "cd parent cwd failed: $PARENT_CWD"; exit 1; }

# Capture agent exit code so post-validation can dispatch on it. Default
# to 0 when the agent step is skipped (NAPKIN_DISTILL_SKIP_PI=1).
AGENT_RC=0

if [ "${NAPKIN_DISTILL_SKIP_PI:-}" != "1" ]; then
  PI_BIN="${NAPKIN_DISTILL_PI_BIN:-pi}"
  pi_args=(--session "$SESSION_FORK")
  # #223: same contract as the ops spawn above — name the child
  # `<parent>-distill` when the parent session is named, pass nothing when
  # it is not.
  if [ -n "${DISTILL_SESSION_NAME:-}" ]; then
    pi_args+=(--name "$DISTILL_SESSION_NAME")
  fi
  if [ -n "$MODEL" ]; then
    pi_args+=(--model "$MODEL")
  fi
  pi_args+=(-p "$PROMPT")
  # Capture pi's stderr into the error log on non-zero exit. stdout is
  # discarded — the agent's chatter isn't useful forensically; what
  # matters is the post-exit filesystem state.
  #
  # SEC-2 R3: use the napkin-distill- prefix so abandoned tmpfiles
  # (post-SIGKILL, OOM, etc.) are attributable to this wrapper instead
  # of orphaning as anonymous `tmp.XXXXXX` files in $TMPDIR. The
  # EXIT trap registers an rm -f for $pi_stderr as defense-in-depth
  # against the SIGTERM-grace path (kernel doesn't fire EXIT on
  # SIGKILL, but does on SIGTERM and normal exit).
  pi_stderr="$(mktemp -t napkin-distill-pi_stderr.XXXXXX)"
  # `timeout(1) --foreground -k <secs> <budget>` sends SIGTERM at the
  # budget boundary, then escalates to SIGKILL after the grace period
  # (TIMEOUT_KILL_GRACE_SECS) if the target hasn't exited. `--foreground`
  # ensures TTY-attached signals propagate even when invoked without a
  # controlling terminal (which is our case — detached + stdio:ignore).
  #
  # When timeout fires SIGTERM, exit code = 124. SIGKILL escalation
  # exit code = 137. The wrapper distinguishes these from a regular
  # agent crash via case below.
  #
  # TIMEOUT_BIN is detected at wrapper start (resolves to either
  # `timeout` on Linux or `gtimeout` on macOS-with-Homebrew-coreutils).
  # NAPKIN_DISTILL_WORKTREE / NAPKIN_DISTILL_VAULT name the only two trees
  # the child may act on (#111). The distill extension's tool_call fence
  # reads them to decide whether a git/napkin command stays inside the
  # distill's own worktree or the vault it distills into; without them the
  # fence fails closed. Both are paths this wrapper already received as
  # argv (arg 2 vault, arg 3 worktree).
  #
  # NAPKIN_DISTILL_DEFAULT_BRANCH / NAPKIN_DISTILL_BRANCH are the two refs
  # the fence judges every push, fetch and vault checkout/merge against
  # (S4): the prompt may push exactly `origin HEAD:$DEFAULT_BRANCH`, fetch
  # exactly `origin $DEFAULT_BRANCH`, and fast-forward the vault only onto
  # `$BRANCH`. They are argv 8 and 3, so the child never has to infer them
  # from the prompt text; with them unset the fence refuses those shapes.
  NAPKIN_DISTILL_NO_RECURSE=1 \
    NAPKIN_DISTILL_WORKTREE="$WORKTREE" \
    NAPKIN_DISTILL_VAULT="$VAULT" \
    NAPKIN_DISTILL_DEFAULT_BRANCH="$DEFAULT_BRANCH" \
    NAPKIN_DISTILL_BRANCH="$BRANCH" \
    "$TIMEOUT_BIN" --foreground -k "$TIMEOUT_KILL_GRACE_SECS" "$MAX_DURATION_SECS" \
      "$PI_BIN" "${pi_args[@]}" > /dev/null 2> "$pi_stderr" || AGENT_RC=$?
  # Write stderr to error log on non-zero exit so post-mortem inspection
  # is possible even when the wrapper went on to write a success
  # outcome (defensive: unexpected stderr on exit-0 is informational).
  if [ "$AGENT_RC" -ne 0 ]; then
    log_error "agent subprocess exited $AGENT_RC; stderr follows:"
    cat "$pi_stderr" >> "$ERROR_LOG" 2>/dev/null || true
  fi
  rm -f "$pi_stderr"
fi

# --- Post-agent-exit dispatch (PR #12 A3) -----------------------------------
#
# Validates the agent's output and writes the appropriate outcome class.
# A3 wires:
#   - validate_no_unresolved_conflicts
#                                 (markers-after-agent-exit when NEW
#                                 conflict paths post-agent;
#                                 pre-existing-markers when only
#                                 pre-existing conflicts — CORR-1;
#                                 internal-validator-error when the
#                                 validator cannot run — CORR-1 R3 /
#                                 SEC-1 R3)
#   - validate_head_on_default  (head-not-on-default on fail)
#   - validate_commit_count     (no-content when 0 commits since startSha)
#   - detect_local_only         (merged-local when origin diverges)
#
# Salvage at A3 is minimal: write `failed:<reason>` outcome + record
# dangling SHA + exit 1. The cleanup trap still runs (worktree+branch
# best-effort removal). A4 will replace this with the explicit salvage
# helper that force-cleans pre-exit and emits a recovery hint into the
# outcome sidecar.
#
# Reason codes (from the V3 verification report):
#   markers-after-agent-exit   — V1 fail, NEW unresolved merge conflicts
#                                 in the vault introduced by the agent's
#                                 run (git ls-files -u)
#   pre-existing-markers       — V1 fail, ONLY pre-existing unresolved
#                                 conflicts in the vault (present before
#                                 agent ran; not the agent's fault —
#                                 CORR-1)
#   internal-validator-error   — V1 fail, the conflict validator could
#                                 NOT scan the vault (git ls-files
#                                 failed). Distinct from
#                                 markers-after-agent-exit so the user
#                                 isn't blamed-via-agent for state
#                                 nobody observed (CORR-1 R3 / SEC-1 R3)
#   head-not-on-default        — V2 fail, vault HEAD not on default branch
#   agent-exit-nonzero         — pi exited non-zero with no other diagnostic
#   agent-timeout              — timeout(1) killed the agent (rc 124 or 137)
#   divergent-history          — origin/<default> diverges from local <default>
#                                 (typically a teammate's push from another
#                                 clone; rarely a force-push). Spec at
#                                 "Push behavior: never force" mandates this
#                                 wrapper-side ancestry validation — SEC-A-1)
#
# These four codes match the JS-side dispatch table in
# formatOutcomeNotification (extensions/distill/index.ts).

# `timeout(1)` exit codes per coreutils:
#   124 = timeout fired and target exited within grace period
#   137 = timeout sent SIGKILL after grace period (128 + 9)
# Other non-zero codes are agent crashes proper.
#
# Magic-number rationale (per the methodology guide's never-deferrable
# magic-number rule): 124 and 137 are coreutils-defined exit codes,
# not arbitrary thresholds. Naming them as constants here keeps the
# case statement readable.
TIMEOUT_TERM_RC=124
TIMEOUT_KILL_RC=137

if [ "$AGENT_RC" -eq "$TIMEOUT_TERM_RC" ] || [ "$AGENT_RC" -eq "$TIMEOUT_KILL_RC" ]; then
  log_error "agent task exceeded ${MAX_DURATION_SECS}s budget; SIGTERM/SIGKILL fired (rc $AGENT_RC)"
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "agent-timeout"
  exit 1
fi

if [ "$AGENT_RC" -ne 0 ]; then
  log_error "agent subprocess exited non-zero (rc $AGENT_RC); see stderr above"
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "agent-exit-nonzero"
  exit 1
fi

# Agent exit-0 path. The validation target depends on the integration
# mode the prompt now owns:
#   - origin configured  → integration must have happened in the worktree;
#                          validate the worktree and verify that
#                          origin/$DEFAULT_BRANCH contains the distill
#                          squash commit. The shared checkout is never
#                          part of the success invariant.
#   - no origin          → preserve the legacy local squash into the
#                          shared checkout and classify a landed commit
#                          as merged-local.
ORIGIN_CONFIGURED=0
if git -C "$WORKTREE" remote get-url origin >/dev/null 2>&1; then
  ORIGIN_CONFIGURED=1
fi

if [ "$ORIGIN_CONFIGURED" -eq 1 ]; then
  # Conflicts the agent was supposed to resolve live in the worktree, not
  # in the shared checkout. The worktree started clean, so there is no
  # meaningful pre-existing-conflict snapshot here; any unresolved index
  # entry is agent-induced.
  validate_no_unresolved_conflicts "$WORKTREE" ""
  MARKER_RC=$?
  if [ "$MARKER_RC" -eq 1 ] || [ "$MARKER_RC" -eq 2 ]; then
    record_dangling_sha
    salvage "$VAULT" "$WORKTREE" "$BRANCH" "markers-after-agent-exit"
    exit 1
  fi
  if [ "$MARKER_RC" -eq 3 ]; then
    record_dangling_sha
    salvage "$VAULT" "$WORKTREE" "$BRANCH" "internal-validator-error"
    exit 1
  fi

  DISTILL_SHA="$(git -C "$WORKTREE" rev-parse HEAD 2>/dev/null || true)"
  if [ -z "$DISTILL_SHA" ]; then
    log_error "could not resolve worktree HEAD after agent exit"
    record_dangling_sha
    salvage "$VAULT" "$WORKTREE" "$BRANCH" "internal-validator-error"
    exit 1
  fi

  # Exclude the wrapper's own runtime directory. .napkin/distill/ holds
  # meta.json, the forked session and the napkin shim; it is gitignored in
  # production through the managed block, but tests and damaged vaults can
  # lack that rule. Infrastructure files must never count as unintegrated
  # session content.
  WORKTREE_STATUS="$(git -C "$WORKTREE" status --porcelain=v1 --untracked-files=all -- . ":(exclude).napkin/distill/" 2>/dev/null || true)"

  # Genuine no-op: the agent produced no commit and left no copied session
  # writes or note edits behind. Classify before looking at origin because
  # origin may have moved independently while the no-op distill ran.
  if [ "$DISTILL_SHA" = "$START_SHA" ] && [ -z "$WORKTREE_STATUS" ]; then
    write_outcome "no-content"
    exit 0
  fi

  # Copied session writes and distill notes must be inside the squash
  # commit. Anything dirty after agent exit means the agent stopped half-way
  # (for example it skipped integration because it misread the pre-copied
  # files as someone else's work). Never classify that as success.
  if [ -n "$WORKTREE_STATUS" ]; then
    log_error "worktree is dirty after agent exit; copied session writes or distill edits were not integrated"
    record_dangling_sha
    salvage "$VAULT" "$WORKTREE" "$BRANCH" "uncommitted-worktree"
    exit 1
  fi

  # detect_local_only's updated rc contract (the legacy name is retained):
  #   0 — origin/$DEFAULT_BRANCH contains DISTILL_SHA
  #   1 — no origin configured (not expected inside this arm)
  #   2 — origin does not contain DISTILL_SHA
  #   3 — verification failed (fetch/ref failure)
  detect_local_only "$WORKTREE" "$DEFAULT_BRANCH" "$DISTILL_SHA"
  ORIGIN_RC=$?
  if [ "$ORIGIN_RC" -eq 0 ]; then
    write_outcome "merged-content"
    exit 0
  fi

  log_error "origin integration validation failed (rc $ORIGIN_RC): distill commit $DISTILL_SHA is not proven on origin/$DEFAULT_BRANCH"
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "push-not-landed"
  exit 1
fi

# No-origin fallback: preserve the pre-origin-integration local behavior.
# The agent is explicitly permitted to checkout and squash inside the
# shared checkout in exactly this case, so HEAD/content validation still
# applies to $VAULT.
if ! validate_head_on_default "$VAULT" "$DEFAULT_BRANCH"; then
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "head-not-on-default"
  exit 1
fi

validate_no_unresolved_conflicts "$VAULT" "$PRE_DISTILL_CONFLICT_FILES"
MARKER_RC=$?
if [ "$MARKER_RC" -eq 1 ]; then
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "markers-after-agent-exit"
  exit 1
fi
if [ "$MARKER_RC" -eq 2 ]; then
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "pre-existing-markers"
  exit 1
fi
if [ "$MARKER_RC" -eq 3 ]; then
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "internal-validator-error"
  exit 1
fi

VAULT_COMMIT_COUNT="$(validate_commit_count "$VAULT" "$START_SHA" 2>/dev/null || echo "")"
if [ -z "$VAULT_COMMIT_COUNT" ]; then
  log_error "validate_commit_count returned empty; refusing to classify outcome"
  record_dangling_sha
  salvage "$VAULT" "$WORKTREE" "$BRANCH" "agent-exit-nonzero"
  exit 1
fi

if [ "$VAULT_COMMIT_COUNT" -eq 0 ]; then
  write_outcome "no-content"
  exit 0
fi

# Two commits are expected on a no-origin distill: (a) the session
# autocommit and (b) the distill commit. A third commit means the agent left
# extra history behind; the outcome is still merged-local, but log it.
if [ "$VAULT_COMMIT_COUNT" -gt 2 ]; then
  log_warning "validate_commit_count: agent landed $VAULT_COMMIT_COUNT commits on $DEFAULT_BRANCH since startSha (expected at most 2: session autocommit + distill). Outcome accepted as merged-local."
fi

# No origin exists, so there is nothing to push. merged-local is the
# successful local-integration outcome for this fallback (not a degraded
# push outcome on an origin-enabled vault).
write_outcome "merged-local"
exit 0
