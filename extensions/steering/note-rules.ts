// SPDX-License-Identifier: MIT
// Part of pi-napkin.

/**
 * What may not be written into a vault: a password or a key in any note, and, by a distill, a file agents obey.
 *
 * ONE SOURCE for every host: the steering rules of ./index.ts ask these for a write, an edit and a distill's ops file;
 * the distill in Pi Roam and bb makes no tool call for its ops, so durable/distill.ts asks opsProblems itself.
 *
 * PURE, NO IMPORTS: durable/distill.ts is bundled into hosts that have no node_modules.
 */

/** Shapes that are a secret wherever they stand. */
const KEYS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bsk-(?:[a-z0-9]{1,40}-){0,6}[0-9a-f]{32,}\b/g,
  /\bsk-(?=[\w-]*\d)(?=[\w-]*[A-Z])(?=[\w-]*[a-z])[\w-]{20,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{12,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\btskey-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40,}/g,
  /\botpauth:\/\/[^\s"'\u0060]*secret=[A-Z2-7]{16,}/gi,
];

/** The names people give a secret. */
const SECRET_NAME =
  "pass(?:word|wort|phrase)|api[ _-]?key|access key|secret|token|recovery (?:code|key|phrase)";

/**
 * "the wifi password is X", "Password for the router: X", "**Password:** X": at most four plain words between the name
 * and the value. Every repeat has a limit, so that one long odd line can't hold up a session.
 */
const NAMED = new RegExp(
  `\\b(?:${SECRET_NAME})` +
    /[*_\u0060"]{0,4}(?: [\p{L}'-]+){0,4}?(?: is| was| è|[*_]{0,4}:[*_]{0,4}|[*_]{0,4}\s?=)\s{0,4}["'\u0060*]{0,4}([^\s"'\u0060*,;]{4,200})/u
      .source,
  "giu",
);
/** What stands there and is none: an address, a path, a variable's name, a placeholder, a date, a time, a version. */
const NO_VALUE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|[~./<$({[]|[A-Z][A-Z0-9]*_[A-Z0-9_]*$|\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|v?\d+(?:\.\d+)+$|[*x.…]+$)/;

/** What tests and docs write where a secret goes: ABC-SECRET-1, base64, UInt64, 32-byte. */
const STAND_IN =
  /0123456789|1234567890|JBSWY3DPEHPK3PXP|EXAMPLE|SECRET|CANARY|^base(?:32|64)|^U?Int\d+$|^\d+-[a-z]+$|^[A-Z-]+\d*$|^(?=.*[A-Z]{5})[A-Z0-9_-]+$/;

/** Letters and digits mixed as a made-up value has them, and nothing that code, a package or an address holds. */
function looksMadeUp(value: string): boolean {
  const digits = value.match(/\d/g)?.length ?? 0;
  return (
    value.length >= 6 &&
    /\p{L}/u.test(value) &&
    (digits > 1 ||
      (digits === 1 &&
        value.length >= 12 &&
        /\p{Lu}/u.test(value) &&
        /\p{Ll}/u.test(value))) &&
    !NO_VALUE.test(value) &&
    !/[(){}[\]|=<>&$/\\:…]|\.\p{L}|@\d/u.test(value)
  );
}

/** Every password or key in text. For comparing only: a refusal never repeats one. */
export function secretsIn(text: string): string[] {
  return [
    ...KEYS.flatMap((shape) => text.match(shape) ?? []),
    ...[...text.matchAll(NAMED)]
      .map((match) => (match[1] ?? "").replace(/[.:!?)\]]+$/u, ""))
      .filter(looksMadeUp),
  ].filter((value) => !STAND_IN.test(value));
}

/** A file that gives agents their orders: changed by a person or at a person's word, never by a distill. */
export const isAgentFile = (path: string): boolean =>
  /(?:^|\/)(?:AGENTS|CLAUDE|NAPKIN)\.md$/i.test(path);

/**
 * The one of them a distill keeps, under shared/distill/folder-note-ops.ts: the vault's own. Only spelled like this: by
 * this name napkin knows its limit.
 */
export const MAIN_NOTE = "NAPKIN.md";

/** Where text holds a password or a key that before did not, by line, and what to write there; never the value. */
export function secretProblem(text: string, before = ""): string | undefined {
  const fresh = secretsIn(text).filter((value) => !before.includes(value));
  if (fresh.length === 0) return undefined;
  const lines = [
    ...new Set(
      fresh.map(
        (value) => text.slice(0, text.indexOf(value)).split("\n").length,
      ),
    ),
  ].sort((a, b) => a - b);
  return (
    (lines.length > 1 ? "lines " : "line ") +
    lines.join(", ") +
    ' looks like a password or a key. Write where it is kept instead of the value, like "the wifi password is in Bitwarden"'
  );
}

