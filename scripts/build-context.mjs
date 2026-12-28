// Builds the plugin folder a slice lays for Pi Roam and bb: one context.js, an adapter for each.
// Run scripts/build-helper.mjs first: the tools' declarations are asked of the extension itself.
//
//   node scripts/build-context.mjs [folder] [version]     default dist/pc-napkin and the release's version
import { execFileSync } from "node:child_process";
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

const folder = process.argv[2] ?? "dist/pc-napkin";
const version = process.argv[3] ?? releaseVersion();
const { tools } = JSON.parse(
  execFileSync(
    process.execPath,
    ["extensions/napkin-context/context-tool.mjs", '{"op":"tools"}'],
    { encoding: "utf8" },
  ),
);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
await build({
  entryPoints: ["durable/context-bundle.ts"],
  outfile: join(folder, "context.js"),
  bundle: true,
  platform: "neutral",
  format: "esm",
  target: "es2023",
  charset: "utf8",
  define: { NAPKIN_TOOLS: JSON.stringify(tools) },
  banner: {
    js: "// GENERATED: cad0p/pi-napkin scripts/build-context.mjs, from durable/context.ts. Do not edit.",
  },
});
for (const file of ["plugin.ts", "worker.ts", "web.tsx", "web.module.css"])
  copyFileSync(join("roam/context", file), join(folder, file));
mkdirSync(join(folder, "durable"));
copyFileSync("bb/context/index.ts", join(folder, "durable/index.ts"));
const json = (file, value) =>
  writeFileSync(join(folder, file), `${JSON.stringify(value, null, 2)}\n`);
json("plugin.json", {
  ...JSON.parse(readFileSync("roam/context/plugin.json", "utf8")),
  version,
});
json("package.json", {
  name: "pc-napkin",
  version,
  private: true,
  type: "module",
  peerDependencies: { "@earendil-works/pi-roam": "^1.11.0" },
});
console.log(`built ${folder}`);
