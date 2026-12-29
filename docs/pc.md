# pi-napkin in a piercloud slice

A piercloud slice runs its agent on pi-durable (pc-agentd), not pi coding agent, so pi-napkin ships two more halves from the same tag:

- `durable/index.js`: a pi-durable extension factory (no imports but `node:` builtins). Tools `kb_search` and `kb_read` over the knowledge base at `<home>/docs` (the SilverBullet space, served at docs.<alias>; it was `<home>/personal/kb` until 2026-12-15, with no fallback), run through the conversation's ExecutionEnv, and the `napkin` prompt section (the space's `NAPKIN.md` plus the "consult it first" rule).
- `bb/`: a bb plugin (id `napkin`), the **Memory** page: what your agent remembers (its `NAPKIN.md` and the notes it wrote last) a search and reader over the knowledge base, and **Edit your notes**: the knowledge base's own editor (SilverBullet at docs.<alias>, its own origin behind its own sign-in) in a frame, with an "Open in a new tab" link. The rpc `napkin.docs` reads the URL from the converge's public fact `/usr/local/share/pc-tenant/docs.json` and returns only an https origin. bb's Docs edits the same folder.
- `pc.json`: the manifest the slice reads (entries, tools, authority, the one-line disclosure).

The npm package carries the same halves, and the plugin folders `pc-napkin` and `pc-distill`, in `dist/pc/` (`scripts/build-npm.mjs`, run by npm before it packs), so a piercloud can take all of them from pi-config's lock.

`scripts/pc-pack.sh <tag>` builds `pi-napkin-<version>-pc.tar.gz` and its `.sha256`, reproducibly from the tag, and the release workflow publishes the two as the release pc-v<version> (same commit as v<version>; releases are immutable). pc-tenant pins the archive's exact sha256 in `image/pins.env` and checks it before it unpacks anything. There is no signature and no release key (Pier, 2026-12-15: "A GitHub secret should not be required for any of this").

Names (owner ruling 2026-12-14: identifiers and paths say pc): the manifest is `pc.json` and the release `pc-v<version>`. pc-tenant reads `pc.json` only; the earlier `piercloud-v<version>` releases are not loadable and nothing pins them.
