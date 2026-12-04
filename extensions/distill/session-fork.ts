/**
 * Vendored session-file primitives (issue #173 / review round 1).
 *
 * The detached build helper (create-workspace.mjs) runs as a plain node
 * process OUTSIDE pi. pi installs extensions with peer resolution disabled
 * (--legacy-peer-deps / auto-install-peers=false), so
 * `@earendil-works/pi-coding-agent` is NOT resolvable from the installed
 * package tree — a static import kills the helper at module load, before
 * any forensic code can run (proven in review PoC 1). Everything the
 * helper needs from pi's SessionManager is therefore reimplemented here,
 * dependency-free:
 *
 *   1. `forkSessionPrefix` — the fork half of SessionManager.forkFrom:
 *      write a fresh session header (new id, cwd, parentSession) followed
 *      by every non-header entry of the source. pi's own loader must read
 *      the result, which is guaranteed by pi's backward compatibility:
 *      entries are copied VERBATIM (bytes the host pi itself wrote), and
 *      the header format is stable across session-format versions.
 *   2. `parseSessionEntries` — line-oriented JSONL parse with pi's exact
 *      skip-malformed-lines semantics, for the touched-files extraction.
 *   3. `copySessionPrefixStreaming` — the snapshotted prefix copy, chunked
 *      so multi-hundred-MB sessions cannot OOM the helper.
 *
 * Format-fidelity notes:
 *   - CURRENT_SESSION_VERSION is 3 in pi >= 0.74 (the parity test pins it
 *     against the dev dependency). The header written here is identical in
 *     shape to what forkFrom writes.
 *   - Entries are copied verbatim rather than re-serialized (pi's forkFrom
 *     re-serializes parsed entries). Verbatim copying is strictly more
 *     faithful and skips only lines that fail JSON.parse, matching pi's own
 *     malformed-line tolerance.
 *   - pi's forkFrom performs no version migration of copied entries; the
 *     child pi that later opens the fork applies its own loader migrations.
 *   - Session ids are uuidv7 (RFC 9562) like pi's — time-ordered and
 *     charset-valid per pi's assertValidSessionId.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/** Session-format version written into forked headers. Matches pi's CURRENT_SESSION_VERSION. */
export const VENDORED_SESSION_VERSION = 3;

/** RFC 9562 uuidv7: 48-bit unix-ms timestamp, version 7, variant 10, random rest. */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(nowMs);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * One parsed session-file line. Entries are deliberately untyped beyond
 * the discriminator: the helper only needs the type/message shape, and the
 * fork copies lines verbatim regardless.
 */
export interface VendoredSessionEntry {
  type?: string;
  id?: string;
  message?: unknown;
  [key: string]: unknown;
}

/**
 * Split session-file text into whole newline-terminated lines. The trailing
 * partial line (no newline terminator) is dropped — a snapshot prefix copy
 * must never propagate a half-written entry.
 */
function splitWholeLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0) lines.pop();
  return lines;
}

/**
 * Parse session entries with pi's exact tolerance: blank lines and lines
 * that fail JSON.parse are skipped, everything else is returned as-is — no
 * migration, no normalization, matching pi's parseSessionEntryLine.
 */
export function parseSessionEntries(text: string): VendoredSessionEntry[] {
  const out: VendoredSessionEntry[] = [];
  for (const line of splitWholeLines(text)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as VendoredSessionEntry);
    } catch {
      // Skip malformed lines — pi semantics.
    }
  }
  return out;
}

/**
 * Copy exactly the first `snapshotBytes` of `sessionFile` into `destPath`,
 * trimmed back to the last newline boundary, in fixed-size chunks so a
 * multi-hundred-MB session cannot OOM the helper (review round-1 finding:
 * the one-shot Buffer.allocUnsafe implementation sized the allocation to
 * the whole session).
 *
 * Race-freedom: positioned reads from the open fd pin the inode, and pi's
 * session files are append-only in normal operation, so the prefix never
 * changes under the copy. The trim to the last newline is the belt for a
 * trailing partially-written entry.
 *
 * Returns the number of bytes written (<= snapshotBytes).
 */
export function copySessionPrefixStreaming(
  sessionFile: string,
  snapshotBytes: number,
  destPath: string,
): number {
  if (!Number.isSafeInteger(snapshotBytes) || snapshotBytes < 0) {
    throw new Error(
      `snapshotBytes must be a non-negative safe integer, got: ${snapshotBytes}`,
    );
  }
  const CHUNK = 1024 * 1024;
  const fd = fs.openSync(sessionFile, "r");
  let out: number | undefined;
  try {
    const st = fs.fstatSync(fd);
    const wanted = Math.max(0, Math.min(snapshotBytes, st.size));
    // 0600: the prefix is verbatim session content. The cache root is
    // 0700, but the file mode is the defence that survives a cache root
    // created by an older build with a looser umask (review round-2 minor).
    out = fs.openSync(destPath, "w", 0o600);
    const buf = Buffer.allocUnsafe(CHUNK);
    // trailing carries bytes after the last newline seen so far; they are
    // flushed only when a later newline proves them whole.
    let trailing: Buffer = Buffer.alloc(0);
    let written = 0;
    let off = 0;
    while (off < wanted) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, wanted - off), off);
      if (n === 0) break; // defensive: regular files only EOF at size
      off += n;
      const piece = Buffer.concat([trailing, buf.subarray(0, n)]);
      const lastNl = piece.lastIndexOf(0x0a);
      if (lastNl === -1) {
        trailing = piece;
        continue;
      }
      const whole = piece.subarray(0, lastNl + 1);
      fs.writeSync(out, whole);
      written += whole.length;
      trailing = piece.subarray(lastNl + 1);
    }
    return written;
  } finally {
    try {
      if (out !== undefined) fs.closeSync(out);
    } catch {
      // best-effort close
    }
    fs.closeSync(fd);
  }
}

