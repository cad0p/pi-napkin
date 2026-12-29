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

  // A second vault beside it does not make the answer ambiguous any more: the machine NAMES one, and
  // that is the one it is (the rule below, for a machine that names none, is unchanged).
  vaultAt(path.join(place, "Other"));
  expect(makeVault(setting)?.contentPath).toBe(real);

  // No name written down and two beside: nothing, and no guess between them.
  fs.rmSync(path.join(home, ".config"), { recursive: true, force: true });
  expect(makeVault(setting)).toBeNull();
  expect(
    fs.existsSync(path.join(home, ".config", "napkin", "config.json")),
  ).toBe(false);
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

test("a vault the machine's own config names is left alone when it is away: nothing made, nothing written, one line", () => {
  // The notes are on a disk that is not mounted: napkin's config still names them, and its resolver
  // answers "no vault" (a stale path counts as unset). Making ~/kb here would put a second vault on
  // the machine AND write the default over the line that says where the person's notes are.
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const away = path.join(home, "mnt", "notes");
  const config = path.join(configDir, "config.json");
  const written = JSON.stringify({ vault: away, theme: "dark" }, null, 2);
  fs.writeFileSync(config, written);
  const said: string[] = [];
  const before = console.error;
  console.error = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    expect(makeVault(autoVaultSetting(undefined))).toBeNull();
    // Also when there is a vault beside the place: the name is written down, so the line is not.
    const place = path.join(home, "personal", "github");
    vaultAt(path.join(place, "Garden"));
    expect(makeVault(setting)).toBeNull();
  } finally {
    console.error = before;
  }
  expect(fs.existsSync(path.join(home, DEFAULT_VAULT_NAME))).toBe(false);
  // Nothing written: the person's line, and every other key, as they were.
  expect(fs.readFileSync(config, "utf-8")).toBe(written);
  expect(said.join("\n")).toContain(away);
  expect(said.join("\n")).toContain("aren't there right now");
});

test("a config that cannot be read is not a machine with no notes: nothing made, nothing written, one line", () => {
  // napkin's own writer starts from {} when the file does not parse and would write over it, taking
  // every other key with it. An unreadable or unparseable config is not an empty one.
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const config = path.join(configDir, "config.json");
  for (const broken of [
    `{"vault": "${path.join(home, "mnt", "notes")}", "theme": "dark",}\n`,
    `\uFEFF{"vault": "${path.join(home, "mnt", "notes")}"}\n`,
    `{"vault": {"root": ".."}}\n`,
  ]) {
    fs.writeFileSync(config, broken);
    const said: string[] = [];
    const before = console.error;
    console.error = (...args: unknown[]) => {
      said.push(args.join(" "));
    };
    try {
      expect(makeVault(autoVaultSetting(undefined))).toBeNull();
    } finally {
      console.error = before;
    }
    expect(fs.readFileSync(config, "utf-8")).toBe(broken);
    expect(fs.existsSync(path.join(home, DEFAULT_VAULT_NAME))).toBe(false);
    expect(said.join("\n")).toContain(config);
  }
});

test("a named vault in the nested layout, there but not one napkin's resolver follows, is still used", () => {
  // The nested vault's marker is .obsidian/.napkin, which napkin's global fallback does not read: it
  // answers "no vault", and a maker that ran would put ~/kb beside a vault that is right there.
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const nested = nestedVaultAt(path.join(home, "Notes"));
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ vault: nested }),
  );
  const made = makeVault(autoVaultSetting(undefined));
  expect(made?.contentPath).toBe(nested);
  expect(fs.existsSync(path.join(home, DEFAULT_VAULT_NAME))).toBe(false);
  // The line napkin owns is left as it is: it can only follow the ordinary layout.
  expect(fs.readFileSync(path.join(configDir, "config.json"), "utf-8")).toBe(
    JSON.stringify({ vault: nested }),
  );
});

test("a link at the vault's name whose target is away is not deleted: nothing made, one line", () => {
  // `~/kb` is a link to notes on a disk that is not mounted. `exists` answers no for it, so the
  // scaffolder used to fail and its error path removed the link — the person's way to their notes.
  const away = path.join(home, "mnt", "notes");
  const link = path.join(home, DEFAULT_VAULT_NAME);
  fs.symlinkSync(away, link);
  const said: string[] = [];
  const before = console.error;
  console.error = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    expect(makeVault(autoVaultSetting(undefined))).toBeNull();
  } finally {
    console.error = before;
  }
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readlinkSync(link)).toBe(away);
  expect(said.join("\n")).toContain(away);
  expect(said.join("\n")).toContain("aren't there right now");
  // A vault beside the link does not get picked as the machine's instead: the link that is away is
  // asked for first, and its notes are not replaced by another folder's.
  vaultAt(path.join(home, "Garden"));
  console.error = () => {};
  try {
    expect(makeVault(autoVaultSetting(undefined))).toBeNull();
  } finally {
    console.error = before;
  }
  expect(fs.existsSync(path.join(home, ".config"))).toBe(false);

  // And once the disk is there, the vault behind the link is the machine's, used as it is: the link
  // is the name, so nothing is made beside it.
  vaultAt(away);
  const used = makeVault(autoVaultSetting(undefined));
  expect(used?.contentPath).toBe(link);
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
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
