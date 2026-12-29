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
  MACHINE_MADE_MARKER,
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

test("the sentence belongs to a vault this machine made, only while its name is still kb, and a no ends it", () => {
  // A vault a person made and called kb on purpose carries no marker: silence,
  // in every session, for every vault that existed before this file did.
  const handMade = path.join(home, "kb");
  fs.mkdirSync(path.join(handMade, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(handMade, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  expect(nameHint(findVault(handMade))).toBeNull();

  const made = makeVault(setting);
  expect(made).not.toBeNull();
  if (made === null) return;
  expect(fs.existsSync(path.join(made.configPath, MACHINE_MADE_MARKER))).toBe(
    true,
  );
  const hint = nameHint(made);
  expect(hint).toContain(DEFAULT_VAULT_NAME);
  expect(hint).toContain("no spaces");
  expect(hint).toContain(MACHINE_MADE_MARKER);

  // Renamed, with the marker still there by accident: the question stops
  // anyway. A rename done properly deletes the marker.
  expect(
    nameHint({ ...made, contentPath: path.join(home, "Notes") }),
  ).toBeNull();

  // A no: the person would rather keep kb, so the file goes.
  fs.rmSync(path.join(made.configPath, MACHINE_MADE_MARKER));
  expect(nameHint(made)).toBeNull();
});
