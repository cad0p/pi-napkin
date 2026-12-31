// Builds the two plugins an ordinary Pi Roam installs from npm (package.json, chord.plugins):
//   dist/pi-roam/notes     the agent searches and reads the notes
//   dist/pi-roam/distill   what is worth keeping from a chat goes into them
// They are the folders a piercloud gets (dist/pc, built first by build-npm.mjs) with the few files that differ here:
// what reads and saves the notes comes along, and the copy of a chat is made without another plugin (roam/plain).
//
// NO package.json IN THEM: Pi Roam installs the dependencies of the nearest one, and @cad0p/napkin is this package's.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { noTerminal } from "./no-terminal.mjs";

const notes = "dist/pi-roam/notes";
const distill = "dist/pi-roam/distill";
const BANNER = {
  js: "// GENERATED: cad0p/pi-napkin scripts/build-roam.mjs, from roam/plain. Do not edit.",
};

/** The piercloud's folder without what only a piercloud reads. */
function lay(from, to, readme, description) {
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  for (const one of ["durable", "package.json"])
    rmSync(join(to, one), { recursive: true });
  copyFileSync(readme, join(to, "README.md"));
  const manifest = join(to, "plugin.json");
  const said = JSON.parse(readFileSync(manifest, "utf8"));
  writeFileSync(
    manifest,
    `${JSON.stringify({ ...said, description }, null, 2)}\n`,
  );
}
/** The file a plugin's worker imports. */
const forWorker = (from, to, more = {}) =>
  build({
    entryPoints: [from],
    outfile: to,
    bundle: true,
    platform: "neutral",
    format: "esm",
    target: "es2023",
    charset: "utf8",
    external: ["node:*", "@earendil-works/*"],
    loader: { ".md": "text" },
    banner: BANNER,
    ...more,
  });
/** A program of its own: `contents` is its last lines, over the functions of roam/plain. */
const program = (contents, to) =>
  build({
    stdin: { contents, resolveDir: resolve("roam/plain"), loader: "ts" },
    outfile: to,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["@cad0p/napkin", "@cad0p/napkin/*"],
    plugins: [noTerminal],
    banner: BANNER,
  });

lay(
  "dist/pc/pc-napkin",
  notes,
  "roam/context/README.md",
  "The agent searches and reads the notes folder of the chat it works in.",
);
await program(
  'import { answerHere } from "./notes-tool.ts";\n' +
    "process.stdout.write(JSON.stringify(await answerHere(JSON.parse(process.argv[2] ?? '{}'), process.cwd())) + '\\n');",
  join(notes, "notes-tool.mjs"),
);
copyFileSync(
  "extensions/napkin-context/overview-child.mjs",
  join(notes, "overview-child.mjs"),
);
// The tools' declarations are asked of the extension itself, as in build-context.mjs.
const { tools } = JSON.parse(
  execFileSync(
    process.execPath,
    [join(notes, "notes-tool.mjs"), '{"op":"tools"}'],
    { encoding: "utf8" },
  ),
);
await forWorker("roam/plain/context-bundle.ts", join(notes, "context.js"), {
  define: { NAPKIN_TOOLS: JSON.stringify(tools) },
});

lay(
  "dist/pc/pc-distill",
  distill,
  "roam/distill/README.md",
  "Saves what is worth keeping from a chat into your notes folder. It asks before the first time.",
);
await forWorker("roam/plain/distill-bundle.ts", join(distill, "distill.js"));
await program(
  'import { landing } from "./land.ts";\n' +
    "process.stdout.write(landing(process.argv.slice(2), process.cwd()) + '\\n');",
  join(distill, "land.mjs"),
);
await program(
  'import { ownNoteHere } from "./own-note.ts";\n' +
    "process.stdout.write(JSON.stringify(ownNoteHere(process.cwd())) + '\\n');",
  join(distill, "own-note.mjs"),
);
// The line under an answer opens its commit only where Pi Roam can show one commit.
const names = join(distill, "plugin.ts");
const source = readFileSync(names, "utf8");
const without = source.replace(
  "export const PATCHED = true;",
  "export const PATCHED = false;",
);
if (without === source)
  throw new Error("roam/distill/plugin.ts has no PATCHED line any more");
writeFileSync(names, without);