export const AGENT_FILE_REASON =
  "that file tells agents what to do, and a distill does not change it";

export const LATER_DAY_REASON =
  "that is the daily note of a day that hasn't come. For today's summary use a `daily` op without a date, it sets the date itself";
/** How far the clock of the person furthest ahead is before UTC. */
const FURTHEST_AHEAD_MS = 14 * 60 * 60 * 1000;
/** An op for the daily note of a day that has begun nowhere yet: a model that isn't told the date takes the newest note's. */
function isLaterDay({ op, path, date }: Record<string, unknown>): boolean {
  const day =
    op === "daily"
      ? /^\d{4}-\d{2}-\d{2}/.exec(String(date))?.[0]
      : op === "append" || op === "create"
        ? /(?:^|\/)daily\/(\d{4}-\d{2}-\d{2})\.md$/.exec(String(path))?.[1]
        : undefined;
  const latest = new Date(Date.now() + FURTHEST_AHEAD_MS).toISOString();
  return day !== undefined && day > latest.slice(0, 10);
}

/** What is wrong with a distill's ops (`napkin land --explain ops`), one line each; none for anything that isn't ops. */
export function opsProblems(doc: unknown): string[] {
  const { ops, summary } = (doc ?? {}) as { ops?: unknown; summary?: unknown };
  if (!Array.isArray(ops)) return [];
  const problems = ops.flatMap((op, at) => {
    const { old, ...written } = (op ?? {}) as Record<string, unknown>;
    // Taking one out of a note is fine, and so is leaving one where it was.
    const secret = strings(written)
      .map((text) => secretProblem(text, String(old ?? "")))
      .find((one) => one !== undefined);
    return [
      ...(written.path !== MAIN_NOTE && isAgentFile(String(written.path ?? ""))
        ? [AGENT_FILE_REASON]
        : []),
      ...(secret === undefined ? [] : [secret]),
      ...(isLaterDay(written) ? [LATER_DAY_REASON] : []),
      ...(op?.op === "create" && nameHoldsSecret(String(written.path ?? ""))
        ? [NAME_REASON]
        : []),
    ].map((why) => `ops[${at}]: ${why}`);
  });
  return titleHoldsSecret(String(summary ?? ""))
    ? [...problems, `summary: ${TITLE_REASON}`]
    : problems;
}

export const TITLE_REASON =
  "it looks like it holds a password or a key. It becomes a commit's title: say what the note is about, without the value";
const TITLE_NAME = new RegExp(
  `\\b(?:${SECRET_NAME}|passcode|wi[ -]?fi)\\b`,
  "iu",
);
/** A commit's id, issue123, PR123. */
const REFERENCE = /^(?:[0-9a-f]{7,40}|(?:issue|pr)\d+)$/i;

/**
 * Whether a commit's title would hold a secret: a run's summary, or a chat's name. A title stays in the history when
 * the note is corrected, and it is written short, in any order: "home wifi X", "password for the router X". So a
 * secret's name anywhere and a made-up looking word anywhere are enough; a title refused for nothing is written again.
 */
export function titleHoldsSecret(title: string): boolean {
  return (
    secretsIn(title).length > 0 ||
    (TITLE_NAME.test(title) &&
      title
        // "wifi:X", but not the time 10:15Z-11:20Z.
        .split(/[\s"'`*,;()]+|(?<=\p{L})[:=]+/u)
        .map((word) => word.replace(/[.:!?)\]]+$/u, ""))
        .some(
          (word) =>
            looksMadeUp(word) &&
            !word.includes("#") &&
            !REFERENCE.test(word) &&
            !STAND_IN.test(word),
        ))
  );
}

const NAME_REASON =
  "the note's file name looks like it holds a password or a key. Name the note after what it is about, without the value";
/** The same for a new note's path, whose words stand between dashes. */
const nameHoldsSecret = (path: string): boolean =>
  titleHoldsSecret(path.replace(/\.md$/i, "").replace(/[/_-]+/g, " "));

/** Every text in a value, a frontmatter's "key: value" as one. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, one]) =>
    typeof one === "string" ? [one, key + ": " + one] : strings(one),
  );
}
