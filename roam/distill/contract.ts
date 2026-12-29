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
  bool,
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
