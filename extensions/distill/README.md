# napkin-distill

Pi extension that automatically distills knowledge from conversations into your napkin vault.

## How it works

1. Runs when the session has been quiet until just before its prompt leaves the model's cache, at most once per `maxBackgroundWait` (30 minutes unless `background-work.json` or the model's cache says otherwise), and in a session that is never quiet once new words have waited for `distill.intervalMinutes` (60)
2. Checks if the conversation changed since last distill — a claim in the
   session, confirmed by the vault (see [Progress claims and the cap](#progress-claims-and-the-cap))
3. Sends the new conversation to a model
4. The model extracts structured notes using your vault's templates
5. Notes are written directly into the vault

## Ops pipeline (default since #176)

By default a run creates no worktree: a scratch directory under the cache root
holds the session fork, the run metadata and the child's `ops.json`, and
`napkin land` (bundled `@cad0p/napkin`) commits (a) every uncommitted file in
the main checkout and (b) the ops, with `Distill-Run` / `Distill-Through`
trailers, on a fresh origin tip, then pushes as a compare-and-swap. The child
never runs git and never writes the vault; the wrapper finishes with a
deterministic land when the child did not. The prompt is
`distill-prompt-ops.md`: it names the run's boundary, and the previous
run's, by the entry's timestamp and the first line of the user message it
follows — never by entry id alone, since pi renders ids nowhere in the
model's context and the child cannot find one (`describePreviousBoundary`,
`readBoundaryAnchor`). `distill.pipeline: "worktree"` selects the pipeline
below for one release as the trial fallback.

## The same distill in Pi Roam

A chat there is a conversation in a pi-durable store: there is no session file to
fork and no second pi to start. What is shared is one text and its rules, not a
copy:

- `distill-prompt-ops.md` is the prompt of every host. `{{#cli}}…{{/cli}}` and
  `{{#chat}}…{{/chat}}` hold only what a host cannot share (the CLI's child runs
  napkin and lands its own ops; a chat's copy reads through `kb_*` and answers with
  them). `shared/distill/prompt.test.ts` pins the CLI's text byte for byte.
- `shared/distill/` holds the boundary sentence, the paragraphs about `NAPKIN.md` and the folder's own note, and the ops format.
- `shared/distill/folder-note-ops.ts` refuses a line for `NAPKIN.md` or a folder's note that repeats six words in a row from
  a tool's output, another agent or a guest, when the owner of the notes never wrote them. A paraphrase gets through, and
  so does a script without spaces, such as Chinese; other notes aren't looked at. It refuses every change of a note
  that is already over its limit, and every change of the limit. For `NAPKIN.md` it asks for more: the op quotes the
  person's words it rests on in a field `said`, which is looked up in what they typed and taken out before `napkin land`
  sees it, and no name, longer number or address comes from anywhere else. Whether the quote fits the change isn't
  checked, and pasted text counts as typed. What was typed comes from where it is kept as such, and all else in a message
  is foreign: `typed.ts` writes it down at pi's `input` event, before skills, templates and files are filled in, and
  `roam/distill/typed.ts` takes the said part of a Pi Roam message that its build marks as typed (`data.typed`, a slice's
  own patch 0186); without the mark nothing counts. What the run read itself is foreign too. No op of `NAPKIN.md` reaches `napkin land`: `child-guard.ts`
  takes it out of the ops file and proposes it to the person (`main-note-waits.ts`, `/napkin-changes`), whose yes lands it as
  a commit of its own. The same for what a run makes of a conflict in one of these notes: both sides' lines are kept, and the
  run's text is proposed (issue #351). `shared/distill/note-store.ts` keeps what waits, for the CLI and for Pi Roam alike, and
  `waiting.ts` says what becomes of it when a second change comes or the note is written meanwhile. `main-note-news.ts` shows
  each change of `NAPKIN.md` that landed, in pi's own screen only. A host
  that can't name these notes to the run gets no change to `NAPKIN.md` at all, nor does a run without `napkin land`
  (the worktree fallback, a vault without git): `child-guard.ts` refuses it there.
- `durable/distill.ts` is the stored task: a fork of the chat on its own model
  (pi-subagents-tintinweb's `pc.subagents.chat-fork`), then the host's landing step
  around `napkin land`. `roam/distill/` spells it for Pi Roam; `scripts/build-durable.mjs`
  builds the folder a slice lays.

**What differs, on purpose:** a chat never closes, so there is no run at shutdown, only
the CLI's two moments (`shared/distill/when.ts`): the chat has been quiet, or new words have
waited for `distill.intervalMinutes` while it works. In the second case the copy starts behind the
last round of tool calls that is complete, and what the work comes to has a run of its own. And the chat shows one line, "Saved to your notes", with a
link to each note.

## Progress claims and the cap

A spawn appends a hidden `napkin-distill-claim` CustomEntry
(`{runId, throughEntryId}`, never LLM context) to the session the owning pi
has open; the landed commit carries `Distill-Run` / `Distill-Through`
trailers. The next decision takes the newest claim on the current branch
(walked through `parentId`, so a claim on a rewound-away branch never counts
and a fork's copied claims count only if the fork's branch reaches them):

- confirmed by a commit with that `Distill-Run` → the range starts after the
  commit's `Distill-Through`;
- unconfirmed (no-content, failed, crashed) → the previous confirmed claim,
  then the newest `Distill-Through` on the branch, so a no-content run costs
  one re-read and never a gap;
- still in flight → wait (single-flight, below).

The auto paths skip the spawn when every entry after the last claim's
boundary is pi-napkin's own (claims, the pause state, the completion
messages, napkin-context's overview), so a resumed session with nothing new
stops re-distilling — but only while that claim's run can still land. The
parent reads the run's own record: skip while it is in flight or finished
with a success class (`merged-content`, `merged-local`, `no-content`), retry
on the next tick after any `failed:` class, and retry when the record is gone
(crashed, refused, garbage-collected) — one re-read, never a silent gap.
Run-state records are kept seven days, so a claim that landed longer ago than
that reads as unknown and costs one redundant `no-content` run at the next
session start: a cheap no-op, never a gap. The git confirmation still runs in
the helper; pi's side is an in-memory `getBranch` read plus that one small
run-state read.

`distill.maxParallel` (default 4, clamped 1–64) caps concurrent runs per
vault. Every run-state request in the cache root is a queue entry ordered by
`queuedAt`; a run starts when fewer than `maxParallel` live runs are ahead
of it and no live run of the same session is ahead of it. The wait is in the
detached helper (`distill-queue.ts`), recorded as run-state `waiting`, with
a bound of the agent budget plus three minutes (`failed:queue-timeout` past
it). A holder counts only inside its own lifetime (queue wait + agent budget
+ grace) and the sweep's 24-hour pid-evidence decay, so a crashed run with a
recycled pid frees its slot; a record that fails the structural check contends
for nothing. Both pipelines queue.

## Integration (worktree fallback): origin-first, two commits

Distill is also the session's autocommit path, with a clean split between the
two kinds of work:

- **Commit (a) — session autocommit.** Every vault path the parent session
  wrote directly (write/edit tool calls, shell redirects) is copied
  byte-for-byte into the distill worktree *before* the agent runs and committed
  alone as `autocommit: <n> files written by session <label>`. A session only
  ever commits paths in its own touched set, so two parallel distills never
  commit each other's files; a path both sessions wrote is committed by
  whichever distill runs first and the second sees it already on origin.
- **Commit (b) — distill.** The agent's own notes, and its own edit layered on
  top when it touches a session-written file.

When the vault has an `origin` remote, the whole integration happens in the
worktree: fetch, merge `origin/<default>` (conflicts resolved there, unioning
both sides for notes), rebuild the two commits linearly on top of it, and push
both. The shared vault checkout is never checked out, squashed, or pulled —
the vault's own sync fast-forwards it after the push lands. Without an origin,
the same two commits are fast-forwarded into the local default branch.

A run succeeds only when `origin/<default>` provably contains the distill
commit (`merge-base --is-ancestor` after a fresh fetch), otherwise the wrapper
writes `failed:push-not-landed` and appends the outcome plus the dangling SHA
to `.napkin/distill/errors/failures.log`, which the next session surfaces.

## Where auto-distill runs

Auto-distill (the interval and the final distill on shutdown) runs only in a **top-level session**. Three signals decide it, in this order:

1. **The explicit role entry.** A session holding a `custom` entry with `customType: "subagents:role"` never runs auto-distill, at any depth. `@cad0p/pi-subagents-tintinweb` (0.22.0) writes it into every child before extensions bind, so `session_start` already sees it in `ctx.sessionManager.getEntries()`; a resume writes it before the child session is created, and a `/fork` into an `inherit_context` child copies the parent's entry and appends the child's own. The gate matches the customType and deliberately ignores the payload: the entry is the child's own statement that it is a subagent, so an absent, renamed or future-versioned `data` still refuses. It is re-read at each auto spawn from the same in-memory entries — no file read.
2. **The process opt-out**, `NAPKIN_DISTILL_AUTO=off` (also `0` or `false`; case-insensitive, surrounding whitespace ignored). An opted-out session arms no interval, paints no status entry and spawns no shutdown distill; unset, empty or any other value changes nothing. This is the carrier for an orchestrator that runs one `pi --mode rpc` worker per process, where an RPC session is eligible by design. Manual `/distill` and `/distill-auto-this-session` are unaffected, and the variable arms **no fence**: the child marker stays `NAPKIN_DISTILL_NO_RECURSE`, which `isDistillChild` uses to fence a distill child's tools. The variable is read once, at `session_start`.
3. **The `hasUI` / mode backstop** for hosts that write no marker: `ctx.hasUI` plus a host-bound mode that is not `"print"` (`"tui"` in the TUI, `"rpc"` under RPC).

A `pi -p` that you run yourself has no window, but it is saved once, at its end. A `pi -p` that a pi agent started from its shell isn't: pi's bash tool gives it `PI_SESSION_ID`. Nothing marks a `pi -p` that a script, cron, an extension or another program's agent starts, so it is saved as yours is; start it with `NAPKIN_DISTILL_AUTO=off` when you don't want that. A terminal opened from an agent's shell (a tmux server started there) hands `PI_SESSION_ID` on, so a `pi -p` typed in it isn't saved either; `unset PI_SESSION_ID` there changes that.

Hosts that load extensions in-process — subagent extensions such as `@cad0p/pi-subagents-tintinweb`, SDK embedders — activate this extension once per child session with their own `session_start` / `session_shutdown`. The role entry refuses them wherever their host binds them. Today pi-subagents passes no mode when it binds extensions and the child reports pi's default `mode === "print"`, so both the entry and the backstop refuse it; a host that binds a child with `"tui"`/`"rpc"` is refused by the entry alone. In every case a child arms no interval and spawns no distill: its work already reaches the vault through the parent's tool result, which the parent's own distill captures.

A session's header `parentSession` is intentionally **not** the signal: pi also sets it for `/fork`, `/tree` branch creation, clone and `/new` with a parent, and those top-level sessions stay eligible. Manual `/distill` is unaffected — it works in any session that can invoke the command.

## Non-blocking spawn and the session snapshot (issue #173)

Starting a distill no longer touches the workspace. pi's tick and the
shutdown handler do only the cheap part — read config, `stat` the session,
write a run-state request, spawn the detached wrapper — and everything
expensive (stale sweep, full vault health check, `git worktree add`, the
session fork, the session-writes copy, the prompt build) runs in the
wrapper's build helper after pi's main thread is free. Measured block on the
reference harness: 1.7–6.8 ms per path (was 3.5 s and 5.1 s for the 5.4 MB
and 11.5 MB sessions).

The request records **the session byte length at decision time**, and the
helper forks exactly that prefix (trimmed to the last newline, pinned by
inode and size). Consequences worth knowing:

- Entries pi appends after the decision are not in this distill; the next
  tick or shutdown covers them. That is the old behaviour too — the size was
  always sampled before the fork — but it is now explicit and enforced.
- A write the agent performs *after* its last turn (a shutdown-time edit)
  can therefore land in the vault after the snapshot and ride the next
  distill's autocommit instead of this one's.
- A session file replaced wholesale (not appended to) invalidates the
  snapshot; the build fails loudly (`failed:workspace-build`) rather than
  forking bytes the decision was not made on.

### The child's own session name (#223)

The fork a run resumes is a copy of the parent's session prefix, its
`session_info` entry included, so `getSessionName()` in the child answers
with the *parent's* name: `ListAgents` and the session list show the run as a
second copy of the interactive session. When the parent is named, the spawn
records `<name>-distill` in the run-state (`distillSessionName`), the helper
emits it as `DISTILL_SESSION_NAME`, and the wrapper hands it to the child as
`pi --name`. An unnamed parent emits an empty value and the child is spawned
exactly as before. Names that cannot ride argv or a shell variable (blank, or
carrying a control character) are treated as unnamed rather than mangled
(`distillSessionName`, `isUsableSessionName`).

## Setup

Enable distill in your vault config:

```bash
napkin config set --key distill.enabled --value true
```

Or edit `.napkin/config.json` directly:

```json
{
  "distill": {
    "enabled": true,
    "intervalMinutes": 60,
    "model": {
      "provider": "anthropic",
      "id": "claude-sonnet-4-6"
    }
  }
}
```

## Configuration

All distill settings live in `.napkin/config.json` under the `distill` key:

| Field | Default | Description |
|-------|---------|-------------|
| `distill.enabled` | `false` | Enable automatic distillation |
| `distill.intervalMinutes` | `60` | The longest that new words wait while the session keeps working |
| `distill.model.provider` | `"anthropic"` | LLM provider |
| `distill.model.id` | `"claude-sonnet-4-6"` | Model for distillation |
| `distill.pipeline` | `"ops"` | `"ops"` (scratch dir + `napkin land`) or `"worktree"` (the one-release fallback) |
| `distill.maxParallel` | `4` | Concurrent runs per vault (clamped 1–64). Runs past the cap wait in the detached helper, FIFO, and start when a slot frees (`failed:queue-timeout` past the bound). |


## Manual trigger

Use `/distill` in pi to manually trigger distillation of the full conversation.

## Turn off for this session

`/distill-auto-this-session` turns auto-distill off or on for the current session only. Manual `/distill` still works regardless.

| Invocation | Effect |
|------------|--------|
| `/distill-auto-this-session` | Toggle (on ↔ off) |
| `/distill-auto-this-session on` | Turn auto-distill on |
| `/distill-auto-this-session off` | Turn auto-distill off |
| `/distill-auto-this-session status` | Report current state and time to next run |

### Status bar indicator

| Display | Meaning |
|---------|---------|
| `distill: 59m30s` | Auto-distill is on — countdown to next run |
| `distill: off (session)` | Auto-distill is off for this session |
| `distill: off` | Distill is disabled at the vault level (`distill.enabled=false`) |
| `distill: off (folder not trusted, use /trust here)` | The vault came with this folder, and you haven't said yes to it ([why](../../README.md#a-vault-that-comes-with-a-repository)) |
| `● distill 12s` | A distillation is currently running |

### Persistence

The off/on state is written into the session file as a `CustomEntry` (it does not enter the LLM context). Resuming the same session with `pi --session <path>` — or picking it from the session list — restores the state. Other sessions (and new sessions) are unaffected.

On resume, a brief notification reminds you when auto-distill is still off, so you don't lose track of it.

Turning auto-distill back on starts the quiet time again instead of firing immediately.

Persistent vault-wide opt-out still lives in `.napkin/config.json` (`distill.enabled`).

### Notes

- `/distill-auto-this-session off` does **not** interrupt a distillation already in flight. It only suppresses future scheduled runs.
- If `distill.enabled` is `false` in the vault config, the command warns that the session flag has no effect — enable distill in the vault config first.
- Forking a session with auto-distill off carries the state forward (the CustomEntry is copied with the rest of the session). Run `/distill-auto-this-session on` in the fork to turn it back on.
