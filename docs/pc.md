# pi-napkin in a piercloud slice

A piercloud slice runs its agent on pi-durable (pc-agentd), not pi coding agent, so pi-napkin ships two more halves from the same tag:

- `durable/index.js`: a pi-durable extension factory (no imports but `node:` builtins). Tools `kb_search` and `kb_read` over the knowledge base at `<home>/personal/kb` (the SilverBullet space), run through the conversation's ExecutionEnv, and the `napkin` prompt section (the space's `NAPKIN.md` plus the "consult it first" rule).
- `bb/`: a bb plugin (id `napkin`), the **Memory** page: what your agent remembers (its `NAPKIN.md` and the notes it wrote last) and a search and reader over the knowledge base. Editing is bb's Docs over the same folder.
- `pc.json`: the manifest the slice reads (entries, tools, authority, the one-line disclosure).

`scripts/pc-pack.sh <tag>` builds `pi-napkin-<version>-pc.tar.gz` and its `.sha256`; the release workflow signs the archive (detached Ed25519, `openssl pkeyutl -sign -rawin`, key in the `PC_RELEASE_KEY` secret), checks the signature against the committed public half `pc-release.pub`, and publishes the three as the release pc-v<version> (same commit as v<version>; releases are immutable). pc-tenant pins the archive and the public key in `image/pins.env` and verifies the `.sig` before it unpacks anything. Rotating the key is a new pair: the secret, this file and pc-tenant's pinned copy change together.

Names (owner ruling 2026-12-14: identifiers and paths say pc): the manifest is `pc.json`, the release `pc-v<version>`, the key secret `PC_RELEASE_KEY` and its public half `pc-release.pub`. pc-tenant reads `pc.json` only; the earlier `piercloud-v<version>` releases are not loadable and nothing pins them.
