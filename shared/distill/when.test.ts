import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { distillWait, dueAt, latestAt } from "./when";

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
  expect(wait(300)).toMatchObject({ quietMs: 270_000, everyMs: 30 * MINUTE });
  expect(wait(3600)).toMatchObject({
    quietMs: 54 * MINUTE,
    everyMs: 54 * MINUTE,
  });
});

it("takes five minutes for a model without a known lifetime", () => {
  expect(wait().quietMs).toBe(270_000);
  expect(wait().everyMs).toBe(30 * MINUTE);
});

it("waits for both", () => {
  const due = (activeAt: number, ranAt: number) =>
    dueAt(
      {
        activeAt: activeAt * MINUTE,
        ranAt: ranAt * MINUTE,
        triedAt: ranAt * MINUTE,
        unsavedAt: 0,
      },
      { quietMs: 5 * MINUTE, everyMs: 30 * MINUTE, latestMs: 60 * MINUTE },
    ) / MINUTE;
  expect(due(100, 0)).toBe(105);
  expect(due(100, 90)).toBe(120);
});

it("takes the vault's interval for a session that is never quiet, 60 minutes without one", () => {
  const latest = (intervalMinutes?: unknown) =>
    distillWait({ cwd: agentDir, agentDir, intervalMinutes }).latestMs / MINUTE;
  expect(latest(30)).toBe(30);
  for (const none of [undefined, 0, -1, "often", null])
    expect(latest(none)).toBe(60);
});

it("lets no words wait longer than that", () => {
  const thirty = {
    quietMs: 5 * MINUTE,
    everyMs: 30 * MINUTE,
    latestMs: 30 * MINUTE,
  };
  // Asked again and again since minute 100, saved at minute 90.
  const times = {
    activeAt: 128 * MINUTE,
    ranAt: 90 * MINUTE,
    triedAt: 90 * MINUTE,
    unsavedAt: 100 * MINUTE,
  };
  expect(dueAt(times, thirty)).toBe(130 * MINUTE);
  expect(latestAt(times, thirty)).toBe(130 * MINUTE);
  // A try that found no place at minute 130 is repeated after the same time,
  // also when something was asked since.
  const tried = { ...times, triedAt: 130 * MINUTE, activeAt: 131 * MINUTE };
  expect(latestAt(tried, thirty)).toBe(160 * MINUTE);
  expect(dueAt({ ...tried, activeAt: 158 * MINUTE }, thirty)).toBe(
    160 * MINUTE,
  );
  // Nothing asked since the run: nothing is late.
  expect(latestAt({ ...times, unsavedAt: 0 }, thirty)).toBe(
    Number.POSITIVE_INFINITY,
  );
});
