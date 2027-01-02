# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(roam)* A chat with no notes makes one for the machine, as the pi CLI does (closes #311)
- *(napkin-context)* The machine's default follows a renamed vault (closes #320)

### 🐛 Bug Fixes

- *(napkin-context)* A chat whose agents run as another user gets the notes of the person's folders (closes #322)
- *(napkin-context)* A chat without a machine is tried once more, not for 81 minutes (closes #328)
- *(distill)* Notes keep their dollar signs, napkin 0.14.0-20261231.0 (closes #352)

### 💼 Other

- A page that writes needs a way for an agent to offer the same (closes #345)
- A notes job ends at its own limit, not when its copy feels like it (closes #358)
- A notes job a harness ends says its line and ends (closes #360)

### 🧪 Testing

- The trust fixtures commit on a machine that signs, and an overview skip names the child's reason (closes #364)

### ⚙️ Miscellaneous Tasks

- A new build starts pi-config's own-packages run (closes #324)


## [0.8.1] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**A notes folder on a disk that is not mounted is no longer replaced by a new one.**

- The maker (the vault a machine gets when it has none, called `kb`) now reads napkin's own `vault` line first. If that line names a folder that is not there right now — a disk that was unmounted, a folder that moved — nothing is made and nothing is written, and one line says the notes at that path aren't there right now. Before, it made `~/kb` and wrote that in as the machine's default, and the person's own line was gone for good.
- A `~/kb` that is a link to such a folder is left exactly as it is: the maker asks `lstat` whether a name is taken, and only a folder it created itself is ever removed again. Before, a failed scaffold deleted the link — the person's way to their notes, gone, on a machine where the notes were only unplugged.
- A napkin config that cannot be read or parsed is not an empty one: the maker refuses in one line naming the file, instead of letting napkin's writer replace it from scratch and take every other key with it.
- A vault the config names and that is there wins even where napkin's own resolver cannot follow it (the nested `.obsidian/.napkin` layout), and a link at the name that leads to no vault — a dangling one, or a mount point standing empty — is refused instead of letting a vault beside it become the machine's.
- The session's notes tools and its overview resolve the vault it uses by the vault's own config folder, so a vault whose content root lies outside its folder reads its own notes.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(napkin-context)* A vault that is away is not made beside, and a link to it is never deleted (closes #313)


## [0.8.0] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**What you must change if you come from 0.7.3.**

1. **pi 0.86 or newer is needed** (19 September). Whoever can't update stays on 0.7.3.
2. **A `pi -p` that a person runs is saved at its end again**, as 0.7.3 did: once, and no timer runs while it works. Still not saved: a subagent, a distill run, and a `pi -p` that an agent started from its shell — a terminal opened from an agent's shell hands `PI_SESSION_ID` on, and a print run carrying it isn't saved. `NAPKIN_DISTILL_AUTO=off` refuses a save anywhere.
3. **A subagent no longer saves its own session.** What it reports is saved with the chat that started it.

**What behaves differently, with nothing to change:**

- A save happens whenever a chat goes quiet, so sooner and more often than once an hour.
- A save also commits the other changes waiting in the notes folder, and pushes them if the folder has a remote.
- With pi-steering, a note that holds a password, or a header that can't be read, is refused; the chat says so once, and the save is tried again on the interval.

**New:**

- **A machine with no notes folder gets one,** on by default: `~/kb`, one vault for the machine, made the default. Nothing is made where napkin's own search already finds a vault, inside a vault, beside two vaults already in the place, into a folder that holds something, or in a `pi -p` or an agent's own session. `napkin.autoVault` names another place or name; it is not the switch. While the folder is still called `kb` the agent is asked to suggest a name of the person's own once, and `.napkin/keep-name` is the remembered no. To keep it off in one folder, say so for `npm:@cadp/pi-napkin` in that folder's `.pi/settings.json` (README has the whole entry): distill stays on, no vault is made.
- **A notes folder that came with somebody else's repository asks once.** Until the person says yes to that folder nothing of it is saved, distilled or committed, and its `distill.*` settings don't count. The yes is pi's own `/trust` for the folder; the vault named in `~/.config/napkin/config.json` is never asked about, and reading or searching notes isn't either. An untrusted folder's status bar says `distill: off (folder not trusted, use /trust here)`, and a `/distill` typed by hand still works, on the person's own model.
- **The notes tools, the vault's overview and the distill commands in Pi Roam and bb,** from the pi CLI's own extension.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(napkin-context)* Bump @cad0p/napkin to 0.14.0-20261119.6, reuse vault walks for 5 s in kb_search (closes #130) ([#131](https://github.com/cad0p/pi-napkin/pull/131))
- *(napkin-context)* Build the vault overview in a worker thread (closes #132) ([#133](https://github.com/cad0p/pi-napkin/pull/133))
- *(distill)* Ops pipeline by default — scratch dir and napkin land, no worktree (closes #176)
- *(distill)* A session claim confirmed by the vault, and a per-vault cap (closes #182)
- *(napkin-context)* Kb_search runs napkin's async search, napkin 0.14.0-20261208.2 (closes #187) ([#190](https://github.com/cad0p/pi-napkin/pull/190))
- *(distill)* Refuse auto-distill in a session that records a subagents:role entry (closes #186) ([#191](https://github.com/cad0p/pi-napkin/pull/191))
- *(piercloud)* Durable/ and bb/ halves for a piercloud slice (closes #213)
- *(pc)* The Memory page gets an Edit your notes tab that frames the knowledge base editor at docs.<alias> (closes #229)
- *(steering)* Refuse a write or edit that would leave a vault note with invalid frontmatter (closes #105)
- *(distill)* One prompt for every host, facts about the person, no password in a note (closes #239, closes #243, closes #244)
- *(context)* The vault's tools, overview and sentence in Pi Roam and bb, from the CLI's own extension (closes #247)
- *(distill)* Save when a session goes quiet, before its prompt leaves the cache (closes #250)
- *(distill)* Limits, retries and failures in chats, like the CLI's (closes #241)
- *(context)* A short note per folder, first in every chat and current after a rewind (closes #249)
- *(distill)* Saved to your notes opens the commit beside the chat (closes #257)
- *(distill)* Long chats are read while they work, /distill typed in Pi Roam, the notes' tools offered to the model (closes #256, closes #259, closes #262)
- *(napkin-context)* Say when the overview's database failed (closes #277) ([#278](https://github.com/cad0p/pi-napkin/pull/278))
- *(napkin-context)* A vault is made when a machine has none, on by default, called kb (closes #308)

### 🐛 Bug Fixes

- *(distill)* Past-tense overlap-notice wording (closes #104)
- *(distill)* Preflight the napkin CLI and surface a repair notice when missing (closes #109)
- *(package)* Ship CHANGELOG.md so Pi shows Extension Updates (closes #114)
- *(napkin-context)* Skip the overview when the session has one; build it in the background, never trigger a turn (closes #126)
- *(napkin-context)* Build the vault overview in a child process (closes #139) ([#140](https://github.com/cad0p/pi-napkin/pull/140))
- *(napkin-context)* No in-thread overview build after the child fails or times out (closes #161) ([#162](https://github.com/cad0p/pi-napkin/pull/162))
- *(distill)* Auto-distill only in the top-level session, never in subagent sessions (closes #116) ([#163](https://github.com/cad0p/pi-napkin/pull/163))
- *(distill)* Sweep finished merged worktrees at spawn and close the never-spawned leak (closes #166)
- *(distill)* Integrate against origin inside the worktree + two-commit session autocommit ([#170](https://github.com/cad0p/pi-napkin/pull/170))
- *(distill)* Non-blocking distill spawn (closes #173)
- *(distill)* A distill child cannot act as the session it distills (closes #111)
- *(distill)* Fence allows a pipeline inside && / || and napkin <cmd> --help; ops prompt names napkin as the only executable (closes #180)
- *(distill)* Fence allows napkin read-only file and daily path/read subcommands (closes #183)
- *(distill)* NAPKIN_DISTILL_AUTO=off turns auto-distill off for one pi process (closes #188)
- *(distill)* Ops prompt names the previous boundary by timestamp and the user message it follows (closes #195) ([#198](https://github.com/cad0p/pi-napkin/pull/198))
- *(distill)* Fence allows napkin --vault <the run's own vault> (ops mode) and tool_search (closes #194) ([#197](https://github.com/cad0p/pi-napkin/pull/197))
- *(distill)* Prune the errors dir after 14 days, rotate child-refusals.log, and keep tests out of the real cache root (closes #196) ([#199](https://github.com/cad0p/pi-napkin/pull/199))
- *(napkin-context)* Set the vault mandate as a system prompt section, not a forced prompt (closes #209) ([#210](https://github.com/cad0p/pi-napkin/pull/210))
- *(piercloud)* The release signs the archive (Ed25519 .sig, public half in docs/piercloud.pub.pem) (closes #217)
- *(piercloud)* The release public key lives at the root (piercloud-release.pub), so this merge cuts the first signed archive (closes #219)
- *(pc)* The slice halves' names say pc: pc.json, release pc-v<version>, key PC_RELEASE_KEY / pc-release.pub (closes #221)
- *(pc)* The pc release is the reproducible archive and its sha256, with no signature and no secret (closes #225)
- *(distill)* Name the child session <name>-distill when the parent is named (closes #223)
- *(pc)* The knowledge base in a slice is <home>/docs (closes #227)
- *(context)* A chat forked before its notes and overview gets them, and the notes don't wait (closes #254)
- *(context)* A new chat in bb gets its notes and the overview, and says what was saved (closes #264)
- *(context)* The notes come before the chat's first words in every request that reads it (closes #266)

### 💼 Other

- Bump @cad0p/napkin to 0.14.0-20261119.9 (closes #134) ([#136](https://github.com/cad0p/pi-napkin/pull/136))
- Bump @cad0p/napkin to 0.14.0-20261119.11 (closes #137) ([#138](https://github.com/cad0p/pi-napkin/pull/138))
- Bump @cad0p/napkin to 0.14.0-20261119.12 (closes #141) ([#142](https://github.com/cad0p/pi-napkin/pull/142))
- Bump @cad0p/napkin to 0.14.0-20261119.13 (closes #143) ([#144](https://github.com/cad0p/pi-napkin/pull/144))
- Bump @cad0p/napkin to 0.14.0-20261119.14 (closes #145) ([#146](https://github.com/cad0p/pi-napkin/pull/146))
- Bump @cad0p/napkin to 0.14.0-20261120.2, folder-term rows and content ignore fingerprint (closes #153) ([#154](https://github.com/cad0p/pi-napkin/pull/154))
- Bump @cad0p/napkin to 0.14.0-20261120.3, cold batch build (closes #157) ([#158](https://github.com/cad0p/pi-napkin/pull/158))
- Bump @cad0p/napkin to 0.14.0-20261120.4, frontmatter without gray-matter's cache (closes #159) ([#160](https://github.com/cad0p/pi-napkin/pull/160))
- Bump @cad0p/napkin to 0.14.0-20261208.4 (land: symlinked vault, clean filters) (closes #192) ([#193](https://github.com/cad0p/pi-napkin/pull/193))
- Bump @cad0p/napkin to 0.14.0-20261208.6, FTS5 search store behind search.engine (closes #200) ([#201](https://github.com/cad0p/pi-napkin/pull/201))
- Bump @cad0p/napkin to 0.14.0-20261208.9 (per-directory freshness walk, napkin #148) (closes #204)
- Bump @cad0p/napkin to 0.14.0-20261208.10 (FTS build lock published with its owner, napkin #159) (closes #206)
- Bump @cad0p/napkin to 0.14.0-20261214.0 (closes #211)
- Bump @cad0p/napkin to 0.14.0-20261223.0, the FTS5-by-default release (closes #231)
- Bump @cad0p/napkin to 0.14.0-20261223.1, the fused word/name list release (closes #233)
- The first search of a session answers from the index and refreshes in the background (closes #235)

### ⚡ Performance

- *(napkin-context)* Fork the overview child with a 4 MB young generation (closes #147) ([#148](https://github.com/cad0p/pi-napkin/pull/148))
- *(napkin-context, distill)* Resolve the vault through @cad0p/napkin/vault and load the SDK lazily, outside jiti (closes #149) ([#150](https://github.com/cad0p/pi-napkin/pull/150))
- *(napkin-context)* Build the overview in the child through @cad0p/napkin/overview (closes #151) ([#152](https://github.com/cad0p/pi-napkin/pull/152))
- *(napkin-context)* Fork the overview child with a 2 MB young generation and one malloc arena (closes #155) ([#156](https://github.com/cad0p/pi-napkin/pull/156))

### 🧪 Testing

- *(distill)* Assert the spawn path's session reads structurally, not by wall clock (closes #202) ([#203](https://github.com/cad0p/pi-napkin/pull/203))

### ⚙️ Miscellaneous Tasks

- *(release)* Publish the piercloud archive as its own release piercloud-v<version> (closes #215)
- MacOS runs once a day, not on every change (closes #279) ([#280](https://github.com/cad0p/pi-napkin/pull/280))


## [0.7.3] - 2026-08-24

<!-- USER-EDITABLE SECTION START -->
**Auto-distill arms only for interactive sessions — stale-ctx tick log eliminated:**

- SDK/subagent sidechains (`hasUI=false`) and ephemeral `--no-session` runs arm no distill timers and paint no status entry; ticks orphaned by raw session disposal can no longer emit `[napkin-distill] auto tick hit a stale session ctx; auto-distill disarmed…`. Interactive TUI sessions and shutdown distill are unaffected (#100 / #101).
- Stale-session ticks are clean no-ops via a session generation guard (#93); a one-time lockdown keeps any residual stale tick a single diagnosable log line instead of per-tick spam (#96).
- Requires `@cad0p/napkin` ≥ 0.14.0-20260820.1 (#98): `$HOME/.napkin` is no longer resolved as a vault root (inherited from cad0p/napkin#78).
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(extension)* Make stale-session distill ticks clean no-ops via a session generation guard (closes #93)
- *(distill)* Authoritative git ls-files -u conflict detection + stale-ctx tick lockdown (closes #96) ([#97](https://github.com/cad0p/pi-napkin/pull/97))
- *(distill)* Arm auto-distill only for interactive sessions with a forkable session file (closes #100) ([#101](https://github.com/cad0p/pi-napkin/pull/101))


## [0.7.2] - 2026-08-16

<!-- USER-EDITABLE SECTION START -->
**Vault overview no longer merges with the user's first message:**

- The session-start vault overview is now wrapped in self-describing `<napkin-context>` / `<napkin-overview>` tags. Providers that merge consecutive user-role turns previously made the model believe the user had pasted the whole vault when their first real message arrived right after the injected overview; the delimiters keep the two clearly separate in the LLM view (TUI already showed them as separate bubbles).
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(extension)* Delimit napkin-context vault overview injection with <napkin-context>/<napkin-overview> tags (closes #89) ([#90](https://github.com/cad0p/pi-napkin/pull/90))


## [0.7.1] - 2026-08-16

<!-- USER-EDITABLE SECTION START -->
**Steering plugin GA + distill crash fix:**

- **Steering carve-outs now ship as a plugin**: `@cad0p/pi-napkin/steering` narrows pi-steering's `no-main-commit` / `no-main-commit-github` guards by name via the exemption registry (pi-steering ≥ 0.2.0-20260812.0) — zero path config, fail-closed on unknown cwd. Hand-rolled `VAULT_DIRS` rule copies can be deleted.
- **Plain-node consumers can import `./steering`**: the subpath ships compiled `dist/steering` (JS + declarations + maps), no jiti/loader needed; pi's own extension loader still resolves raw `.ts` via jiti.
- **Vault walk de-duplicated** onto napkin's `findAncestorVault` (requires napkin ≥ 0.14.0-20260814.0); the `.napkin` marker name is single-sourced from `NAPKIN_MARKER` (requires napkin ≥ 0.14.0-20260814.2).
- **Auto-distill no longer crashes pi** on session replacement: distill timers guard against stale context after session-new/fork/switch and `/reload` (#84).
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(steering)* Napkin-vault carve-outs via pi-steering exemption registry ([#73](https://github.com/cad0p/pi-napkin/pull/73)) ([#75](https://github.com/cad0p/pi-napkin/pull/75))
- *(steering)* Compile the steering subpath to dist/steering (closes #78) ([#79](https://github.com/cad0p/pi-napkin/pull/79))
- *(steering)* De-dup the vault walk via napkin's findAncestorVault (fixes #80) ([#81](https://github.com/cad0p/pi-napkin/pull/81))

### 🐛 Bug Fixes

- *(extension)* Guard distill timers against stale ctx after session replacement (closes #84)

### 🚜 Refactor

- Import NAPKIN_MARKER from @cad0p/napkin, drop .napkin literals (fixes #82) ([#83](https://github.com/cad0p/pi-napkin/pull/83))


## [0.7.0] - 2026-08-12

<!-- USER-EDITABLE SECTION START -->
**Onboarding + agent guidance overhaul:**

- **No-vault sessions are now self-documenting**: when napkin can't resolve a vault (napkin ≥ 0.14), session start surfaces napkin's actionable message in the TUI and into agent context from turn 1 — `napkin init`, `--vault <path>`, or the global config in `~/.config/napkin/config.json` — and the status line shows `napkin: no vault`. The kb tools keep working the same once a vault exists.
- **Vault usage mandate moved to the system prompt** (`before_agent_start`): agents are told to consult the vault via kb_search before answering, only when a vault resolves.
- The napkin SKILL and README document the new resolution semantics (no auto-create, `napkin init` registers the machine default).
- Requires napkin ≥ 0.14 for the no-vault guidance path (the dependency range `^0.13.2 || ^0.14.0` picks it up automatically); everything else works on 0.13.x.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(extension)* Vault usage mandate moves to system prompt via before_agent_start ([#68](https://github.com/cad0p/pi-napkin/pull/68))
- *(extension)* Surface no-vault guidance on session start ([#74](https://github.com/cad0p/pi-napkin/pull/74))

### 🐛 Bug Fixes

- *(extension)* Deliver custom messages via pi.sendMessage so they render live in the TUI ([#71](https://github.com/cad0p/pi-napkin/pull/71))

### ⚙️ Miscellaneous Tasks

- *(changelog)* Drop stale duplicate [calver-released] block + temp validator disable ([#66](https://github.com/cad0p/pi-napkin/pull/66))
- Re-enable validate-package-version ([#67](https://github.com/cad0p/pi-napkin/pull/67))


## [0.6.6] - 2026-08-11

<!-- USER-EDITABLE SECTION START -->
- **Injected agent context now always knows the vault root** — the napkin overview starts with `Vault root: <path> (napkin vault --json | jq -r .path)`, sourced from the SDK's new `overview.root` field (napkin 0.13.2, attached fresh at the SDK layer — never cached, so a moved vault can never serve a stale path). Sessions no longer burn time discovering where the vault lives, and the parenthetical doubles as a hint for the CLI discovery command.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(extension)* Prepend vault root to injected napkin context ([#63](https://github.com/cad0p/pi-napkin/pull/63))


## [0.6.5] - 2026-08-10

<!-- USER-EDITABLE SECTION START -->
- **Dep bump `@cad0p/napkin ^0.12.3 → ^0.13.0`** — consumes napkin 0.13.0 ignore support (`.napkinignore` + `.gitignore` + dotfiles rule, fork-first, upstream [#20](https://github.com/Michaelliv/napkin/issues/20)). SDK-driven — no extension changes needed; kb tools inherit the semantics automatically: ignored files disappear from `kb_search`/`kb_outline`/overview while `kb_read <exact-path>` still works.
<!-- USER-EDITABLE SECTION END -->

### 💼 Other

- Bump @cad0p/napkin ^0.12.3 → ^0.13.0 ([#61](https://github.com/cad0p/pi-napkin/pull/61))


## [0.6.4] - 2026-08-10

<!-- USER-EDITABLE SECTION START -->
- **Managed gitignore block** — new bare `overview-cache.json` pattern
  alongside `search-cache.json`: the napkin SDK writes the overview cache next
  to the vault config dir, so without it auto-init commits and distill worktree
  squashes churned the cache into vault history.
- **kb_search polish** — the per-result "+N more matches" hint no longer
  repeats "use kb_read" on every entry (the HINT footer already covers it),
  and the TUI timing line (`Took`/`Elapsed`) now renders
  blank-line-separated from the output, matching the native bash tool.
<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(extension)* Exclude napkin overview cache from managed gitignore block ([#58](https://github.com/cad0p/pi-napkin/pull/58))
- *(extension)* Kb_search copy and Took timing parity ([#60](https://github.com/cad0p/pi-napkin/pull/60))


## [0.6.3] - 2026-08-09

<!-- USER-EDITABLE SECTION START -->
- Drop the extension's overview fallback defaults (0.6.2 workaround): napkin
  0.12.3 restored the fork's DEFAULT_CONFIG (`collapseDepth: 2, maxRows: 100`)
  after the upstream sync had temporarily shipped 1/0 — pi-napkin relies on
  napkin's defaults again (no divergent behavior), vault-config authority
  preserved. Dep `@cad0p/napkin ^0.12.2 → ^0.12.3` (guarantees the restored
  defaults).
<!-- USER-EDITABLE SECTION END -->

### ◀️ Revert

- *(extension)* Drop overview fallback defaults — napkin 0.12.3 restores fork defaults ([#56](https://github.com/cad0p/pi-napkin/pull/56))


## [0.6.2] - 2026-08-09

<!-- USER-EDITABLE SECTION START -->
- **Kb tools TUI parity** — renderCall call lines + kb_search timing (#53)
- **Align with @cad0p/napkin 0.12.2** (patch) — dep bumped ^0.12.1 → ^0.12.2,
  pulling in the upstream-v0.9.2 sync fixes (overview cache, gray-matter
  safeMatter fix, `file outline` subcommand, agent skills) while keeping the
  fork's Approach G search (bench-verified; see cad0p/napkin#43).
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(extension)* Kb tools TUI parity — renderCall call lines + kb_search timing ([#53](https://github.com/cad0p/pi-napkin/pull/53))

### 🐛 Bug Fixes

- *(extension)* Napkin 0.12.2 compat — restore overview cap defaults + fix minimumReleaseAgeExclude ([#55](https://github.com/cad0p/pi-napkin/pull/55))


## [0.6.1] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
CI flake fixes (issue #49): the routing-test teardown race (wrapper EXIT
trap holds the vault as cwd after removing the worktree, ENOTEMPTY on
macOS) is fixed with a two-phase wait-for-wrapper-exit + bounded
`retryRmSync`; the kb_read page-size test now pins the SDK contract
(<= pageSize) instead of magic slack. Dep bump @cad0p/napkin ^0.12.0 ->
^0.12.1 (exact worst-case page-hint reserve for >6-digit page counts).
<!-- USER-EDITABLE SECTION END -->

### 🧪 Testing

- Fix flaky CI — routing ENOTEMPTY race + page-size contract pin ([#49](https://github.com/cad0p/pi-napkin/pull/49)) ([#51](https://github.com/cad0p/pi-napkin/pull/51))

### ⚙️ Miscellaneous Tasks

- Give validate workflows distinct job names ([#50](https://github.com/cad0p/pi-napkin/pull/50))


## [0.6.0] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
The injected vault overview now reports when it has been capped: with
`@cad0p/napkin` 0.12.0, listings sort by (depth, note count desc, path) and
`overview.maxRows` (default 100) trims the tail — the extension appends
"… N more folders (M notes) — use kb_search to find specific content" so
agents know the vault is bigger than what's shown. Also fixes the vault-root
row rendering as "//" (now "./") in the session context.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(extension)* Render collapsed subfolder counts in overview ([#43](https://github.com/cad0p/pi-napkin/pull/43))
- *(extension)* Render overview truncation footer + bump napkin 0.12.0 ([#48](https://github.com/cad0p/pi-napkin/pull/48))

### 🐛 Bug Fixes

- *(extension)* Render vault root as ./ instead of // in overview ([#46](https://github.com/cad0p/pi-napkin/pull/46))

### 📚 Documentation

- Point AGENTS.md vault check at kb tools ([#39](https://github.com/cad0p/pi-napkin/pull/39))
- Make AGENTS.md bootstrap mandatory for every request ([#42](https://github.com/cad0p/pi-napkin/pull/42))
- Point AGENTS.md kanban check at gh project ([#47](https://github.com/cad0p/pi-napkin/pull/47))

### 🧪 Testing

- *(extension)* Cover overview sibling-collapse rendering ([#44](https://github.com/cad0p/pi-napkin/pull/44))


## [0.5.0] - 2026-08-07

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- *(extension)* Progressive disclosure for kb tools — paginated kb_search, kb_read section/page, kb_outline ([#34](https://github.com/cad0p/pi-napkin/pull/34))
- *(extension)* Nudge agents toward kb_outline from session context and search results ([#35](https://github.com/cad0p/pi-napkin/pull/35))

### 📚 Documentation

- *(changelog)* Changes from v0.4.0 to v0.4.0-20260806.0 ([#36](https://github.com/cad0p/pi-napkin/pull/36))


## [0.4.0] - 2026-08-03

<!-- USER-EDITABLE SECTION START -->

Picks up @cad0p/napkin **0.10.1**, which fixes the warm-path content recall
regression that briefly shipped in napkin 0.10.0 (searches after the first
returned only basename hits — e.g. 22 results instead of 388 on a large vault;
cad0p/napkin#22). napkin 0.10.0/0.10.1 also brings the search performance
rewrite (basename-only MiniSearch + in-memory substring scan) that takes full-
vault search on ~2700-file vaults from minutes to ~2s warm / ~2.5s cold.

- **deps**: `@cad0p/napkin` 0.8.1 → 0.10.1 ([#31](https://github.com/cad0p/pi-napkin/pull/31))
- **new**: `search-smoke.test.ts` extension smoke test (real `napkin init` vault;
  asserts recall, case-insensitivity, and a <2s perf ceiling vs the current
  napkin line)
- **new**: `extensions/napkin-deps.d.ts` — shim declarations for napkin's untyped
  transitive deps (`sql.js`, `jexl`, `js-yaml`) so `tsc --noEmit` stays clean
  against napkin's TS-source-shipped package
- **tooling**: bumped `minimumReleaseAgeExclude` for the freshly published
  napkin line (supply-chain gate)

<!-- USER-EDITABLE SECTION END -->


## [0.3.2] - 2026-07-21

<!-- USER-EDITABLE SECTION START -->

Maintenance release since [0.3.1]. No user-facing behavior changes — just fixes and tooling.

- **Distill prompt cache preserved** across session forks ([#22](https://github.com/cad0p/pi-napkin/pull/22)): forked distill subprocesses now reuse the parent's OpenAI `prompt_cache_key` instead of paying for a cache miss on every distill.
- **Tooling migration** ([#26](https://github.com/cad0p/pi-napkin/pull/26), [#28](https://github.com/cad0p/pi-napkin/pull/28)): moved from bun to pnpm + vitest, and enabled parallel test execution — CI test time dropped from ~74s to ~56s on ubuntu.
- **Removed** the redundant `napkin_distill_status` agent tool ([#25](https://github.com/cad0p/pi-napkin/pull/25)).

<!-- USER-EDITABLE SECTION END -->

### 🐛 Bug Fixes

- *(distill)* Preserve OpenAI prompt cache key ([#22](https://github.com/cad0p/pi-napkin/pull/22))
- Use optional chain in getSessionTouchedFiles ([#27](https://github.com/cad0p/pi-napkin/pull/27))

### 🚜 Refactor

- *(distill)* Drop napkin_distill_status agent tool ([#25](https://github.com/cad0p/pi-napkin/pull/25))

### ⚙️ Miscellaneous Tasks

- *(gitignore)* .DS_Store ([#20](https://github.com/cad0p/pi-napkin/pull/20))
- Migrate from bun to pnpm + vitest ([#26](https://github.com/cad0p/pi-napkin/pull/26))
- Enable test parallelism (remove singleFork) ([#28](https://github.com/cad0p/pi-napkin/pull/28))


## [0.3.1] - 2026-05-25

<!-- USER-EDITABLE SECTION START -->

Fixes [#14](https://github.com/cad0p/pi-napkin/issues/14): distill worktrees showed `Empty vault` when `.napkin/config.json` wasn't git-tracked, forcing users to manually copy it into every worktree. Auto-setup now tracks `config.json` on first run, and a centralized two-tier health check (fast at session_start, full at worktree-spawn) refuses to spawn distill on misconfigured setups instead of producing weird behavior. Landed in two phases: [#15](https://github.com/cad0p/pi-napkin/pull/15) (scaffolding + the actual fix) and [#17](https://github.com/cad0p/pi-napkin/pull/17) (remaining full-level invariants).

<!-- USER-EDITABLE SECTION END -->


### 🚀 Features

- *(distill)* Centralized auto-distill health check (Phase A) ([#15](https://github.com/cad0p/pi-napkin/pull/15))

- *(distill)* Centralized auto-distill health check (Phase B) ([#17](https://github.com/cad0p/pi-napkin/pull/17))


### ⚙️ Miscellaneous Tasks

- Replace 🧻 with 📜 as the napkin emoji ([#18](https://github.com/cad0p/pi-napkin/pull/18))


## [0.3.0] - 2026-05-19

<!-- USER-EDITABLE SECTION START -->

First semver release of the cad0p fork, consolidating all changes since upstream Michaelliv/pi-napkin v0.2.4 (the fork point). Pre-existing calver releases on this fork (`v0.2.4-20260518.0` etc.) are rolled into this entry.

Fork drift vs upstream v0.2.4:

- **Agent-driven distill merge** ([#12](https://github.com/cad0p/pi-napkin/pull/12)). The distill agent now owns commit → merge → squash → push end-to-end, replacing the per-file LLM merge driver. New `distill.maxDurationMinutes` config knob (default 10); structured outcome sidecar; race-fix outcome-write ordering; macOS in CI.
- **Worktree-based distill concurrency** ([#11](https://github.com/cad0p/pi-napkin/pull/11)). Each distill runs in its own `git worktree` so concurrent distills (interval / shutdown / multiple sessions) don't race on vault files.
- **`/distill-auto-this-session` command** ([#10](https://github.com/cad0p/pi-napkin/pull/10)). Toggles auto-distill for the current session without changing vault config.
- **Distill prompt enhancements** ([#6](https://github.com/cad0p/pi-napkin/pull/6) + earlier work). `_about.md` content, folder paths, and daily-notes context give the agent folder-level orientation when distilling. Falls back to pi's default model when none is configured in vault config ([#5](https://github.com/cad0p/pi-napkin/pull/5)).
- **`@cad0p/napkin` dependency** ([#7](https://github.com/cad0p/pi-napkin/pull/7), [#8](https://github.com/cad0p/pi-napkin/pull/8) + earlier work). Switched from `napkin-ai` to the cad0p fork (consumed from npm directly), unlocking native global-config support for vault resolution. First-time-setup docs in the skill help users avoid the bare-vault footgun ([#9](https://github.com/cad0p/pi-napkin/pull/9)).
- **UX fixes**. `kb_search` / `kb_read` tool output respects the Ctrl+O expand/collapse toggle ([#2](https://github.com/cad0p/pi-napkin/pull/2)); biome formatter lint in distill status setter ([#3](https://github.com/cad0p/pi-napkin/pull/3)).

<!-- USER-EDITABLE SECTION END -->


### 🚀 Features

- *(distill)* Agent-driven merge architecture ([#12](https://github.com/cad0p/pi-napkin/pull/12))


