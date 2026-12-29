/**
 * A machine with no vault makes one, called kb, and says one sentence about its
 * name until somebody names it (auto-vault.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findVault, NAPKIN_MARKER } from "@cad0p/napkin/vault";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  autoVaultSetting,
  DEFAULT_PLACE,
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

function vaultAt(dir: string): string {
  fs.mkdirSync(path.join(dir, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(dir, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  return dir;
}

test("on by default, and a setting only says another place or name — a bad field keeps its default", () => {
  const defaults = { name: DEFAULT_VAULT_NAME, place: DEFAULT_PLACE };
  expect(autoVaultSetting(undefined)).toEqual(defaults);
  expect(autoVaultSetting({})).toEqual(defaults);
  expect(autoVaultSetting({ name: "", place: "" })).toEqual(defaults);
  expect(autoVaultSetting({ name: "../kb", place: "~bob/notes" })).toEqual(
    defaults,
  );
  expect(
    autoVaultSetting({ name: `k${String.fromCharCode(7)}b`, place: 12 }),
  ).toEqual(defaults);
  expect(autoVaultSetting(setting)).toEqual(setting);
  expect(autoVaultSetting({ place: "~/personal/github" })).toEqual({
    name: DEFAULT_VAULT_NAME,
    place: "~/personal/github",
  });
});

test("it makes ~/kb once, with napkin's scaffolder, and sets it as the machine's default", () => {
  const vaultPath = path.join(home, DEFAULT_VAULT_NAME);
  const made = makeVault(autoVaultSetting(undefined));
  expect(made?.contentPath).toBe(vaultPath);
  expect(
    fs.existsSync(path.join(vaultPath, NAPKIN_MARKER, "config.json")),
  ).toBe(true);
  // It resolves from anywhere afterwards.
  expect(findVault(os.tmpdir()).contentPath).toBe(vaultPath);
  // A second session finds it and writes nothing.
  const before = fs.readFileSync(
    path.join(vaultPath, NAPKIN_MARKER, "config.json"),
    "utf-8",
  );
  expect(makeVault(autoVaultSetting(undefined))?.contentPath).toBe(vaultPath);
  expect(
    fs.readFileSync(
      path.join(vaultPath, NAPKIN_MARKER, "config.json"),
      "utf-8",
    ),
  ).toBe(before);
});

test("a vault already in the place wins, two leave nothing, an existing folder is never written into, and never a vault inside a vault", () => {
  const place = path.join(home, "personal", "github");
  const real = vaultAt(path.join(place, "Goldmine"));
  expect(makeVault(setting)?.contentPath).toBe(real);
  expect(fs.existsSync(path.join(place, DEFAULT_VAULT_NAME))).toBe(false);

  vaultAt(path.join(place, "Other"));
  expect(makeVault(setting)).toBeNull();

  const other = fs.mkdtempSync(
    path.join(os.tmpdir(), "napkin-auto-vault-other-"),
  );
  const taken = path.join(other, DEFAULT_VAULT_NAME);
  fs.mkdirSync(taken, { recursive: true });
  fs.writeFileSync(path.join(taken, "mine.md"), "# mine\n");
  expect(makeVault({ name: DEFAULT_VAULT_NAME, place: other })).toBeNull();
  expect(fs.existsSync(path.join(taken, NAPKIN_MARKER))).toBe(false);

  // Inside an existing vault: nothing, in either layout.
  expect(
    makeVault({ name: "inner", place: path.join(real, "notes") }),
  ).toBeNull();
  fs.rmSync(other, { recursive: true, force: true });
});

test("the sentence asks for a name only while the vault is still kb, and a no ends it", () => {
  const made = makeVault(setting);
  expect(made).not.toBeNull();
  if (made === null) return;
  const hint = nameHint(made);
  expect(hint).toContain(DEFAULT_VAULT_NAME);
  expect(hint).toContain("no spaces");
  expect(hint).toContain(KEEP_NAME_MARKER);
  expect(hint).toContain(".pi/settings.json");

  expect(
    nameHint({ ...made, contentPath: path.join(home, "Notes") }),
  ).toBeNull();

  fs.writeFileSync(path.join(made.configPath, KEEP_NAME_MARKER), "");
  expect(nameHint(made)).toBeNull();
});
