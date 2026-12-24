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
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{12,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\btskey-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY/g,
  /\botpauth(?:-migration)?:\/\//gi,
];

/** "the wifi password is X", "PIN: X", "token = X". */
const NAMED =
  /\b(?:pass(?:word|wort|phrase|code)|pwd|pin(?: code)?|secret|token|api[ _-]?key|access key|recovery (?:code|key|phrase))\b[^\n.;]{0,60}?(?:\bis\b|\bwas\b|\bè\b|:|=)\s*["'\u0060*]*([^\s"'\u0060*,;]{4,})/giu;
/** What stands there and is none: an address, a path, a variable's name, a placeholder, a date, a time, a version. */
const NO_VALUE =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|[~./<$({[]|[A-Z][A-Z0-9]*_[A-Z0-9_]*$|\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|v?\d+(?:\.\d+)+$|[*x.…]+$)/;

/** Letters and digits mixed, and none of what code, a package or an address holds. */
function looksMadeUp(value: string): boolean {
  return (
    value.length >= 6 &&
    /\d/.test(value) &&
    /\p{L}/u.test(value) &&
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
  ];
}

/** A file that gives agents their orders: changed by a person or at a person's word, never by a distill. */
export const isAgentFile = (path: string): boolean =>
  /(?:^|\/)(?:AGENTS|CLAUDE|NAPKIN)\.md$/i.test(path);

export const SECRET_REASON =
  "it holds something that looks like a password or a key. Leave the value out; saying where it is kept is fine";
export const AGENT_FILE_REASON =
  "that file tells agents what to do, and a distill does not change it";

/** What is wrong with a distill's ops (`napkin land --explain ops`), one line each; none for anything that isn't ops. */
export function opsProblems(doc: unknown): string[] {
  const { ops, summary } = (doc ?? {}) as { ops?: unknown; summary?: unknown };
  if (!Array.isArray(ops)) return [];
  const problems = ops.flatMap((op, at) => {
    const path = String(op?.path ?? "");
    // What a replace takes away may hold one: that is how it goes.
    const { old: _old, ...written } = (op ?? {}) as Record<string, unknown>;
    return [
      ...(isAgentFile(path) ? [AGENT_FILE_REASON] : []),
      ...(strings(written).some((text) => secretsIn(text).length > 0)
        ? [SECRET_REASON]
        : []),
    ].map((why) => "ops[" + at + "]: " + why);
  });
  return secretsIn(String(summary ?? "")).length > 0
    ? [...problems, "summary: " + SECRET_REASON]
    : problems;
}

/** Every text in a value, a frontmatter's "key: value" as one. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, one]) =>
    typeof one === "string" ? [one, key + ": " + one] : strings(one),
  );
}
