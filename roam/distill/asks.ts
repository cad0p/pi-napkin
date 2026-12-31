// WHERE A CHANGE OF NAPKIN.md IS ASKED FOR. The distill makes the change and lands it; the card, the owner's yes and what waits
// until then are the piercloud's own (its plugin pc-approvals). Two plugins of one chat's process that can't import each
// other meet here, whichever starts first.
//
// NEVER WRITTEN UNASKED BECAUSE NOBODY COULD ASK: while pc-approvals isn't there, propose() throws, and the stored task that
// calls it (durable/main-note.ts) tries again. A plain Pi Roam has no such plugin; there distill saves the note as any other.
type Any = any;

/** `now`: what the note says, "" for none. `to`: what it would say; the same as `now` when only that is told. */
export type Change = {
  readonly vault: string;
  readonly run: string;
  readonly now: string;
  readonly to: string;
};
export type MainNoteDoor = {
  /** pc-approvals': keeps the change and has it asked. "there": in a card another chat put up. "no": they said no to it before. */
  propose?: (
    change: Change,
    conversation: unknown,
    context: Any,
  ) => Promise<"here" | "there" | "no">;
  /** Distill's: the owner said yes to question `id`, and `text` takes the place of `now`. Once for each id. */
  approved?: (
    conversation: unknown,
    yes: {
      readonly id: string;
      readonly vault: string;
      readonly now: string;
      readonly text: string;
    },
    context: Any,
  ) => Promise<boolean>;
  /** Distill's: read the note again and say it through propose(). */
  look?: (conversation: unknown, vault: string, context: Any) => Promise<void>;
};

const DOOR = Symbol.for("pi-napkin.main-note");
export const mainNoteDoor = (): MainNoteDoor => {
  const all = globalThis as { [DOOR]?: MainNoteDoor };
  all[DOOR] ??= {};
  return all[DOOR];
};
