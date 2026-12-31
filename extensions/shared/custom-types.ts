/**
 * Every CustomEntry / CustomMessage type this package writes into a pi
 * session, in one place (PR #185 review, functional F4).
 *
 * Two consumers need the same list: the distill extension classifies an
 * entry as "one of ours" for its skip rule (a session whose only new entries
 * are this package's own has nothing to distill), and napkin-context writes
 * the vault overview as its own custom message. A hand-maintained subset in
 * one extension silently turns a sibling's entry into content.
 *
 * Pure constants, no imports: the distill build-helper bundle imports this
 * module, so it must stay dependency-free.
 */

/** The vault overview napkin-context injects at session start. */
export const NAPKIN_CONTEXT_CUSTOM_TYPE = "napkin-context";

/** NAPKIN.md and the notes of the folders a chat works in, at session start. */
export const NAPKIN_NOTES_CUSTOM_TYPE = "napkin-notes";

/** Hidden CustomEntry: a distill run's claim (r3 §9 Q6 (e)). */
export const DISTILL_CLAIM_CUSTOM_TYPE = "napkin-distill-claim";

/** Hidden CustomEntry: the `/distill-auto-this-session` pause state. */
export const DISTILL_SESSION_STATE_CUSTOM_TYPE = "napkin-distill-session-state";

/** CustomMessage: the per-completion overlap notice. */
export const DISTILL_OVERLAP_CUSTOM_TYPE = "napkin-distill-overlap";

/** CustomMessage: the missing-napkin setup notice. */
export const NAPKIN_SETUP_NOTICE_CUSTOM_TYPE = "napkin-distill-setup";

/** Hidden CustomEntry: what the person typed, before pi put a skill or a prompt template into it. */
export const NAPKIN_TYPED_CUSTOM_TYPE = "napkin-typed";

/**
 * CustomMessage of pi-scheduled-work's listener: what the owner of this pi wrote elsewhere (their feed's page, say),
 * where a sign-in says that it was them. `details.words` is their text alone. Not one of ours: it is conversation.
 */
export const LISTENED_WORDS_CUSTOM_TYPE = "scheduled-work:words";

/** CustomEntry the person sees and no model: which lines of NAPKIN.md a distill changed. */
export const NAPKIN_MAIN_CHANGED_CUSTOM_TYPE = "napkin-main-changed";

/**
 * The set the distill skip rule treats as "not new content". Every type above
 * is written by this package and none of them carries conversation.
 */
export const NAPKIN_OWN_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  NAPKIN_CONTEXT_CUSTOM_TYPE,
  NAPKIN_NOTES_CUSTOM_TYPE,
  DISTILL_CLAIM_CUSTOM_TYPE,
  DISTILL_SESSION_STATE_CUSTOM_TYPE,
  DISTILL_OVERLAP_CUSTOM_TYPE,
  NAPKIN_SETUP_NOTICE_CUSTOM_TYPE,
  NAPKIN_TYPED_CUSTOM_TYPE,
  NAPKIN_MAIN_CHANGED_CUSTOM_TYPE,
]);
