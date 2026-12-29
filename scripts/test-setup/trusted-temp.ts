/**
 * Every test file gets a pi agent folder of its own, whose trust.json says yes to
 * the temp folder. The suites build their vaults there, and a vault that somebody's
 * settings don't name starts nothing without that yes (issue #292). It also keeps
 * a test from writing into the developer's own trust.json.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll } from "vitest";

const saved = process.env.PI_CODING_AGENT_DIR;
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-test-agent-"));
fs.writeFileSync(
  path.join(agentDir, "trust.json"),
  JSON.stringify({ [fs.realpathSync(os.tmpdir())]: true }),
);
process.env.PI_CODING_AGENT_DIR = agentDir;

afterAll(() => {
  if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = saved;
  fs.rmSync(agentDir, { recursive: true, force: true });
});
