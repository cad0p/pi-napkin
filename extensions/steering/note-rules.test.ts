import { describe, expect, test } from "vitest";
import {
  isAgentFile,
  opsProblems,
  secretProblem,
  secretsIn,
  titleHoldsSecret,
} from "./note-rules.ts";

// Every value here is made up.
const KEY = "ghp_" + "a1B2".repeat(6);

describe("secretsIn", () => {
  test("a key by its shape, a password by its name", () => {
    for (const text of [
      "use " + KEY,
      "The wifi password is Zebra-lamp-42.",
      "password: \u0060hunter22x\u0060",
      "la password è Zebra-lamp-42",
      "Password for the router: Zebra-lamp-42",
      "- **Password:** \u0060hunter22x\u0060",
    ])
      expect(secretsIn(text), text).toHaveLength(1);
  });

  test("a long odd line does not hold up the session", () => {
    const start = performance.now();
    for (const text of [
      "token" + "*_".repeat(8000),
      "password: a1b2c3" + ".)".repeat(8000),
      "secret" + " ".repeat(16000),
    ])
      secretsIn(text);
    // Unbounded repeats took most of a second for each of these.
    expect(performance.now() - start).toBeLessThan(250);
  });

  test("what a note about code or places says is none", () => {
    for (const text of [
      "The wifi password is on the fridge.",
      "The token is in GITHUB_TOKEN_2",
      "secret: ~/keys/a1",
      "The token was 2026-12-24",
      "password: <your password 1>",
      "token: getToken(1)",
      "the secret is at 03:59Z",
      "the token was 0.14.0",
      "token = secrets.a1.b2",
      "password: https://vault.example/x1",
      "GET /login?token=ABCSECRET1",
      "each secret is base64",
      "cancelWait(token: UInt64)",
      "the pin is d534a16b",
      "Scheduled pwd report (id: a1b2c3d4)",
      "a PKCS#8 PEM (-----BEGIN PRIVATE KEY-----)",
    ])
      expect(secretsIn(text), text).toEqual([]);
  });
});

test("secretProblem names the line, not the value, and only what is new", () => {
  const text = "one\ntwo\npassword: hunter22x";
  expect(secretProblem(text)).toMatch(/^line 3 /);
  expect(secretProblem(text)).not.toMatch(/hunter/);
  expect(secretProblem(text, "password: hunter22x")).toBeUndefined();
});

test("isAgentFile", () => {
  for (const path of ["AGENTS.md", "x/NAPKIN.md", "a/b/claude.md"])
    expect(isAgentFile(path), path).toBe(true);
  for (const path of ["x/README.md", "MY-AGENTS.md", "AGENTS.md/a.md"])
    expect(isAgentFile(path), path).toBe(false);
});

test("titleHoldsSecret: a secret's name and a made-up word, in any order", () => {
  for (const title of [
    "wifi password hunter22x",
    "wifi: hunter22x",
    "wifi:hunter22x",
    "wifi=hunter22x",
    "home wifi hunter22x",
    "password for the router hunter22x",
    "password for the router in the hall upstairs: hunter22x",
    "new wifi password (hunter22x)",
    "hunter22x is the new Wi-Fi password",
    "router password -> hunter22x",
    "la password del wifi hunter22x",
    "passcode of the safe 88b12c",
    "notes about " + KEY,
  ])
    expect(titleHoldsSecret(title), title).toBe(true);
  for (const title of [
    "password manager decision",
    "wifi password moved to Bitwarden",
    "home wifi: new router, 5 GHz off",
    "token budget of 200k for PR #6246",
    "secret scan fixed in 1b04971a",
    "API key rotation on 2026-12-24 at 10:30",
    "token refresh in pi 0.14.0",
    "secrets moved to ~/keys/a1b2",
    "hunter22x, the new cat",
    "10:15A-11:20A quiet, Wi-Fi stable",
  ])
    expect(titleHoldsSecret(title), title).toBe(false);
});

describe("opsProblems", () => {
  const of = (op: object, summary?: string) =>
    opsProblems({ version: 1, summary, ops: [op] });

  test("a secret in any text of an op, and never its value in the answer", () => {
    for (const op of [
      { op: "append", path: "a.md", text: "x " + KEY },
      { op: "create", path: "a.md", frontmatter: { key: KEY }, body: "x" },
      { op: "create", path: "a.md", frontmatter: { password: "hunter22x" } },
      { op: "replace", path: "a.md", old: "x", new: KEY },
    ]) {
      expect(of(op)).toHaveLength(1);
      expect(of(op).join()).not.toMatch(/ghp_|hunter/);
    }
    expect(of({ op: "daily", text: "x" }, KEY)).toHaveLength(1);
  });

  test("a summary with a value beside the word password, however short", () => {
    const op = { op: "daily", text: "x" };
    const [why] = of(op, "wifi password hunter22x and the router");
    expect(why).toMatch(/^summary: /);
    expect(why).not.toContain("hunter");
    expect(of(op, "the wifi password is in Bitwarden, PR 6246")).toEqual([]);
  });

  test("a new note's file name with a password in it", () => {
    const made = (path: string) => of({ op: "create", path, body: "x" });
    for (const path of [
      "home/wifi-password-hunter22x.md",
      "home/wi-fi_hunter22x.md",
    ]) {
      expect(made(path), path).toHaveLength(1);
      expect(made(path).join()).not.toContain("hunter");
    }
    for (const path of [
      "home/2026-12-24-wifi-password-moved.md",
      "home/2026-12-24-issue123-token-trim.md",
    ])
      expect(made(path), path).toEqual([]);
    expect(
      of({ op: "append", path: "home/wifi-hunter22x.md", text: "x" }),
    ).toEqual([]);
  });

  test("taking one out is fine", () => {
    expect(
      of({ op: "replace", path: "a.md", old: KEY, new: "in Bitwarden" }),
    ).toEqual([]);
  });

  test("a file agents obey", () => {
    for (const path of ["NAPKIN.md", "AGENTS.md", "./NAPKIN.md", "x/NAPKIN.md"])
      expect(of({ op: "append", path, text: "x" }), path).toHaveLength(
        path === "NAPKIN.md" ? 0 : 1,
      );
    expect(of({ op: "append", path: "x/AGENTS.md", text: "x" })).toHaveLength(
      1,
    );
  });

  test("the daily note of a day that hasn't come", () => {
    const day = (ahead: number) =>
      new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
    for (const op of ["append", "create"]) {
      const made = (path: string) => of({ op, path, text: "x" });
      expect(made(`home/daily/${day(2)}.md`)).toHaveLength(1);
      expect(made(`daily/${day(2)}.md`)).toHaveLength(1);
      expect(made(`home/daily/${day(0)}.md`)).toEqual([]);
      expect(made(`home/daily/${day(-3)}.md`)).toEqual([]);
      expect(made(`home/trips/${day(2)}.md`)).toEqual([]);
    }
    const daily = { op: "daily", namespace: "home", text: "x" };
    expect(of(daily)).toEqual([]);
    expect(of({ ...daily, date: day(0) })).toEqual([]);
    expect(of({ ...daily, date: day(2) })).toHaveLength(1);
  });

  test("anything else is no ops", () => {
    for (const doc of [null, 1, {}, { ops: 1 }])
      expect(opsProblems(doc)).toEqual([]);
  });
});
