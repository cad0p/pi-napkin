// What scripts/build-durable.mjs bundles into the one file Pi Roam and bb load: the task, with the prompt inside.
import template from "../extensions/distill/distill-prompt-ops.md";
import { type App, distillExtension } from "./distill.ts";

/** The distill for one app; the prompt is the CLI's own file. */
export const distill = (app: Omit<App, "template">) =>
  distillExtension({ ...app, template });
