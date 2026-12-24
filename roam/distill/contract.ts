// What a chat's page asks of the distill on the session's worker: the CLI's /distill and /distill-auto-this-session.
import {
  bool,
  method,
  obj,
  Session,
  SessionId,
  str,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { distillPlugin } from "./plugin.ts";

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
