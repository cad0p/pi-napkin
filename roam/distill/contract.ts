// What a chat's page asks of the distill on the session's worker: the CLI's /distill and /distill-auto-this-session.
//
// WHOSE NOTES: the vault's. The distill writes into the person's own docs, and a piercloud's members share one home
// folder and one vault, so a member's chat that distilled would write into the OWNER's notes without anybody pressing.
// The permission is a THING of Pi's own (NotesKind): one seed at Global, no make, and pc.host lets into a member's
// project only the kinds on its list (pc-tenant's pc-host/sign-in.ts, FOR_MEMBERS), where this is not. A chat the
// thing does not come down to gets no distill at all (worker.ts).
//
// AND WHO BEGAN THE CHAT: the owner can let a member into a project of theirs, where the thing does come down. A chat
// a member began there isn't the owner's either (began.ts), and `isOwner` says so without naming anybody.
import {
  arr,
  bool,
  int,
  method,
  obj,
  opt,
  Session,
  SessionId,
  str,
  viewer,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { distillPlugin, messages } from "./plugin.ts";

/** WHOSE CHAT THIS IS, by Pi Roam's own answer: the seed comes down to the owner's chats alone. Asked per call, never
 *  taken from the model's word or from a name a frame carries. */
export const NotesKind = distillPlugin.thing("notes", {
  version: 1,
  // No `make`: only the seed below exists, so nobody makes one in a project of their own.
  input: obj({}),
  seed: { name: "Your notes", input: {} },
  ticks: {
    use: {
      label: messages.message("tickUse"),
      gives: ["mayUse", "isOwner"],
      atLeast: viewer,
    },
  },
  methods: {
    mayUse: method(obj({}), bool()),
    /** Whether this person is the owner; asked about nobody: whether nobody but the owner is let into this Pi Roam. */
    isOwner: method(obj({ person: opt(str({ max: 200 })) }), bool()),
  },
});

/** The names one save wrote, and where they landed: paths inside the owner's vault. */
const SavedNote = obj({
  /** When it was saved, by the chat's own clock: the same instant the line in the chat carries. */
  at: int(),
  paths: arr(str({ max: 400 })),
  days: opt(arr(str({ max: 400 }))),
  starts: opt(arr(str({ max: 400 }))),
  sha: opt(str({ max: 64 })),
  root: opt(str({ max: 4_000 })),
});

/**
 * What a person in a chat may read of its notes, and nothing they may press: whether a distill runs now, when the last one
 * saved or why it didn't. For ANYBODY who may read the chat (viewer and up, patch 0152's guest list) — a guest of a shared
 * chat is told that the chat's notes are being kept, and no note's name, path or link, which would say what stands in the
 * owner's vault.
 *
 * WHY A TYPE OF ITS OWN: the press (`control` below) stays the owner's, and a slice lets a guest ask a type by name; this
 * one asks nothing of theirs, and answers nothing of theirs but the state.
 *
 * THE NAMES: `saved` answers the owner alone, gated on the server (worker.ts, through the notes thing), because an entry's
 * data reaches every browser that shows the chat and a chat can be shared.
 */
export const DistillState = distillPlugin.remote("state", {
  version: 1,
  params: { session: SessionId, conversation: ConversationKey },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    /**
     * Whether a distill runs in this chat now, when the last one saved, and whether it failed — STATE ONLY. The failure's
     * own words are not here: the landing step's sentence carries the vault's folder and the note's path, and the reader of
     * this answer may be somebody the notes are not.
     */
    said: method(
      obj({}),
      obj({
        runs: bool(),
        at: opt(int()),
        failed: opt(bool()),
      }),
    ),
    /**
     * The names of the last few saves, newest last, and the words of the last failure, so the owner's own line can say
     * them. Empty for anybody else: the worker asks Pi Roam whether the caller is the owner, and answers nobody but him.
     */
    saved: method(
      obj({}),
      obj({
        recent: arr(SavedNote),
        failure: opt(obj({ at: int(), words: str({ max: 400 }) })),
      }),
    ),
  },
  // A remote tick takes a label and what it gives, and no `atLeast`: WHO may ask is the admission's question, and it is
  // Pi Roam's own (admitBySessionAccess: the ticks the caller holds on the chat's agent thing, so a Reader from Viewer up).
  // What a guest is answered is the state, never a name.
  ticks: {
    read: { gives: ["said", "saved"] },
  },
});

export const DistillControl = distillPlugin.remote("control", {
  version: 1,
  params: { session: SessionId, conversation: ConversationKey },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    /** Runs a distill of the chat now; the chat says so when one runs already. */
    run: method(obj({}), obj({ started: bool() })),
    /** Turns the chat's automatic distill "on" or "off", the other way (""), or says its "status"; answers what it is now. */
    auto: method(obj({ to: str({ max: 200 }) }), obj({ on: bool() })),
  },
  // Named like the agent thing's, so whoever may send to the chat may ask for this.
  ticks: { send: { gives: ["run", "auto"] } },
});
