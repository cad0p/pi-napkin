// The thing's own answers. It reaches a chat only where Pi Roam lets the thing come down (contract.ts), so a chat that
// can ask is in a place of the owner's; what the worker does with the answers is worker.ts's.
import { defineFacet, PI_WORKSPACE, until } from "@earendil-works/pi-roam/v1";
import {
  People,
  RolePersons,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { NotesKind } from "./contract.ts";

export default defineFacet((host) => {
  thingServer(host, NotesKind, {
    implement: ({ self }) => {
      const people = self.get(People, {});
      const roles = self.get(RolePersons, { workspace: PI_WORKSPACE });
      return {
        mayUse: async () => true,
        isOwner: async ({ person }, ctx) => {
          const owner = String((await people.owner({}, ctx)).person ?? "");
          if (owner === "") throw new Error("the owner can't be read");
          if (person !== undefined) return person === owner;
          const all = await until(
            roles.persons,
            (persons) => persons !== undefined,
            ctx,
          );
          return (all ?? []).every((one) => String(one) === owner);
        },
      };
    },
  });
});
