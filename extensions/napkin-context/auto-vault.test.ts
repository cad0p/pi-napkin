/**
 * A machine that was told to make its own vault makes exactly one, and says
 * exactly one sentence about its name (auto-vault.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findVault, NAPKIN_MARKER } from "@cad0p/napkin/vault";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  autoVaultSetting,
  DEFAULT_VAULT_NAME,
  KEEP_NAME_MARKER,
  makeVault,
  nameHint,
} from "./auto-vault";

let home: string;
let saved: { HOME?: string; XDG_CONFIG_HOME?: string };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "napkin-auto-vault-"));
  saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, ".config");
});

afterEach(() => {
  for (const key of ["HOME", "XDG_CONFIG_HOME"] as const) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const setting = { name: DEFAULT_VAULT_NAME, place: "~/personal/github" };

test("the setting is off unless it is a name a folder and an address can hold", () => {
  expect(autoVaultSetting(undefined)).toBeNull();
  expect(autoVaultSetting({})).toBeNull();
  expect(autoVaultSetting({ name: "kb" })).toBeNull();
  expect(autoVaultSetting({ name: "", place: "~" })).toBeNull();
  expect(autoVaultSetting({ name: "../kb", place: "~" })).toBeNull();
  expect(autoVaultSetting({ name: " kb", place: "~" })).toBeNull();
  expect(
    autoVaultSetting({ name: `k${String.fromCharCode(7)}b`, place: "~" }),
  ).toBeNull();
  expect(autoVaultSetting(setting)).toEqual(setting);
});

test("nothing is made until the setting names it, and then napkin's own scaffolder makes it once", () => {
  const vaultPath = path.join(home, "personal", "github", DEFAULT_VAULT_NAME);
  const made = makeVault(setting);
  expect(made?.contentPath).toBe(vaultPath);
  expect(
    fs.existsSync(path.join(vaultPath, NAPKIN_MARKER, "config.json")),
  ).toBe(true);
  expect(fs.existsSync(path.join(vaultPath, "NAPKIN.md"))).toBe(true);
  // It resolves from anywhere afterwards: the first vault is the default.
  expect(findVault(os.tmpdir()).contentPath).toBe(vaultPath);
  // A second session finds it and writes nothing new.
  const page = fs.readFileSync(path.join(vaultPath, "NAPKIN.md"), "utf-8");
  expect(makeVault(setting)?.contentPath).toBe(vaultPath);
  expect(fs.readFileSync(path.join(vaultPath, "NAPKIN.md"), "utf-8")).toBe(
    page,
  );
});

test("a vault already in the place wins, two are left alone, and a folder that is not a vault is never written into", () => {
  const place = path.join(home, "personal", "github");
  const real = path.join(place, "Goldmine");
  fs.mkdirSync(path.join(real, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(real, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  expect(makeVault(setting)?.contentPath).toBe(real);
  expect(fs.existsSync(path.join(place, DEFAULT_VAULT_NAME))).toBe(false);

  const second = path.join(place, "Other");
  fs.mkdirSync(path.join(second, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(second, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  expect(makeVault(setting)).toBeNull();

  const other = fs.mkdtempSync(
    path.join(os.tmpdir(), "napkin-auto-vault-other-"),
  );
  const taken = path.join(other, DEFAULT_VAULT_NAME);
  fs.mkdirSync(taken, { recursive: true });
  fs.writeFileSync(path.join(taken, "mine.md"), "# mine\n");
  expect(makeVault({ name: DEFAULT_VAULT_NAME, place: other })).toBeNull();
  expect(fs.existsSync(path.join(taken, NAPKIN_MARKER))).toBe(false);
  fs.rmSync(other, { recursive: true, force: true });
});

test("the sentence asks for a name only while the vault is still called kb, and a no ends it", () => {
  const made = makeVault(setting);
  expect(made).not.toBeNull();
  if (made === null) return;
  const hint = nameHint(made);
  expect(hint).toContain(DEFAULT_VAULT_NAME);
  expect(hint).toContain("no spaces");
  expect(
    nameHint({ ...made, contentPath: path.join(home, "Notes") }),
  ).toBeNull();

  fs.writeFileSync(path.join(made.configPath, KEEP_NAME_MARKER), "");
  expect(nameHint(made)).toBeNull();
});
