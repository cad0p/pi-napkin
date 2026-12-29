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

function nestedVaultAt(dir: string): string {
  fs.mkdirSync(path.join(dir, ".obsidian", NAPKIN_MARKER), { recursive: true });
  // Two levels up from .obsidian/.napkin: the vault's content is the folder itself.
  fs.writeFileSync(
    path.join(dir, ".obsidian", NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: "../.." } }),
  );
  return dir;
}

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
  // One word for a name; a place is a path, never "wherever this session runs".
  expect(autoVaultSetting({ name: "my notes", place: "." })).toEqual(defaults);
  expect(autoVaultSetting({ place: "notes" })).toEqual(defaults);
  expect(autoVaultSetting({ name: "-kb" })).toEqual(defaults);
  expect(autoVaultSetting(setting)).toEqual(setting);
  expect(autoVaultSetting({ place: "~/personal/github" })).toEqual({
    name: DEFAULT_VAULT_NAME,
    place: "~/personal/github",
  });
  expect(autoVaultSetting({ place: path.join(home, "own") })).toEqual({
    name: DEFAULT_VAULT_NAME,
    place: path.join(home, "own"),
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

test("a vault already in the place wins — and answers from anywhere afterwards, like one it made", () => {
  const place = path.join(home, "personal", "github");
  const real = vaultAt(path.join(place, "Goldmine"));
  expect(makeVault(setting)?.contentPath).toBe(real);
  expect(fs.existsSync(path.join(place, DEFAULT_VAULT_NAME))).toBe(false);
  // The vault that was already there was nobody's default: it is now.
  expect(findVault(os.tmpdir()).contentPath).toBe(real);

  vaultAt(path.join(place, "Other"));
  expect(makeVault(setting)).toBeNull();
});

test("a vault in the nested layout is used, and no default is written for it — napkin reads that line only for the ordinary one", () => {
  const place = path.join(home, "personal", "github");
  const nested = nestedVaultAt(path.join(place, "Notes"));
  expect(makeVault(setting)?.contentPath).toBe(nested);
  expect(
    fs.existsSync(path.join(home, ".config", "napkin", "config.json")),
  ).toBe(false);
});

test("a folder that is not a vault is never written into, and the session is told why", () => {
  const other = fs.mkdtempSync(
    path.join(os.tmpdir(), "napkin-auto-vault-other-"),
  );
  const taken = path.join(other, DEFAULT_VAULT_NAME);
  fs.mkdirSync(taken, { recursive: true });
  fs.writeFileSync(path.join(taken, "mine.md"), "# mine\n");
  const said: string[] = [];
  const before = console.error;
  console.error = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    expect(makeVault({ name: DEFAULT_VAULT_NAME, place: other })).toBeNull();
  } finally {
    console.error = before;
  }
  expect(fs.existsSync(path.join(taken, NAPKIN_MARKER))).toBe(false);
  expect(said.join("\n")).toContain(taken);
  fs.rmSync(other, { recursive: true, force: true });
});

test("two vaults beside each other leave nothing, and never a vault inside a vault", () => {
  const place = path.join(home, "personal", "github");
  const real = vaultAt(path.join(place, "Goldmine"));
  vaultAt(path.join(place, "Other"));
  expect(makeVault(setting)).toBeNull();

  // Inside an existing vault: nothing, in either layout, also when the place is a
  // symlink to a folder inside one.
  expect(
    makeVault({ name: "inner", place: path.join(real, "notes") }),
  ).toBeNull();
  const link = path.join(home, "through-a-link");
  fs.symlinkSync(real, link);
  expect(
    makeVault({ name: "inner", place: path.join(link, "notes") }),
  ).toBeNull();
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
  // Renaming is the person's move plus the default's line: the config file by
  // name, the estimate of what a bare mv breaks, and the off-switch that keeps
  // the rest of the package on in either install shape.
  expect(hint).toContain("~/.config/napkin/config.json");
  expect(hint).toContain("vault");
  expect(hint).toContain("extensions/distill/*.ts");
  expect(hint).toContain("skills/**");

  expect(
    nameHint({ ...made, contentPath: path.join(home, "Notes") }),
  ).toBeNull();

  fs.writeFileSync(path.join(made.configPath, KEEP_NAME_MARKER), "");
  expect(nameHint(made)).toBeNull();
});
