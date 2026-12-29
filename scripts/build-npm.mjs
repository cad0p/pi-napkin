// Puts what bb and Pi Roam load into the npm package, so its version is the only one anybody pins:
//   dist/pc/napkin      pc.json with its bb page and its durable half (what scripts/pc-pack.sh packs)
//   dist/pc/pc-napkin   the plugin folders for Pi Roam and bb
//   dist/pc/pc-distill
//   dist/pi-roam        the two plugins an ordinary Pi Roam installs, made from those (scripts/build-roam.mjs)
// npm runs it before it packs. The version is package.json's: the publish job writes the release's there first.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const half = "dist/pc/napkin";
rmSync("dist/pc", { recursive: true, force: true });
mkdirSync(half, { recursive: true });
cpSync("bb", `${half}/bb`, { recursive: true });
cpSync("durable/index.js", `${half}/durable/index.js`);
const manifest = JSON.parse(readFileSync("pc.json", "utf8"));
writeFileSync(
  `${half}/pc.json`,
  `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
);
for (const [script, folder] of [
  ["build-helper.mjs"],
  ["build-context.mjs", "dist/pc/pc-napkin"],
  ["build-durable.mjs", "dist/pc/pc-distill"],
  ["build-roam.mjs"],
])
  execFileSync(
    process.execPath,
    [`scripts/${script}`, ...(folder ? [folder, version] : [])],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