/**
 * Invoke `onLine` for every whole newline-terminated line of a session
 * file, streaming in fixed-size chunks so a multi-hundred-MB session
 * cannot OOM the reader (review round-1). The trailing partial line is
 * never delivered — a half-written entry must not reach consumers.
 *
 * Line memory is bounded by the longest single entry, not the file: the
 * carry buffer holds only bytes after the most recent newline.
 */
export function forEachSessionLine(
  filePath: string,
  onLine: (line: string) => void,
): void {
  const CHUNK = 1024 * 1024;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    // StringDecoder (not per-chunk .toString) so a multi-byte UTF-8
    // sequence split across a chunk boundary is reassembled instead of
    // corrupting into U+FFFD and silently dropping the entry it sits in.
    const decoder = new StringDecoder("utf8");
    let carry = "";
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n === 0) break;
      carry += decoder.write(buf.subarray(0, n));
      for (;;) {
        const nl = carry.indexOf("\n");
        if (nl === -1) break;
        onLine(carry.slice(0, nl));
        carry = carry.slice(nl + 1);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Fork a snapshotted session prefix into `targetFile`: write a fresh session
 * header (new uuidv7 id, `cwd`, `parentSession` pointing at the REAL parent
 * session file — never the transient prefix copy) followed by every
 * well-formed non-header line of the prefix, byte-verbatim.
 *
 * Throws when the prefix yields no entries or no valid session header — the
 * same contracts pi's forkFrom enforces ("empty or invalid" / "no header"),
 * so a corrupt snapshot fails the build loudly instead of producing a
 * silently empty distill.
 */
export function forkSessionPrefix(args: {
  prefixFile: string;
  targetFile: string;
  cwd: string;
  parentSessionPath: string;
  newSessionId?: string;
}): { sessionId: string; entriesCopied: number } {
  // STREAMING, deliberately (review round-2 adversarial N10). An earlier
  // revision read the whole prefix into one string, split it into an array
  // of every line, built a second array and joined it — several times the
  // session size in live memory, on a host whose largest session is 448 MB.
  // Here memory is bounded by the longest single entry: the new header is
  // written first, then whole lines are forwarded as they are read,
  // skipping malformed lines and any stray `session` record (pi's
  // forkFrom skips those too).
  //
  // Difference from pi, stated: pi locates the header anywhere in the
  // parsed entries, this requires line 1. A prefix whose first line is
  // unparseable therefore fails loudly instead of silently forking the
  // rest; every file pi writes has the header on line 1.
  const sessionId = args.newSessionId ?? uuidv7();
  const newHeader = {
    type: "session",
    version: VENDORED_SESSION_VERSION,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: args.cwd,
    parentSession: args.parentSessionPath,
  };
  const fd = fs.openSync(args.targetFile, "w", 0o600);
  let sawLine = false;
  let sawHeader = false;
  let copied = 0;
  try {
    fs.writeSync(fd, `${JSON.stringify(newHeader)}\n`);
    forEachSessionLine(args.prefixFile, (line) => {
      if (!line.trim()) return;
      let parsed: { type?: unknown; id?: unknown };
      try {
        parsed = JSON.parse(line) as { type?: unknown; id?: unknown };
      } catch {
        return; // skip malformed lines — pi semantics
      }
      if (!sawLine) {
        sawLine = true;
        if (parsed.type !== "session" || typeof parsed.id !== "string") {
          throw new Error(
            `Cannot fork: source session has no header: ${args.prefixFile}`,
          );
        }
        sawHeader = true;
        return;
      }
      if (parsed.type === "session") return;
      fs.writeSync(fd, `${line}\n`);
      copied += 1;
    });
    if (!sawHeader) {
      throw new Error(
        `Cannot fork: source session file is empty or invalid: ${args.prefixFile}`,
      );
    }
  } catch (err) {
    // A failed fork must not leave a half-written session that a later run
    // could mistake for a real one.
    try {
      fs.closeSync(fd);
    } catch {
      // already closed or never opened for write
    }
    try {
      fs.rmSync(args.targetFile, { force: true });
    } catch {
      // best-effort
    }
    throw err;
  }
  fs.closeSync(fd);
  return { sessionId, entriesCopied: copied };
}
