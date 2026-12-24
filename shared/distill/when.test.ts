import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { distillWait, dueAt } from "./when";

const MINUTE = 60_000;
let agentDir: string;
beforeAll(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-when-"));
});
afterAll(() => fs.rmSync(agentDir, { recursive: true, force: true }));
const wait = (short?: number) =>
  distillWait({
    cwd: agentDir,
    agentDir,
    model: short === undefined ? {} : { promptCache: { short } },
  });

it("starts just before the model's prompt cache ends, at most once per background wait", () => {
  expect(wait(300)).toEqual({ quietMs: 270_000, everyMs: 30 * MINUTE });
  expect(wait(3600)).toEqual({ quietMs: 54 * MINUTE, everyMs: 54 * MINUTE });
});

it("takes five minutes for a model without a known lifetime", () => {
  expect(wait().quietMs).toBe(270_000);
  expect(wait().everyMs).toBe(30 * MINUTE);
});

it("waits for both", () => {
  const both = { quietMs: 5 * MINUTE, everyMs: 30 * MINUTE };
  expect(dueAt({ activeAt: 100 * MINUTE, ranAt: 0 }, both)).toBe(105 * MINUTE);
  expect(dueAt({ activeAt: 100 * MINUTE, ranAt: 90 * MINUTE }, both)).toBe(
    120 * MINUTE,
  );
});
