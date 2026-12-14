# pi-napkin in a piercloud slice

A piercloud slice runs its agent on pi-durable (pc-agentd), not pi coding agent, so pi-napkin ships two more halves from the same tag:

- `durable/index.js`: a pi-durable extension factory (no imports but `node:` builtins). Tools `kb_search` and `kb_read` over the knowledge base at `<home>/personal/kb` (the SilverBullet space), run through the conversation's ExecutionEnv, and the `napkin` prompt section (the space's `NAPKIN.md` plus the "consult it first" rule).
- `bb/`: a bb plugin (id `napkin`), the **Memory** page: what your agent remembers (its `NAPKIN.md` and the notes it wrote last) and a search and reader over the knowledge base. Editing is bb's Docs over the same folder.
- `piercloud.json`: the manifest the slice reads (entries, tools, authority, the one-line disclosure).

`scripts/piercloud-pack.sh <tag>` builds `pi-napkin-<version>-piercloud.tar.gz` and its `.sha256`; the release workflow signs the archive (detached Ed25519, `openssl pkeyutl -sign -rawin`, key in the `PIERCLOUD_RELEASE_KEY` secret), checks the signature against the committed public half `docs/piercloud.pub.pem`, and publishes the three as the release piercloud-v<version> (same commit as v<version>; releases are immutable). pc-tenant pins the archive and the public key in `image/pins.env` and verifies the `.sig` before it unpacks anything. Rotating the key is a new pair: the secret, this file and pc-tenant's pinned copy change together.
