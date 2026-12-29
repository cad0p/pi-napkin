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
  pointDefaultAt,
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

test("a rename follows in the machine's default only when the line names that vault, and never overwrites another", () => {
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const config = path.join(configDir, "config.json");
  const old = path.join(home, "personal", "github", "kb");
  const moved = path.join(home, "personal", "github", "mine");

  // Nothing written down: nothing to follow, and nothing created.
  expect(pointDefaultAt(moved, old).moved).toBe(false);
  expect(fs.existsSync(config)).toBe(false);

  // A folder that is not a vault is refused, and a relative path is refused (it would resolve against the process).
  expect(pointDefaultAt(path.join(home, "nope"), old).moved).toBe(false);
  expect(pointDefaultAt("relative", old).moved).toBe(false);

  // The line names this vault: it follows, and the other keys are kept. The moved folder IS a vault by then.
  fs.mkdirSync(path.join(moved, NAPKIN_MARKER), { recursive: true });
  fs.writeFileSync(
    path.join(moved, NAPKIN_MARKER, "config.json"),
    JSON.stringify({ vault: { root: ".." } }),
  );
  const written = JSON.stringify({ vault: old, theme: "dark" }, null, 2);
  fs.writeFileSync(config, `${written}\n`);
  const followed = pointDefaultAt(moved, old);
  expect(followed.moved).toBe(true);
  expect(JSON.parse(fs.readFileSync(config, "utf-8"))).toEqual({
    vault: moved,
    theme: "dark",
  });

  // The line names ANOTHER vault: that is somebody's choice, and a rename changes nothing.
  const other = JSON.stringify({ vault: path.join(home, "elsewhere") });
  fs.writeFileSync(config, other);
  const kept = pointDefaultAt(moved, old);
  expect(kept.moved).toBe(false);
  expect(kept.why).toContain("another folder");
  expect(fs.readFileSync(config, "utf-8")).toBe(other);

  // A config that cannot be read is not rewritten either.
  const broken = '{"vault": "/x",}';
  fs.writeFileSync(config, broken);
  expect(pointDefaultAt(moved, old).moved).toBe(false);
  expect(fs.readFileSync(config, "utf-8")).toBe(broken);
});

test("a vault whose content root is outside its own folder is the vault, and reading it back from the config folder finds it", () => {
  // `vault.root: ../../shared`: the marker sits in one folder and the notes in another. napkin resolves the
  // marker's folder (`.napkin`) back to the same vault; the CONTENT folder would walk up to a different
  // answer (or none), which is why the session reads its tools from the config folder.
  const place = path.join(home, "personal", "github");
  const shared = path.join(home, "shared");
  fs.mkdirSync(shared, { recursive: true });
  const marker = path.join(place, "Mine", NAPKIN_MARKER);
  fs.mkdirSync(marker, { recursive: true });
  fs.writeFileSync(
    path.join(marker, "config.json"),
    JSON.stringify({ vault: { root: "../../../../shared" } }),
  );
  const made = makeVault(setting);
  expect(made?.contentPath).toBe(shared);
  expect(made?.configPath).toBe(marker);
  expect(findVault(marker).contentPath).toBe(shared);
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

  // And once the disk is there and it is the only vault in the home, the vault behind the link is the
  // machine's, used as it is: the link is the name, so nothing is made beside it.
  fs.rmSync(path.join(home, "Garden"), { recursive: true, force: true });
  vaultAt(away);
  const used = makeVault(autoVaultSetting(undefined));
  expect(used?.contentPath).toBe(link);
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
});

test("a config nothing can be resolved from never throws out of the maker: one line, nothing made", () => {
  // "vault": "~" is refused by napkin's own resolver (home is never a vault), and a stray ~/.napkin makes
  // findVault throw; a named nested vault whose config has no "vault.root" is the legacy layout, which it
  // refuses too. Both used to be able to throw out of a session start.
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const config = path.join(configDir, "config.json");
  const said: string[] = [];
  const before = console.error;
  console.error = (...args: unknown[]) => {
    said.push(args.join(" "));
  };
  try {
    fs.mkdirSync(path.join(home, ".napkin"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".napkin", "config.json"),
      JSON.stringify({ vault: { root: ".." } }),
    );
    fs.writeFileSync(config, JSON.stringify({ vault: "~" }));
    expect(makeVault(autoVaultSetting(undefined))).toBeNull();

    fs.rmSync(path.join(home, ".napkin"), { recursive: true, force: true });
    const legacy = path.join(home, "Notes");
    fs.mkdirSync(path.join(legacy, ".obsidian", NAPKIN_MARKER), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(legacy, ".obsidian", NAPKIN_MARKER, "config.json"),
      "{}",
    );
    fs.writeFileSync(config, JSON.stringify({ vault: legacy }));
    expect(makeVault(autoVaultSetting(undefined))).toBeNull();
  } finally {
    console.error = before;
  }
  expect(said.length).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(home, DEFAULT_VAULT_NAME))).toBe(false);
});

test("a config that is itself a link to a disk that is not mounted is somebody's config, not an absent one", () => {
  const configDir = path.join(home, ".config", "napkin");
  fs.mkdirSync(configDir, { recursive: true });
  const away = path.join(home, "mnt", "config.json");
  const config = path.join(configDir, "config.json");
  fs.symlinkSync(away, config);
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
  expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(home, DEFAULT_VAULT_NAME))).toBe(false);
  expect(said.join("\n")).toContain(config);
});

test("a vault at the name itself does not stop two beside it from leaving nothing, and a plain folder there does not hide one", () => {
  // Back to 0.8.0's order: the folder's listing answers first, the taken name second. A ~/kb that is a
  // vault with a second vault beside it is still two — nothing is picked. A plain ~/kb folder beside one
  // vault does not hide that vault.
  vaultAt(path.join(home, DEFAULT_VAULT_NAME));
  const other = vaultAt(path.join(home, "Garden"));
  expect(makeVault(autoVaultSetting(undefined))).toBeNull();
  fs.rmSync(other, { recursive: true, force: true });

  fs.rmSync(path.join(home, DEFAULT_VAULT_NAME), {
    recursive: true,
    force: true,
  });
  fs.mkdirSync(path.join(home, DEFAULT_VAULT_NAME));
  fs.writeFileSync(path.join(home, DEFAULT_VAULT_NAME, "mine.md"), "# mine\n");
  const garden = vaultAt(path.join(home, "Garden"));
  expect(makeVault(autoVaultSetting(undefined))?.contentPath).toBe(garden);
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
