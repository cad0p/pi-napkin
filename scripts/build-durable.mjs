// Builds the plugin folder a slice lays for Pi Roam, with the one file bb's durable half loads too (distill.js):
// neither host can resolve this package's folders where a slice lays them.
//
//   node scripts/build-durable.mjs [folder] [version]     default dist/pc-distill and the release's version
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { releaseVersion } from "./release-version.mjs";

const folder = process.argv[2] ?? "dist/pc-distill";
const version = process.argv[3] ?? releaseVersion();
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
await build({
  entryPoints: ["durable/distill-bundle.ts"],
  outfile: join(folder, "distill.js"),
  bundle: true,
  platform: "neutral",
  format: "esm",
  target: "es2023",
  charset: "utf8",
  external: ["node:*"],
  loader: { ".md": "text" },
  banner: {
    js: "// GENERATED: cad0p/pi-napkin scripts/build-durable.mjs, from durable/distill.ts. Do not edit.",
  },
});
for (const file of [
  "plugin.ts",
  "contract.ts",
  "began.ts",
  "asks.ts",
  "typed.ts",
  "worker.ts",
  "server.ts",
  "web.tsx",
  "readable.ts",
  "commands.tsx",
  "web.module.css",
])
  copyFileSync(join("roam/distill", file), join(folder, file));
// bb's half: pc-agentd loads durable/index.ts of the same folder.
mkdirSync(join(folder, "durable"));
copyFileSync("bb/distill/index.ts", join(folder, "durable/index.ts"));
// What the plugins here share is laid into each: a plugin's folder stands alone on a slice.
copyFileSync("roam/docs-address.ts", join(folder, "docs-address.ts"));
// Not for this plugin itself: the plugin that keeps the waiting change (asks.ts) works with them.
for (const file of ["waiting.ts", "note-store.ts"])
  copyFileSync(join("shared/distill", file), join(folder, file));
const json = (file, value) =>
  writeFileSync(join(folder, file), `${JSON.stringify(value, null, 2)}\n`);
json("plugin.json", {
  ...JSON.parse(readFileSync("roam/distill/plugin.json", "utf8")),
  version,
});
json("package.json", {
  name: "pc-distill",
  version,
  private: true,
  type: "module",
  peerDependencies: { "@earendil-works/pi-roam": "^1.11.0" },
});
console.log(`built ${folder}`);
