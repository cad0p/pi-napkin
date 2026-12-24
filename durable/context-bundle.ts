// What scripts/build-context.mjs bundles into the one file Pi Roam and bb load.
import { type App, contextExtension } from "./context.ts";

/** The tools' declarations, as the CLI's extension answers them at the build. */
declare const NAPKIN_TOOLS: App["tools"];

export const napkinContext = (app: Omit<App, "tools">) =>
  contextExtension({ ...app, tools: NAPKIN_TOOLS });
