import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { failedAccounts } from "./failed-accounts";

const user = { role: "user" };
const answer = { role: "assistant", provider: "one", stopReason: "stop" };
const failed = (provider: string, errorMessage: string) => ({
  role: "assistant",
  provider,
  stopReason: "error",
  errorMessage,
});
const NO_CREDIT = "402 Insufficient credits";

describe("the accounts a distill child asked in vain", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "failed-accounts-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const read = (...messages: object[]) => {
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(
      file,
      [
        '{"type":"session"}',
        "not json",
        ...messages.map((message) =>
          JSON.stringify({ type: "message", message }),
        ),
        "",
      ].join("\n"),
    );
    return failedAccounts(file);
  };

  test("are named in order, each once", () => {
    expect(
      read(
        user,
        failed("one", NO_CREDIT),
        failed("two", NO_CREDIT),
        failed("one", NO_CREDIT),
      ),
    ).toBe("one is out of credit; two is out of credit");
  });

  test("don't include a failure from before the last message or answer", () => {
    expect(read(user, failed("one", NO_CREDIT), user)).toBe("");
    expect(read(user, failed("one", NO_CREDIT), answer)).toBe("");
    expect(read(failed("one", NO_CREDIT), user, failed("two", NO_CREDIT))).toBe(
      "two is out of credit",
    );
  });
});
