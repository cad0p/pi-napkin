// The thing's own answer. It reaches a chat only where Pi Roam lets the thing come down (contract.ts), so a chat that
// can ask is a chat of the owner's; what the worker does with the answer is worker.ts's.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { NotesKind } from "./contract.ts";

export default defineFacet((host) => {
  thingServer(host, NotesKind, {
    implement: () => ({ mayUse: async () => true }),
  });
});
