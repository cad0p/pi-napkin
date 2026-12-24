/** The entry scripts/build-helper.mjs bundles into context-tool.mjs. */
import { answer } from "./context-tool";

process.stdout.write(
  `${JSON.stringify(await answer(JSON.parse(process.argv[2] ?? "{}"), process.cwd()))}\n`,
);
