// What scripts/build-durable.mjs bundles into the one file Pi Roam and bb load: the task, with the prompt inside, and
// what the fork may do, which is the same in both.
import template from "../extensions/distill/distill-prompt-ops.md";
import { type App, distillExtension } from "./distill.ts";

const TOOLS =
  "Read with kb_search, kb_read, kb_outline, read, grep, find and ls, in a codemode script (tools.kb_search({ query })) where they are not offered as tools of their own. Every other tool is refused here, so don't try them.";
/** A script's own calls are asked for one by one, so code mode opens nothing else. */
const ALLOW = [
  "codemode",
  "kb_search",
  "kb_read",
  "kb_outline",
  "read",
  "grep",
  "find",
  "ls",
];

/** The distill for one app; the prompt is the CLI's own file. */
export const distill = (app: Omit<App, "template" | "tools" | "allow">) =>
  distillExtension({ ...app, template, tools: TOOLS, allow: ALLOW });
