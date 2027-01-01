// WHERE A TEXT FROM THE VAULT LANDS WHEN IT COMES AFTER THE CHAT HAS BEGUN — one rule, both halves of this package.
//
// THE PI CLI (extensions/napkin-context, pi.sendMessage with { triggerTurn: false }): while the agent streams the message
// is held, and it is appended at the next turn_end — in pi's own words, "the first point in the run where a context-only
// custom message can be inserted without landing between a tool call and its result" (pi-coding-agent
// dist/core/agent-session.js, sendCustomMessage and _flushPendingCustomMessages at the turn_end branch). A run that ends
// before another turn_end appends it in the run's own finally, after the answer: it stands under the answer and the model
// reads it with the person's next words. It never starts or extends a run.
//
// PI ROAM (durable/context.ts): the same place, reached as a write queued in pi-durable's inbox. The harness places every
// queued write at a boundary ("Place the queued items a boundary selects: every write, ...", pi-durable
// dist/harness/inbox.d.ts, applyBoundary) and at the run's final boundary if the run ends first, and a write never starts
// a run. So a chat at work is never waited for: nothing here waits for the chat to be idle.
//
// WHAT IS APPENDED IS APPENDED LAST: a late text never edits what stands before it, so every request that already went
// out stays byte for byte as it was and the provider's cache still fits it.
/**
 * The pi CLI's half of the rule: a message that is appended where it lands and never asks for a turn. With this,
 * sendCustomMessage holds the text while the agent streams and appends it at the next turn_end (or in the run's
 * finally), instead of steering it into the turn or starting one.
 */
export const CLI_LATE = { triggerTurn: false } as const;

/** The same text as an entry of a pi-durable chat (Pi Roam, bb): placed at a boundary, never starting a run. */
export const lateEntry = (
  name: string,
  data: { readonly op: string },
  content: string,
) => ({
  kind: name + ":overview",
  data,
  model: [{ role: "user", content, timestamp: Date.now() }],
});
