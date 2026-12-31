/**
 * The short notes an agent gets by itself: the vault's NAPKIN.md, and the
 * note of each folder on the way to the one it works in. A folder's note
 * stands beside it: `a/b.md` describes `a/b/`.
 *
 * A vault mirrors the folders on disk, so a chat in `~/a/b` reads `a.md` and
 * `a/b.md`, as AGENTS.md files are read from the top down.
 *
 * No imports: ../../durable/context.ts loads this where there is no node.
 */
export interface FolderNote {
  /** Vault-relative, with "/". */
  path: string;
  text: string;
}

/** One note as a chat shows it. The tag is what a later version is compared by. */
export function renderNote(note: FolderNote): string {
  return `<napkin-note path="${note.path}">\n${note.text}\n</napkin-note>`;
}
