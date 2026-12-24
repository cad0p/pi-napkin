/**
 * The distill prompt, for every host: the pi CLI's child, and the copy of a chat that Pi Roam and bb ask
 * (durable/distill.ts). ONE TEXT, extensions/distill/distill-prompt-ops.md, whose `{{#cli}}...{{/cli}}` and
 * `{{#chat}}...{{/chat}}` parts are what a host cannot share: the CLI's child runs napkin and lands its own ops, a
 * chat's copy reads through kb_* and hands its ops over as its answer.
 *
 * PURE, NO IMPORTS: a durable half is loaded where no node_modules is reachable.
 */

/** Which parts of the template a host gets. */
export type PromptHost = "cli" | "chat";

/** The template with only `host`'s parts; a tag alone on its line takes that line with it. */
export function promptFor(template: string, host: PromptHost): string {
  return template
    .replace(/^(\{\{[#/](?:cli|chat)\}\})\n/gm, "$1")
    .replace(
      /\{\{#(cli|chat)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
      (_all, one: string, text: string) => (one === host ? text : ""),
    );
}

/**
 * The template with each placeholder's value in it, in this order. A value goes in as it is: replaceAll reads `$&`,
 * `$'` and `$$` in a plain replacement as its own syntax, and a quoted user message can hold them.
 */
export function fill(
  template: string,
  values: readonly (readonly [placeholder: string, value: string])[],
): string {
  return values.reduce(
    (text, [placeholder, value]) => text.replaceAll(placeholder, () => value),
    template,
  );
}

/** The conversation-visible facts about one boundary entry (issue #195). */
export interface BoundaryAnchorInput {
  /** The entry's `timestamp`, as the host wrote it (ISO 8601). */
  at?: string;
  /** First line of the nearest user message at or before the entry. */
  userMessage?: string;
}

/** The previous landed distill of the same conversation. */
export interface PreviousDistill {
  commit: string;
  through: string;
  anchor?: BoundaryAnchorInput;
}

/**
 * Longest anchor quote {@link describePreviousBoundary} emits. The ops
 * prompt is prepended to every run, and a quote only has to be long enough
 * for the model to recognise the message it already has in context.
 */
export const BOUNDARY_ANCHOR_MAX_CHARS = 160;

/**
 * Shape a session excerpt for the ops prompt (issue #195 item 3): strip
 * ASCII control characters (a newline would break out of the sentence it
 * sits in), backticks (the prompt's quoting convention), the curly quotes
 * used as the quote delimiters themselves, and mustache runs (this loader's
 * placeholder syntax — an anchor of `{{` must never re-expand on a later
 * substitution pass); then collapse whitespace and truncate.
 *
 * Sanitising rather than rejecting is deliberate: the excerpt is the user's
 * own conversation, not a caller-controlled path, so a session whose text
 * contains backticks or mustache braces must not fail a run — it just cannot
 * smuggle them into the prompt. Values that sanitise to empty are treated as
 * absent by the caller.
 */
export function sanitizeAnchor(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars IS the sanitiser's job
    .replace(/[\x00-\x1F\x7F]+/g, " ")
    .replace(/`+/g, "'")
    .replace(/\{\{+/g, "{")
    .replace(/\}\}+/g, "}")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > BOUNDARY_ANCHOR_MAX_CHARS
    ? `${cleaned.slice(0, BOUNDARY_ANCHOR_MAX_CHARS - 1).trimEnd()}\u2026`
    : cleaned;
}

/**
 * The sentence that names where the previous distill of this session
 * stopped, in terms the model can see (issue #195): the entry id alone is
 * never rendered into the conversation, so the sentence carries the entry's
 * timestamp and the user message the boundary follows.
 *
 * Three shapes, in order of what the run knows:
 *   - no previous distill — the whole conversation is in scope;
 *   - a previous distill whose entry the run could not place on this
 *     conversation's branch — say so, whole conversation in scope;
 *   - a placed entry — timestamp (and the quoted user message, when the
 *     session carries one) plus "capture only what happened after that
 *     point". A quote sanitising to empty drops the clause rather than
 *     quoting nothing.
 */
export function describePreviousBoundary(
  previous: PreviousDistill | undefined,
): string {
  if (previous === undefined) {
    return "No earlier distill of this session's branch is recorded in the vault, so the whole conversation is in scope.";
  }
  const commit = `\`${previous.commit.slice(0, 12)}\``;
  const through = `\`${previous.through}\``;
  const at = sanitizeAnchor(previous.anchor?.at);
  const quote = sanitizeAnchor(previous.anchor?.userMessage);
  if (at === "" && quote === "") {
    return (
      "The previous distill of this session landed as commit " +
      commit +
      " through entry " +
      through +
      ", which is not part of this conversation's current branch, so the whole conversation above is in scope. What it captured is already in the vault, so search before you add."
    );
  }
  const where = [
    ...(at === "" ? [] : [`at ${at}`]),
    ...(quote === ""
      ? []
      : [`right after the user message that starts \u201c${quote}\u201d`]),
  ];
  return (
    "The previous distill of this session landed as commit " +
    commit +
    " through entry " +
    through +
    ", " +
    where.join(", ") +
    ": capture only what happened after that point. What it captured is already in the vault, so search before you add."
  );
}
