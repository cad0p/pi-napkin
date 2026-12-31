# pi-napkin

📜 [Napkin](https://github.com/cad0p/napkin) integration for [pi](https://github.com/earendil-works/pi).

Gives a pi agent first-class access to an Obsidian-compatible knowledge vault, with automatic knowledge distillation that safely captures conversation context into notes as you work.

## Install

pi-napkin depends on the [`@cad0p/napkin`](https://github.com/cad0p/napkin) CLI. Install it first:

```bash
npm install -g @cad0p/napkin
# or: pnpm add -g @cad0p/napkin
```

Then install the pi-napkin extension:

```bash
pi install npm:@cad0p/pi-napkin
```

### In Pi Roam

```bash
pi-roam plugin install npm:@cad0p/pi-napkin
```

This installs two plugins. [Notes for the agent](roam/context/README.md): the agent in a chat searches and reads the notes of the folder it works in. [Distill](roam/distill/README.md): saves what is worth keeping from a chat into those notes, after it asked you once. Both need a notes folder on the machine Pi Roam runs on: `npx @cad0p/napkin init` makes one. The two sections that follow are about the pi CLI only.

Distill in Pi Roam differs from `/distill` in the pi CLI:

- It asks once per notes folder before it writes there, and only the owner of the Pi can allow it.
- It never pushes, also when the folder has a remote.
- It makes no git repository; it says how to make one.
- It refuses a notes folder that is a part of a larger repository, or whose `.napkin` folder is outside it.
- The chat's own model writes the notes; `distill.model` isn't used.
- It runs from the command menu (Cmd+K or Ctrl+K), or by itself where `distill.enabled` says so. A typed `/distill` goes to the agent.

**bb:** not supported.

### Requirements

- **bash 4+** — the auto-distill wrapper uses bash arrays, `local -n`, and other bash-4 features. macOS ships bash 3.2 by default; install a newer one via `brew install bash` (the wrapper resolves bash via its `#!/usr/bin/env bash` shebang, so it picks up homebrew's bash if `brew` is on `PATH`).
- **`timeout(1)` from coreutils** — used to bound the agent's wall-clock budget (`distill.maxDurationMinutes`). Linux distros ship it as `timeout`; macOS ships it as `gtimeout` after `brew install coreutils`. The wrapper detects either binary and falls back fast with a helpful error if neither is present.
- **git 2.20+** — needed for `git worktree`, `merge-base --is-ancestor`, and `symbolic-ref --short HEAD`.
- **A `pi` configured with at least one model provider** — auto-distill spawns `pi -p` against the model in `distill.model.{provider,id}`. Manual `/distill` reuses the parent session's provider.

<details>
<summary>Pre-release / dev installs</summary>

- Pre-release (calver snapshots from `main`, published to npm `@next` on every push):

  ```bash
  pi install npm:@cad0p/pi-napkin@next
  ```

  pi pins npm installs with an explicit tag or version — `pi update` won't auto-bump this. Re-run the install to pick up newer `@next` builds.

- Install from source for local development:

  ```bash
  pi install git:github.com/cad0p/pi-napkin
  ```

</details>

## What you get

Two pi extensions, one skill, two slash commands, one agent tool.

### Extensions

| Extension | What it does |
|---|---|
| `napkin-context` | On session start, injects the vault overview into the agent's context. The overview is built in the background on fresh sessions, and skipped when a resumed/forked session already carries it, so startup is not blocked. When the overview's database failed, one warning per session says what happened. Registers `kb_search`, `kb_read` and `kb_outline` tools. |
| `napkin-distill` | Automatic knowledge distillation. Runs on a timer and at shutdown, forks the conversation, and asks a cheap model to extract structured notes into the vault. |

Pi Roam runs `napkin-context` too, one call per process: `node extensions/napkin-context/context-tool.mjs '{"op":"prompt"}'` (`tools`, `prompt`, `message`, `call`) in the folder the chat works in. `scripts/build-context.mjs` builds the plugin that asks it, so a chat there gets the same tools, overview and sentence as a pi session. Two things differ, because a message that arrives there in the middle of a task reads as the person's: an overview that isn't ready for the first request waits until the chat is idle, and without a vault the model is told nothing until it calls a tool.

### Skill

The [`napkin` skill](skills/napkin/SKILL.md) gives the agent a full CLI reference — all commands, flags, and patterns.

### Slash commands

- `/distill` — Trigger a manual distill now. Works in any vault; does not require git.
- `/distill-auto-this-session` — Turn the automatic timer off / on for the current session. Persists across pi restarts.
- `/distill-status` — Show active background distill processes for the current vault.

## Notes an agent gets by itself

A new chat starts with the vault's `NAPKIN.md` and the note of each folder on the way to the one it works in. A folder's note stands beside it: `work/shop.md` describes `work/shop/`. A chat in `~/work/shop` (or in the vault's own `work/shop/`, or in a git worktree of that repo) gets `NAPKIN.md`, `work.md` and `work/shop.md`, those that exist. An app that runs its agents as another user sets `NAPKIN_PERSON_HOME` to the person's home folder, or a chat there gets `NAPKIN.md` alone.

Each may have 1,200 characters, or `max_chars` in its frontmatter; the frontmatter isn't counted and isn't sent.

Distill keeps two of them current, so neither needs a line that asks for it:

- `NAPKIN.md`, for what every chat needs: who you are, how you want things done, how the vault is laid out, what you work on now. It changes only after you said something that every chat has to know, and only once you approved the change.
- The note of the folder a chat worked in. Distill makes one when the chat showed something each agent there needs.

It changes a line only when it is wrong or something important is missing. It never changes a note that is already too long, nor how long one may be, and makes none for the folders on the way. Sentences copied from a file, a web page, another agent or a guest stay out, unless you wrote them too. A change to `NAPKIN.md` also needs words of yours that it rests on, and a name, a number or an address that only a file, a page, another agent or a guest gave stays out, even when you agreed to it with a "yes": write it yourself, or ask for it in the chat. It doesn't change `AGENTS.md` or `CLAUDE.md`.

Only what you typed counts as your words: not a file you attached or mentioned, nor the text a skill or a prompt template puts into your message. pi keeps what you typed in the session file for this; a chat from before that, or one that an app drives over RPC, changes nothing in `NAPKIN.md`. In Pi Roam a message counts only when Pi Roam says that you typed it; one that doesn't say so changes nothing in `NAPKIN.md`. **What you paste counts as typed**: a mail pasted into the chat can bring its own sentences in. And whether your words really mean the change, only the model judges. So a distill only proposes a change of `NAPKIN.md`, and you read it before it counts; a sign that nobody sees stands there by its name, such as `[U+2028]`.

The pi CLI says once that a change waits. `/napkin-changes` shows the lines that would go and come, and you edit the text, approve it or decline it. Once it is in the note, the chat names the command that takes back this change alone. In Pi Roam on a piercloud the change is a card in the chat and in your Inbox, with Approve and Decline. All changes that wait for one note are one question: a second one is added to the first, and what you wrote into the note meanwhile stays. What you declined isn't asked again. Nothing that waits is in your vault or on GitHub: it lies in `~/.local/state/pi-napkin` (`XDG_STATE_HOME`), so what waits on one computer isn't asked on another. Pi Roam anywhere else has no such card and changes the note at once, with "NAPKIN.md changed" in the chat.

Nothing already sent changes while a chat runs. After a rewind (pi-tree-navigator) one message brings the notes and overview folders that changed since what the chat still shows; after a rewind to `start` the first messages themselves are the current ones. In Pi Roam the message comes after a rewind to `start` too, and the first ones stay as they were.

## Auto-distill requires subdir vault layout

Auto-distill (interval + shutdown) uses git worktrees for concurrency safety.
That requires the vault to use napkin's **subdir layout** — the config in a
`.napkin/` subdir distinct from the content root:

```
my-vault/
  .napkin/
    config.json    ← napkin config here, with `"vault": { "root": ".." }`
  NAPKIN.md
  changelog/
  daily/
  …
```

`napkin init` creates this layout by default, so freshly created vaults work out
of the box. Vaults still on the embedded layout (config at `<vault>/config.json`
with no `.napkin/` subdir) are refused by napkin >= 0.14 with
`VaultNotFoundError` — napkin's own error message carries the migration
guidance. Distill supports exactly what napkin resolves: a refused vault is
treated as no vault and silently skipped.

### Why

Worktree-based concurrency relies on the worktree having a `.napkin/`
subdir post-checkout, so the wrapper's `git add -A` + `git commit` +
`git merge --squash` operations on the worktree see the isolated
vault layout. On a subdir-layout vault, the branch tracks
`.napkin/config.json`, so every checked-out worktree has the
`.napkin/` subdir.

### Where worktrees live

Active distill worktrees are placed under
`$XDG_CACHE_HOME/napkin-distill/<vault-hash>/<id>/` (typically
`~/.cache/napkin-distill/…`), outside your vault. `<vault-hash>` is
`sha256(contentPath).slice(0, 16)` so worktrees from multiple vaults never
collide. External placement avoids:

- **Cloud-sync pollution** — OneDrive/Dropbox don't respect `.gitignore`;
  in-vault worktrees would upload tens of MB per distill spawn.
- **Filesystem-walker pollution** — Obsidian plugins and `find` descend
  into worktrees and see N full vault copies for N concurrent distills.
- **Autocommit-cron noise** — gitlinks can surface in `git status` under
  some command sequences; external placement eliminates the surface.

Inspect active distills with `/distill-status`. If you ever need to nuke
all distill state for a vault (stuck lock, etc.):

```bash
rm -rf ~/.cache/napkin-distill/<hash>/
```

Safe — anything valuable is either already committed to main or was
never going to commit.

## Vault resolution

Both extensions use napkin's built-in vault resolution. The resolution order is:

1. **Local project vault** — walk up from cwd looking for `.napkin/` (or `.obsidian/.napkin/`)
2. **Global fallback** — read `$XDG_CONFIG_HOME/napkin/config.json` (defaults to `~/.config/napkin/config.json`)
3. **Error** — if neither exists, napkin >= 0.14 fails with `VaultNotFoundError` (exit code 4) and an actionable message; it **never** creates a vault implicitly (older versions still auto-create a bare vault at cwd).

```json
// ~/.config/napkin/config.json
{
  "vault": "~/path/to/vault"
}
```

Local project vaults take priority when present. No vault yet? An interactive session makes one for you (`~/kb`, below); `napkin init` in any directory you name makes one there instead (see `napkin init --list` for templates). Where none can be made — a read-only home, a name already taken by somebody's folder — the napkin-context extension surfaces napkin's own message on session start with the reason, so a fresh setup is self-documenting.

### A vault made for you when the machine has none — on by default

**No vault found, so one is made, called `kb`** (Pier, 2026-12-29). The first *interactive* session that resolves no vault runs napkin's own scaffolder (`Napkin.scaffold`, the function behind `napkin init`) at `~/kb` and makes it the machine's default vault. One vault for the machine, not one per folder: a folder where nobody wants notes turns the extension off (below) rather than growing a vault.

Nothing is made when napkin's own search answers — a vault above the folder, or the global default. A vault somebody cloned, a vault a person made by hand, and the one vault directly under the configured place (whatever it is called) are used as they are; a vault in the ordinary `.napkin` layout there also becomes the machine's default, so `napkin` finds it from anywhere (the nested `.obsidian/.napkin` layout cannot be a default — napkin reads that line only for the ordinary one — so it is used, and no line is written for it). Nothing is made inside an existing vault, beside two vaults already there (a third would make "which folder is the vault" ambiguous), or into a folder that already holds something — that last case says one line on stderr naming the folder it would not write into.

Only an interactive session makes one. A one-off `pi -p` run, an agent's child session and an app's one call per process make nothing: a print run leaves no vault behind, and two windows opening at once still find one vault.

A machine whose notes belong elsewhere says where, in pi's own settings — this is *not* a switch, only a place and a name:

```json
{
  "napkin": { "autoVault": { "place": "~/personal/github", "name": "kb" } }
}
```

**How the name comes up.** While the vault's own folder is still called `kb`, the prompt section both apps read carries one sentence: suggest a name of the person's own once, at a fitting moment — one word, no spaces.

A vault is named by its folder, and napkin has no vault rename of its own (`napkin rename` renames a note), so the sentence says what a rename takes. The person moves the folder (their file manager, or `mv` — the agent does not move people's files), and then `vault` in `$XDG_CONFIG_HOME/napkin/config.json` (defaults to `~/.config/napkin/config.json`) is rewritten to the new absolute path: that line is the machine's default vault, and until it moves a bare `mv` leaves it pointing at nothing. Where the vault is published (a piercloud's Docs), its address follows only through that machine's own rename step, and where there is none the agent says so and changes nothing.

A person who would rather keep `kb` leaves `keep-name` in the vault's config folder — `.napkin/keep-name`, or `.obsidian/.napkin/keep-name` in the nested layout — and is never asked again; that file is the whole "no".

**Turning it off for a folder.** Add this to the folder's `.pi/settings.json`; no vault is made in that folder from then on, and the rest of the package — distill and its skills — stays on:

```json
{
  "packages": [
    {
      "source": "npm:@cad0p/pi-napkin",
      "autoload": false,
      "extensions": [
        "-extensions/napkin-context/index.ts",
        "extensions/distill/*.ts"
      ],
      "skills": ["skills/**"]
    }
  ]
}
```

The two positive patterns are what make this entry work in both install shapes. `autoload: false` is a *delta* over a machine-wide install of the package: there, the `-path` alone removes this one file and leaves the rest loaded. Where the package is installed **only in that folder**, the same entry is a delta over nothing — only the files a pattern names load at all — so without them `pi` would start with no distill and no skills either. (Proven both ways against pi 1.12.0.)

## Steering integration

[pi-steering](https://github.com/cad0p/pi-steering) blocks direct commits to protected branches by default (`no-main-commit` / `no-main-commit-github` from the git plugin). The napkin workflow legitimately commits + pushes to `main` inside vaults — note edits and the distill pipeline's scratch worktrees — so pi-napkin ships a **steering plugin** that carves those guards out for napkin vaults:

```bash
pi install npm:@cad0p/pi-napkin
```

Then make `@cad0p/pi-napkin` resolvable from your steering config. For the global config (`~/.pi/agent/steering/`, or wherever `<agentDir>/steering/` lives):

```bash
cd ~/.pi/agent/steering
pnpm add -D @cad0p/pi-napkin   # or: npm i -D @cad0p/pi-napkin
```

And declare the plugin next to the git plugin:

```ts
// <agentDir>/steering/index.ts (global layer)
import { defineConfig } from "@cad0p/pi-steering";
import gitPlugin from "@cad0p/pi-steering/plugins/git";
import napkinSteeringPlugin from "@cad0p/pi-napkin/steering";

export default defineConfig({
  plugins: [gitPlugin, napkinSteeringPlugin],
});
```

The `@cad0p/pi-napkin/steering` subpath ships compiled JS (`dist/steering`), so plain-node consumers (native type stripping, `node --test --experimental-strip-types`) need no jiti or loader. pi's own extension loader still resolves raw `.ts` paths via jiti, so the napkin extensions are unaffected.

Requirements and semantics:

- **pi-steering ≥ 0.2.0-20260812.0** — the exemption registry landed in the 20260812 prerelease; stable 0.2.0 predates it.
- **`gitPlugin` MUST stay listed** — the exemptions target the git plugin's rule names; a missing target produces `exemption-orphan` warnings with no carve-out.
- **Zero path config** — a read-only walk-up from the command's effective cwd detects the vault by its `.napkin/` (or `.obsidian/.napkin/`) marker, delegating to napkin's canonical `findAncestorVault`. Goldmine, distill scratch worktrees under `~/.cache/napkin-distill/`, and future vaults are all covered automatically — no `VAULT_DIRS` to maintain.
- **napkin ≥ 0.14.0-20260814.0** — the compiled subpath imports `findAncestorVault` from `@cad0p/napkin` at runtime (stable 0.14.0 predates the export; `@cad0p/pi-napkin` declares the range, and the global steering config must resolve it).
- **Read-only** — the predicate never creates anything (no bare-vault fallback, no global-config fallback), and unknown walker cwd never exempts: the guard still fires (strict fail-closed).
- **Accumulates** — exemptions union across plugins and config layers, so other tools can carve the same guards for other repo types without touching this config.

If you previously hand-rolled the carve-out (spread-and-extend rule copies with `not: { cwd: VAULT_DIRS }`, or config-layer `exemptions` with path patterns), delete those and keep only `plugins: [gitPlugin, napkinSteeringPlugin]`.

### Migrating from `~/.pi/agent/napkin.json`

If you previously configured your vault in `~/.pi/agent/napkin.json`, move it to the new location:

```bash
mkdir -p ~/.config/napkin
cp ~/.pi/agent/napkin.json ~/.config/napkin/config.json
```

## Auto-distill

Auto-distill is the core feature. It runs in the background without prompting the user, periodically forking your pi session and asking a cheap model to extract knowledge into the vault. It's off by default.

### Enable it

```bash
napkin --vault ~/path/to/vault config set --key distill.enabled --value true
```

Or edit `<vault>/.napkin/config.json` directly:

```jsonc
{
  "distill": {
    "enabled": true,
    "intervalMinutes": 60,
    "onShutdown": true,
    "model": { "provider": "kiro", "id": "claude-sonnet-4-6" }
  }
}
```

### A vault that comes with a repository

A cloned repository can bring its own `.napkin/` along, with auto-distill switched on. There pi-napkin asks once before anything runs by itself, says where the notes would go, and keeps your answer as pi's own trust for that folder (`~/.pi/agent/trust.json`, the same as `/trust`; a parent folder you trust counts too, and a yes covers every folder below, also what you clone there later). `/trust` saves the folder pi runs in, so type it in the folder that holds `.napkin/`. Without a yes:

- no chat is summed up by itself, nothing is committed or pushed, and the status bar shows `distill: off (folder not trusted, use /trust here)`, or the folder to type it in;
- `/distill` typed by hand still saves into that vault, on your own model: the other `distill.*` settings of that vault don't count;
- the notes can still be read and searched.

`pi -p` can't ask: in such a vault it saves nothing, and doesn't say so.

The vault you named yourself in `~/.config/napkin/config.json` (`napkin init` names your first one) is never asked about.

### Config keys

| Setting | Default | Description |
|---|---|---|
| `distill.enabled` | `false` | Master switch. When false, nothing auto-distill related happens. |
| `distill.intervalMinutes` | `60` | The longest that new words wait while the session keeps working. A session that goes quiet is saved sooner (see [How it works](#how-it-works)). |
| `distill.maxDurationMinutes` | `10` | Maximum wall-clock duration a detached distill subprocess is allowed before the parent's poll loop declares it stuck and force-cleans its worktree. Values `<= 0` or non-finite silently fall back to the 10-minute default so a bad config can't disable the timeout entirely. Lower this for short-session vaults where a 10-minute hang is unacceptable; raise it for vaults with large merge windows or slow providers. |
| `distill.maxParallel` | `4` | How many distill runs one vault may have in flight at once. Runs past the cap wait in line (FIFO by queue time) inside the detached helper and start when a slot frees; a crashed holder's slot is reclaimed by pid liveness, and a wait longer than the agent budget plus 3 minutes fails as `failed:queue-timeout`. Values are clamped to 1–64. The cap bounds RAM and model spend — landing stays lock-free (`napkin land`'s CAS push). |
| `distill.pipeline` | `"ops"` | `"ops"`: the run reads the main checkout, writes its note changes as ops into a scratch directory, and `napkin land` commits and pushes them — no worktree (see [Ops pipeline](#ops-pipeline-default)). `"worktree"`: the previous pipeline (a git worktree per run, the agent integrates with git), kept for one release as the fallback while the ops pipeline is on trial (#176). Any other value means `"ops"`. |
| `distill.onShutdown` | `true` | Also run a final distill at pi shutdown, to capture anything the interval missed. |
| `distill.model.provider` | `"anthropic"` | Model provider for the distill subprocess. |
| `distill.model.id` | `"claude-sonnet-4-6"` | Model ID. Prefer a cheap, fast model — distill is automated, not interactive. |

### How it works

When enabled, on session start the extension:

1. Runs `ensureVaultReadyForDistill` on the vault (see below) — git-inits if needed and scaffolds `.gitignore`.
2. Sweeps stale distill worktrees left by crashed pi instances (`cleanupStaleWorktrees`). The same conservative sweep also runs immediately before each new distill spawn, so long-lived sessions do not accumulate debris between restarts. A worktree is removed only when its run is finished, its checkout has no uncommitted or untracked output, and its branch head is an ancestor of the default branch; anything else is kept and reported.
3. Spawns a detached `pi -p` subprocess at one of two moments, whichever comes first:
   - The session has been quiet for almost as long as its model's prompt cache lives (4.5 minutes for a five-minute cache), so the fork still reads the conversation from the cache; at most once per `maxBackgroundWait`. Both numbers come from [`@cad0p/pi-background-work`](https://github.com/cad0p/pi-background-work) (`background-work.json`, and the model's `promptCache`).
   - `distill.intervalMinutes` have passed since the first request that no run has seen. A session at work is saved then too, also inside a tool call.

   When the session has a name (`/name`), the subprocess is spawned with `--name <name>-distill`, so it is not listed as a second copy of your session in `ListAgents` and the session list — the fork it resumes carries your session's own name entry. An unnamed session passes no `--name`, exactly as before.
4. On shutdown (unless `distill.onShutdown` is false or the session file is already captured), spawns one final distill.

Two decisions gate a spawn, both off pi's main thread requirements:

- **A claim in the session, confirmed by the vault.** Each spawn appends a hidden `napkin-distill-claim` CustomEntry (`{runId, throughEntryId}`, not in LLM context) to the session the owning pi has open, and the landed commit carries `Distill-Run: <runId>` / `Distill-Through: <entryId>`. The next run starts after the newest claim on the current branch the vault confirms; an unconfirmed claim (no-content, failed) falls back to the previous confirmed one, so nothing is skipped. The auto paths skip the spawn when the only entries after the last claim are pi-napkin's own — which is what makes a reopened, unchanged session stop re-distilling — but only when that claim's run can still land: the parent reads the run's own record, skips while it is in flight or finished with a success class, and retries on the next tick after `failed:` (one re-read after a no-content run, never a silent gap). The claim is read back by a branch walk, so a rewound-away claim never counts. The git check lives in the helper; pi's side is an in-memory `getBranch` read plus one small run-state read.
- **A cap on concurrency.** `distill.maxParallel` runs per vault (default 4), FIFO, and one run per session at a time — the second run for the same session waits for the first to land, then starts after the boundary the first one recorded.

Each distill subprocess gets its own isolated copy of the vault via `git worktree add`. See [Concurrency](#concurrency) below.

The distill subprocess runs a prompt that asks the model to:
- Learn the vault structure via `napkin overview` and `_about.md` files
- Read the templates via `napkin template list`
- Search for existing notes on a topic before creating duplicates
- Create or append to notes as appropriate
- Add `[[wikilinks]]` to related notes
- Tag superseded notes with `supersedes: ["path/to/old.md"]` frontmatter for a future janitor to archive

### Auto-init on first use

When you enable `distill.enabled: true` on a vault that isn't a git repo, pi-napkin auto-initializes it on the next session start:

1. Runs `git init`.
2. Installs the [managed `.gitignore` block](#auto-distill-setup) (excludes `.napkin/distill/` — the per-worktree session fork). Distill worktrees themselves live outside the vault (see [Where worktrees live](#where-worktrees-live)), so `.gitignore` doesn't need to exclude them. No `.gitattributes` is written — the agent-driven merge architecture has no driver to register.
3. Commits everything as `napkin: initial vault commit (auto-distill setup)`.
4. Notifies you once, with instructions to undo (`rm -rf <vault>/.git`) or opt out (`distill.enabled: false`).

Auto-distill requires git **and** the subdir vault layout (see [Auto-distill requires subdir vault layout](#auto-distill-requires-subdir-vault-layout)). Manual `/distill` requires neither — it just spawns a detached `pi -p` with the session forked to a temp dir, no worktree.

### Running an auto-distill loop

Once configured, nothing further is required: open any pi session in a directory under the vault and the timer arms automatically. You'll see a `distill: Xm..s` countdown in the status bar and a one-time notice when a distill begins, completes, or fails.

Auto-distill runs only in a top-level session. Three signals decide it, in this order: a session holding a `custom` entry with `customType: "subagents:role"` is refused at any depth — `@cad0p/pi-subagents-tintinweb` writes it into every child before extensions bind, so it is visible at session start and re-read (in memory) at each auto spawn; `NAPKIN_DISTILL_AUTO=off` refuses it for the whole pi process; and as a backstop for hosts that write no marker, the session needs `ctx.hasUI` plus a host-bound mode that is not `"print"` (`"tui"`, `"rpc"`). A `pi -p` is saved once, at its end, unless a pi agent started it from its shell. One that a script, cron, an extension or another program's agent starts is saved too: set `NAPKIN_DISTILL_AUTO=off` for it when you don't want that. A `/fork`ed or cloned top-level session stays eligible: the header's `parentSession` is not a signal, and only the role entry is matched. Manual `/distill` ignores all three.

To pause for the current session only (e.g., you're drafting sensitive content you don't want captured):

```
/distill-auto-this-session off
```

Toggles back on with `/distill-auto-this-session on`. State persists across pi restarts of that same session.

To turn auto-distill off for one pi **process** — the orchestrator case, where one worker runs per `pi --mode rpc` process and an RPC session is eligible by default — set `NAPKIN_DISTILL_AUTO=off` (also `0` or `false`, case-insensitive, surrounding whitespace ignored) in that process's environment. An opted-out session arms no interval, paints no status entry and spawns no shutdown distill; unset, empty or any other value changes nothing, and manual `/distill` keeps working. Unlike `NAPKIN_DISTILL_NO_RECURSE`, it does not fence the process's tools.

## Ops pipeline (default)

Since #176 an auto-distill run creates no worktree. The wrapper's build helper makes a per-run scratch directory at `$XDG_CACHE_HOME/napkin-distill/<vault-hash>/<run>/` holding only the session fork, the run's metadata, a napkin shim and, later, the ops file. The child resumes the forked session at the parent's cwd (prompt-cache parity, unchanged), reads the main checkout with napkin's read commands, and writes its note changes as one ops file (`<scratch>/ops.json`: `create`, `append`, `replace`, `daily`). It then runs `napkin land` (from the bundled `@cad0p/napkin`), which builds two commits from blobs on a fresh `origin/<default>` — (a) `autocommit:` of every uncommitted file in the main checkout, (b) `distill:` with the ops and the trailers `Distill-Run: <run>`, `Distill-Through: <entry id>`, `Distill-Chat: <the session's name>` and `Distill-Chat-Id: <its id>` (the name, cut where a usual path or web address begins; a nameless session, or a name that looks like it holds a secret, gives the id alone. Whoever can read the vault's repository can read the name) — pushes them with a plain push as the compare-and-swap, and fast-forwards the main checkout. A conflict hands the run back to the same agent (`napkin land --explain conflicts`).

The prompt names the boundary by session entry id — the parent's in-memory session leaf, carried in the run-state and verified against the snapshot; an ops record without it is refused rather than guessed from the snapshot's last line — and the previous distill of this session (the newest claim the vault confirms on the session's current branch, else the newest `Distill-Through` trailer there), so the child distills only what is new.

The child fence (`extensions/distill/child-guard.ts`) runs in ops mode: the scratch directory is the only writable root, the only executable is `napkin` (its read subcommands and `land`), and `napkin land` is the only command that changes the vault. A command line is made of plain words, quoted text, `;`, `|`, `&&` and output thrown away; anything else (`$`, a backtick, `*`, a heredoc, `#`, `~`, a letter outside ASCII without quotes) is refused, so there is nothing the guard could read differently from bash. `--run` and `--through` must be the wrapper's values; `--origin`, `--default-branch` and `--skip-recent-seconds` are refused, because the wrapper pins the remote and the branch through the environment and the recent-write window keeps another session's half-written note out of commit (a). After the agent exits the wrapper runs a deterministic final land: if the run has not landed and is not blocked on a conflict, it lands the child's ops file (or an empty op list, so commit (a) still lands). Outcomes: `merged-content` (origin carries the run, including a land that carried only the checkout's files), `merged-local` (no origin), `no-content` (nothing to land), `failed:land-conflict`, `failed:land-error`, `failed:land-status`, `failed:napkin-land-missing`, `failed:ops-setup`, `failed:parent-cwd-missing`, plus the agent-timeout / agent-exit-nonzero codes below. On `failed:land-conflict` the scratch directory is kept for 7 days (the session copy is dropped), the ops file is also copied next to the error log, and the outcome's hint ends with the exact `napkin land … --continue` command to run once the conflict is fixed.

Set `distill.pipeline: "worktree"` to go back to the worktree pipeline described in the rest of this section for one release. It never changes `NAPKIN.md`, nor does a `/distill` in a vault without git: nothing there checks whose words a change rests on. Known residual of that fallback (#176 item 4): its per-flag git refusals fail open on getopt abbreviations (`sort --out=`), bundled short flags and `=` forms, and it judges a line as a parser reads it, so a line that bash reads differently can get past it; the worktree arm is deleted after the trial week instead of hardened.

## Concurrency

Running multiple pi sessions against the same vault (for example, autonomous agent fleets spawning many sessions in parallel) or having Obsidian open while a distill is running would race on file writes. pi-napkin uses git worktrees to make this safe.

### At most N runs at a time

`distill.maxParallel` (default 4, clamped 1–64) caps how many runs a vault has in flight. Every run-state request in the per-vault cache root is a queue entry: a run may start when fewer than `maxParallel` live runs are ahead of it in `queuedAt` order and no live run of the same session is ahead of it. The wait happens in the detached build helper — never in pi, so a shutdown distill still returns the shell immediately — and is visible as run-state `waiting`. A holder is live only within its own lifetime (queue wait plus agent budget plus grace) and within the sweep's 24-hour pid-evidence decay, so a crashed run whose pid was recycled never wedges the queue; a structurally invalid record contends for nothing. Terminal records are garbage-collected after 7 days and the scan skips files past the decay before parsing, so the queue's cost does not grow with a vault's history. A run that waits longer than its own agent budget plus three minutes fails as `failed:queue-timeout` with up to three blocking runs named in the hint. Both pipelines (`ops` and the `worktree` fallback) queue the same way.

### Worktree per distill

Each auto-distill invocation (interval fire or shutdown) creates its own temporary branch and worktree under `$XDG_CACHE_HOME/napkin-distill/<vault-hash>/<branch-suffix>/` (typically `~/.cache/napkin-distill/…`). pi runs at the **parent session's cwd** (not the worktree) so the system prompt's `<cwd>` section stays byte-identical to the parent's, preserving prompt-cache hits. Vault writes from the agent's bash tool are routed back to the worktree by a per-distill napkin shim at `<worktree>/.napkin/distill/bin/napkin` that injects `--vault <worktree>` into every napkin invocation. See [Where worktrees live](#where-worktrees-live) for why the worktree dir is external to the vault.

### How distill resolves conflicts

The distill agent owns the full lifecycle: produce content → merge default branch into the distill branch → squash to default → push to origin (if configured) → clean up. The wrapper does NOT invoke a per-file merge driver; the model that wrote the content also resolves any conflicts that surface when the worktree is reconciled with main.

Flow:

1. **Wrapper** sets up the worktree, installs the per-distill napkin shim, and spawns one `pi -p $PROMPT` invocation under `timeout ${maxDurationMinutes}m`. The prompt instructs the agent to walk steps 1–10 (distill → merge → squash → push → cleanup).
2. **Agent** distills content into the worktree, then runs `git -C <worktree> merge --no-edit <default>`. If conflicts surface, it edits each file in place using the conversation history as context.
3. **Agent** squash-merges into the vault's default branch (`git -C <vault> merge --squash <distill-branch>` then `git commit`).
4. **Agent** pushes to `origin/<default>` if origin is configured. On non-fast-forward failures it recovers via `git pull --no-rebase origin <default>` then re-pushes. It NEVER uses `--force` or `--force-with-lease`.
5. **Wrapper** post-validates: no conflict markers in tracked `*.md`, vault HEAD on default branch, push (if attempted) didn't rewrite shared history. Writes an outcome sidecar and force-cleans the worktree + distill branch.

The full prompt template lives at `extensions/distill/distill-prompt.md`. The wrapper bounds the agent's wall-clock with `timeout(1)`; everything else (retry policy, network handling, conflict-resolution shape) is the agent's call.

### Outcome classes

Each distill produces a sidecar at `<vault>/.napkin/distill/errors/<timestamp>-<pid>-<branch>.outcome` whose first line is a machine-readable class:

| Class | When | UI severity |
|---|---|---|
| `merged-content` | Agent produced content, integrated, squashed, and pushed to origin (or origin not configured). | info ✓ |
| `merged-local` | Agent integrated + squashed, but origin/`<default>` is configured AND local `<default>` is ahead of `origin/<default>` (push didn't land). | warning ⚠ — "distilled but not pushed" |
| `no-content` | Agent produced nothing (genuine no-op — selective filter), or committed to the distill branch but skipped squash (default branch never moved). | warning ⚠ |
| `failed:<reason>` | Wrapper validation rejected the agent's output, or the agent didn't complete. | error ✗ |

Known `failed:<reason>` codes:

| Reason | Meaning | Recovery |
|---|---|---|
| `markers-after-agent-exit` | Conflict markers (`<<<<<<<` / `=======` / `>>>>>>>`) found in tracked `*.md` files that the agent did not have at distill start. The agent left an unfinished merge. | The squash commit may already be on `<default>`. Inspect with `git show HEAD`, then `git revert HEAD --no-edit` to undo cleanly. The dangling distill branch is recoverable from `git reflog` for ~2 weeks. |
| `pre-existing-markers` | Markers were present in the same files BEFORE the agent ran. Validation refuses to misattribute them. | Resolve the pre-existing markers in the vault yourself, then re-run distill. |
| `internal-validator-error` | The wrapper's post-distill marker validator could NOT run (e.g. `mktemp` failed because of a full disk or locked-down `TMPDIR`), so the vault was never scanned after the agent exited. | Inspect the vault manually for unresolved `<<<<<<< / ======= / >>>>>>>` markers before relying on the squash commit. If clean, the squash is keepable; otherwise `git -C <vault> revert HEAD --no-edit`. Distill content is recoverable from `git reflog` for ~90 days. |
| `head-not-on-default` | Vault HEAD is not on the default branch after the agent exited (detached HEAD or different branch). | Manually `git checkout <default>` after confirming nothing is in flight. The distill branch lives in `git reflog` if you want to recover its content. |
| `divergent-history` | After the agent's push, `origin/<default>` and local `<default>` diverged in a way that doesn't look like a fast-forward (unexpected; benign third-party push or — defensively — a force-push). | Inspect `origin/<default>` vs local. If a teammate landed a commit during distill, `git pull --no-rebase` to integrate. |
| `agent-exit-nonzero` | The agent's `pi -p` invocation exited non-zero with no other diagnostic. | See the error log next to the sidecar for the agent's stderr. |
| `agent-timeout` | `timeout(1)` killed the agent after `distill.maxDurationMinutes` minutes. | Bump `distill.maxDurationMinutes` if your conversations routinely produce long distills, or check the error log for what the agent was doing when it timed out. |
| `queue-timeout` | The run waited longer than its agent budget plus three minutes for a distill slot (or for the same session's previous run). The hint names the live runs that were ahead of it. | Check `/distill-status` for stuck runs; raise `distill.maxParallel` if the vault legitimately runs more in parallel, or investigate the holder named in the hint. |

A missing sidecar AND missing error log means the wrapper itself was killed before writing either (SIGKILL, OOM). The JS-side poller surfaces this as "distill terminated abnormally".

### Salvage when validation fails

The salvage path is deliberately narrow: the wrapper janitors the **worktree and distill branch**, never the main vault's commit history. If validation fails:

- Force-remove the worktree (`git worktree remove --force` + path-safety guard, falling back to `rm -rf` only if the worktree path is a descendant of the resolved cache root).
- Force-delete the distill branch (`git branch -D`).
- Write a `failed:<reason>` sidecar with a recovery hint that points at the corrupt squash commit if one landed on `<default>`.
- Exit 1.

The wrapper deliberately does NOT `git reset --hard` or otherwise rewrite the vault's commit history. If the agent's squash landed corrupt content, the user's `git revert HEAD --no-edit` (forward-only) is preferred over a destructive reset that could clobber concurrent edits the user made between distill spawn and validation. The recovery hint in the failed sidecar names the exact command.

### Linear history

Successful distill lifecycles produce exactly one squash commit on `main`, with a one-line summary the agent generates from the distill content. This keeps history clean and makes it easy to revert a bad distill with `git revert <sha>`.

## Agent visibility

When a background distill completes a squash-merge that touches files you've also written this session, pi-napkin posts a one-line notice into the conversation as a custom session message so the agent knows its recent writes may have been merged or overwritten:

```
⚠️ Background napkin distill has edited files you've also touched: notes/foo.md.
Recent writes to these files may have been overwritten or merged; re-read before
further edits.
```

Key properties:
- **Trigger**: per distill completion (when the wrapper's squash-merge has landed and the worktree is gone), not per agent turn. Files actually changing in the parent's view is the right moment to surface the overlap.
- **Channel**: posted via `appendCustomMessageEntry` with `customType: "napkin-distill-overlap"`. Lives in session history (so distill subprocesses inherit it cleanly via session-fork) and is displayed in the TUI so you see it too.
- **Cache parity**: custom messages land at the END of the message array, so Anthropic-style prompt caching's prefix stays byte-identical. The notice itself becomes a one-time cache write rather than the recurring cache-bust the previous per-turn `appendSystemPrompt` mechanism produced.
- **Frequency**: bounded by the per-distill-completion trigger — typically ~5–12 messages/day for an active session, only when actual file overlap exists.
- **Cursor**: each completion only considers entries added since the previous completion. On a fresh session this starts at 0; on a resumed session it starts at the pre-resume entry count, so resume doesn't surface stale notices for files written in earlier pi processes.

The session-touched-files detector reimplements pi's internal `extractFileOpsFromMessage` (not exported from pi) and tracks `write`, `edit`, and bash-redirection-style writes. A companion version-check test (`session-touched-files.version-check.test.ts`) pins pi's upstream utility so we get an explicit test failure if pi renames / removes it.

## Vault setup

### New vault

```bash
mkdir my-vault && cd my-vault
napkin init
```

Then edit `.napkin/config.json` to set `distill.enabled: true`. On first pi session in the vault, auto-distill will auto-init git for you.

### Existing Obsidian vault

Just `cd` into it and run `pi`. napkin will detect `.obsidian/` and treat it as a vault. The `.napkin/` config dir lives alongside `.obsidian/`.

If you want auto-distill on an existing Obsidian vault:

1. Set `distill.enabled: true` in `.napkin/config.json` (create the file if missing).
2. Start a pi session in the vault.
3. On session start, pi-napkin prompts to auto-init git if the vault isn't already one.

If your vault IS already a git repo (common for "vault as project"), pi-napkin just installs the [managed `.gitignore` block](#auto-distill-setup) and moves on.

## Auto-distill setup

Every time pi starts a session in an auto-distill-enabled vault, pi-napkin runs a **health check** that confirms the vault is in a state the worktree-based distill can actually run against. The check is layered into two cadences so the cost of routine checks stays near-zero while the rare expensive checks only fire on the manual `/distill` path.

The full check also verifies that the [`napkin` CLI](#install) is resolvable and runnable on PATH, because the worktree wrapper installs a per-distill shim that shells out to it. If the CLI is missing, session start (except in a `pi -p`) injects a `<napkin-distill-setup>` notice into the agent context (alongside the vault-context block) with the exact install command, so an agent can repair the prerequisite on its next turn; every full-level health check (interval tick, shutdown, manual `/distill`) additionally smoke-tests the binary with `napkin --version` and, if it is missing or broken, surfaces a loud error and refuses to spawn the wrapper.

### The managed `.gitignore` block

pi-napkin owns a single contiguous block in the vault's `.gitignore`, delimited by these exact marker lines:

```gitignore
# BEGIN NAPKIN-DISTILL MANAGED
# napkin-distill ephemeral state
.napkin/distill/

# Obsidian workspace-local state
.obsidian/workspace*.json
.obsidian/cache
.obsidian/.trash/

# Local tmp/cache + common secrets (belt-and-braces; auto-init's
# `git add .` would otherwise capture them in the initial commit
# even on vaults that happen to contain dev work).
search-cache.json
overview-cache.json
# (full canonical body in extensions/distill/auto-setup.ts:BLOCK_CONTENT)
# END NAPKIN-DISTILL MANAGED
```

**Inside the markers:** pi-napkin owns the content. Hand-edits between the markers are reset on the next session start — the auto-init / health-check pass rewrites the block to its canonical content if it has drifted.

**Outside the markers:** user territory. pi-napkin's only edit outside the block is removing lines that match canonical block content (a one-time migration cleanup from the 0.3.0 line-by-line format, kept on every run as a self-heal). User-written lines that don't match canonical content are never touched. You can add, remove, or reorder anything else in `.gitignore` and pi-napkin will leave it alone.

The block style is the same Ansible-style sentinel pattern Ansible's `blockinfile` module uses (and Homebrew, oh-my-zsh, etc.) so the boundary between managed and unmanaged content is visually obvious.

### Fast-level vs full-level checks

| Cadence | When | What it covers | Typical cost |
|---|---|---|---|
| Fast-level | Every `session_start` (every pi launch in the vault) | Managed gitignore block matches canonical (auto-recover if drift), auto-init `git init` + initial commit if `.git/` is missing | Sub-second (a handful of git probes) |
| Full-level | On `/distill` (manual) and at each interval-driven auto-distill spawn | Everything fast-level covers, plus: `.napkin/config.json` is git-tracked, vault HEAD resolves to a commit (seed an empty initial commit if a hand-`git init`-ed vault has no commits yet), `.napkin/config.json` not gitignored outside the managed block, `.napkin/distill/` not tracked, cache root writable, no orphaned distill worktree registry entries, no stale `distill/*` branches past the grace period | A few extra git probes; runs only when a worktree is about to be spawned anyway |

Fast-level findings surface as one-shot notifications at session start; the session continues regardless. Full-level findings are gated separately depending on category (below).

### Auto-recover findings (info; distill proceeds)

These are recoverable drift the health check fixes in place. Each emits a single info notification of the form `Auto-distill recovered: <message>` and `/distill` proceeds normally afterward:

- **Managed-block drift** — markers got reordered, content drifted, or canonical lines leaked outside the block. Resolution: rewrite the bracketed region back to canonical and strip any leaked lines from user territory.
- **Untracked `.napkin/config.json`** (full-level only) — config file exists but isn't yet in git's index. Resolution: stage and commit it (so worktrees can see it).
- **Vault HEAD resolves to a commit** (full-level only) — the vault is a `git init`-ed repo with zero commits, so `git rev-parse --verify HEAD` fails and `git worktree add HEAD` would have no ref to pin to. Resolution: `git commit --allow-empty` to seed an empty initial commit. (Detached-HEAD-after-distill is a separate post-distill concern surfaced as the `head-not-on-default` outcome reason in the wrapper-side table above; it requires manual recovery.)
- **Orphaned distill worktrees** (full-level only) — a previous distill crashed and left a `git worktree list` registry entry pointing at a directory that no longer exists. Resolution: `git worktree prune --expire=now`.
- **Stale `distill/*` branches** (full-level only) — a `distill/*` branch with a committerdate older than the grace period (24h) AND no live worktree pointing at it. Resolution: `git branch -D <branch>`. The reflog grace gives you a recovery window for content from a failed distill.

### Loud-error findings (error; distill aborts)

These are conditions where auto-distill cannot safely proceed. Each emits an error notification of the form `Auto-distill cannot proceed: <message>` and `/distill` aborts before spawning a wrapper:

- **`.napkin/config.json` gitignored outside the managed block** (full-level only) — a user-territory rule in `.gitignore` (or a parent `.gitignore` / global ignore) excludes the config file. Worktrees would have no config to read; remove the rule or move it inside the managed block.
- **`.napkin/distill/` tracked in git** (full-level only) — the per-worktree session fork directory got committed at some point. Untrack it (`git rm --cached -r .napkin/distill/`) before re-running.
- **Cache root unwritable** (full-level only) — `$XDG_CACHE_HOME/napkin-distill/<hash>/` can't be created or written. Check disk space and permissions on the cache root.

### Opt out

Set `distill.enabled = false` in `.napkin/config.json` (or run `napkin --vault <path> config set --key distill.enabled --value false`). With auto-distill disabled, pi-napkin runs no health checks, installs no managed block, and never touches `.gitignore`. Manual `/distill` still works — it has no concurrency-safety prerequisites.

## Troubleshooting

### "No vault in cwd"

Some command or tool couldn't resolve a vault from the current directory. Either:
- Run from a directory under a vault (any ancestor with `.napkin/` or `.obsidian/`)
- Set the global fallback in `~/.config/napkin/config.json`
- Pass `--vault <path>` to the napkin CLI

### Auto-distill stopped working

Check `/distill-status` to see if there are stale / dead worktrees. The next session start or distill spawn will sweep them automatically (`cleanupStaleWorktrees`) when their run is finished, their checkout is clean, and their branch head is an ancestor of the default branch; unmerged (including squash-merged) distill work is never swept, only reported. `sweepStaleWorktrees(vault, { dryRun: true })` returns the same decision without deleting anything. If that doesn't help, nuke the per-vault cache dir:

```bash
rm -rf ~/.cache/napkin-distill/<vault-hash>/
# Or, if you're not sure which hash matches your vault, the nuclear option:
rm -rf ~/.cache/napkin-distill/
```

Safe — anything valuable is either already committed to main or was never going to commit. Per-vault cache dirs are also reclaimed automatically: the sweep `rmdir`s a `<cacheHome>/napkin-distill/<vault-hash>/` directory (never recursively) that holds nothing, other than the current vault's own.

### Distill keeps failing (`failed:<reason>`)

Outcome sidecar: `<vault>/.napkin/distill/errors/<ISO-timestamp>-<pid>-<branch-hash>.outcome`. First line is the class string (`failed:<reason>`); remaining lines are a human-readable recovery hint.

Companion error log (if produced): `<ISO-timestamp>-<pid>-<branch-hash>.log` — wrapper diagnostics + the agent's stderr.

Both sidecars are forensics with a short shelf life, not an archive: the sweep that runs at every session start and before every spawn (`sweepStaleWorktrees`) deletes `.outcome`, `.log` and `.warning.log` files older than 14 days, and only files that match the wrapper's own `<ISO-timestamp>-<pid>-<branch-hash>.<ext>` name pattern. `failures.log`, `failures.log.seen` and `child-refusals.log` are ledgers and are never pruned. `child-refusals.log` — one line per tool call the child was refused — is rotated to `child-refusals.log.1` once it passes 1 MiB, keeping a single archive. `sweepStaleWorktrees(vault, { dryRun: true })` reports what would be pruned without deleting anything.

See the [Outcome classes](#outcome-classes) table for what each `<reason>` means and the recommended recovery action. Common patterns:

- `agent-timeout` recurring → bump `distill.maxDurationMinutes` (default 10) or investigate what's taking the agent so long. Log shows the last tool calls before SIGTERM.
- `markers-after-agent-exit` → the agent's squash commit may already be on `<default>` with literal `<<<<<<<` markers in tracked files. The recovery hint in the sidecar names the exact `git revert HEAD --no-edit` command.
- `agent-exit-nonzero` → check the model provider (rate limits, auth refresh, network). The agent's stderr is in the `.log` file.
- `divergent-history` → a teammate likely landed a commit on `origin/<default>` while the agent's distill ran. `git pull --no-rebase` to integrate.

### "vault not a git repo"

Auto-distill requires **git**. If you see:

- `vault not a git repo` — either set `distill.enabled: true` and let pi-napkin auto-init git for you on next session, run `git init` in the vault root manually, or disable auto-distill with `distill.enabled: false`.

Manual `/distill` works without git.

### Testing hooks

The distill wrapper (`extensions/distill/scripts/distill-wrapper.sh`) reads several environment variables that exist solely to make integration tests deterministic. Production code never sets them; documenting here so future maintainers know they exist and what they do, and so a future-you grepping for one of these names can land on this section.

| Variable | Purpose |
|---|---|
| `NAPKIN_DISTILL_PI_BIN` | Override the `pi` binary path. Integration tests under `extensions/distill/test-fixtures/agent-stubs/` point this at a bash stub that simulates a specific agent behavior class (clean-distill, conflict-resolve-clean, agent-timeout, etc.) so the wrapper completes its lifecycle without contacting a real LLM. |
| `NAPKIN_DISTILL_SKIP_PI=1` | Skip BOTH the napkin shim install AND the `pi` invocation. Used by tests that pre-stage file changes manually and only want to exercise the wrapper's lifecycle (validation, salvage, sidecar emission). |
| `NAPKIN_DISTILL_NO_RECURSE=1` | Exported by the wrapper into the agent's environment so a nested `pi` won't auto-distill recursively. Tests sometimes set it directly to suppress recursion when invoking the wrapper from inside another distill. |
| `NAPKIN_DISTILL_HALT_AFTER_META=1` | Halt right after rewriting `meta.json`'s pid to the wrapper's pid. Lets tests inspect the updated meta without the cleanup trap wiping the worktree. Clears the `EXIT` trap so cleanup is skipped — caller is responsible for tearing down the worktree afterwards. |
| `NAPKIN_DISTILL_HALT_AFTER_SHIM=1` | Halt right after the per-distill napkin shim is installed at `<worktree>/.napkin/distill/bin/napkin`. Lets tests inspect the shim contents and PATH injection without the cleanup trap firing. |
| `NAPKIN_DISTILL_FORCE_CLEANUP=1` | Force the salvage / cleanup path to run unconditionally (even on success). Used to test salvage idempotency. |
| `NAPKIN_DISTILL_TIMEOUT_KILL_GRACE_SECS=<n>` | Override the `timeout(1) -k` grace window (default 30s) — the delay between SIGTERM and SIGKILL when the agent exceeds `distill.maxDurationMinutes`. Used to keep timeout tests fast. |
| `NAPKIN_DISTILL_QUEUE_TIMEOUT_SECS=<n>` | Override the queue wait bound (default: `distill.maxDurationMinutes` plus 3 minutes). Used by the queue-timeout test so it does not wait out a real bound. |
| `NAPKIN_DISTILL_QUEUE_POLL_MS=<n>` | Override the queue poll cadence (default 500 ms). Used by the queue tests so a wait resolves in tens of milliseconds. |
| `NAPKIN_DISTILL_PRE_RUN_GRACE_MS=<n>` | Override the parent's extra pre-agent watchdog slack (default 60 s). The pre-agent budget is the queue bound plus the whole agent budget plus this grace; the timeout tests shrink it so the timeout branch fires fast. |

Production never sets any of these. If you find one in your environment by accident, `unset` it and re-run — the wrapper falls back to its normal behaviour automatically.

## Migration from PR #11

pi-napkin v0.1.x shipped an LLM-backed git merge driver (`.napkin-distill-merge`). PR #12 (v0.2.x) deleted the driver entirely; the agent now resolves its own conflicts as part of the distill task. New vaults set up by v0.2+ never see the driver. Existing v0.1.x vaults retain inert fragments that are safe to leave in place but cleaner to remove:

```bash
# In each existing vault that ran v0.1.x distill:
git config --local --remove-section merge.napkin-distill-merge 2>/dev/null || true

# Edit <vault>/.gitattributes and remove this line if present:
#   *.md merge=napkin-distill-merge
```

Why manual: PR #12 deliberately avoids automatic migration. The orphaned `.gitattributes` rule falls back to git's built-in merge driver once the script is gone (the rule becomes inert, not harmful), so the cost of automating cleanup outweighs the benefit for a project with a small user base. New vaults aren't affected.

## Maintenance

### Verifying the distill flow end-to-end against a real LLM

CI uses bash-stub fixtures (`extensions/distill/test-fixtures/agent-stubs/`) to cover the agent-behavior space without burning tokens. For ad-hoc re-validation that the full runtime — wrapper subprocess + agent + JS-side polling — still walks cleanly through a real model, run:

```bash
pnpm run verify:e2e
```

The script (`scripts/verify-e2e.ts`) creates a tmpdir vault by invoking the real `napkin init` CLI, then drives the production session_start handler so auto-init's `git init` + managed `.gitignore` block + initial commit run end-to-end, then triggers the `/distill` command handler so the production `runDistillWith` path runs (real wrapper subprocess, real 2-second `setInterval` poller). It asserts on the dispatched UI notification's severity + message together with filesystem post-conditions: no conflict markers, HEAD on default branch, agent's squash commit landed, distill branch removed, worktree removed, outcome sidecar with class `merged-content`, and origin advanced.

The gate also accepts `--variant <name>` (or `--all`) to exercise the full-level health-check decision points end-to-end — a loud-error path (`config-outside-block`, which aborts before LLM dispatch and costs $0) and an auto-recover path (`orphaned-worktree`, which prunes the orphan and then runs the full distill). The default `healthy` variant is the original gate.

Exits 0 on PASS, 1 on FAIL. Manual-only — not in CI; cost is roughly $0.50 per LLM-driven variant.

This replaces the earlier prompt-only gate. The strict superset matters because the wrapper↔JS-poller seam — where worktree-teardown and outcome-write race — is invisible to a prompt-only harness.

For the full change-class checklist — including the session forge/replay procedure for LLM-facing text changes — see [`docs/verification.md`](docs/verification.md).

## Future: builder-deleter

Next major feature: a "builder-deleter" janitor that acts on the `supersedes:` frontmatter convention that auto-distill already writes. When a note lists `supersedes: ["old/note.md"]`, the janitor archives the superseded file. Threshold-triggered to avoid running on every distill, git gc as the safety net. Design pending.

## License

MIT
