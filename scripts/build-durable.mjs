// Builds the plugin folders a slice lays for Pi Roam: distill, with the one file bb's durable half loads too
// (distill.js), and the notes in Docs. Neither host can resolve this package's folders where a slice lays them.
//
//   node scripts/build-durable.mjs [distill folder] [docs-view folder]     default dist/pc-distill dist/pc-docs-view
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const [folder = "dist/pc-distill", view = "dist/pc-docs-view"] =
  process.argv.slice(2);
const { version } = JSON.parse(readFileSync("package.json", "utf8"));

/** Lays plugin `name` in `to`: its files, what the plugins here share (a folder stands alone on a slice), its names. */
function lay(name, from, to, files) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const file of files) copyFileSync(join(from, file), join(to, file));
  // Named for its plugin: pc-tenant refuses the same bytes at two paths.
  writeFileSync(
    join(to, "docs-address.ts"),
    `// GENERATED for ${name}: cad0p/pi-napkin roam/docs-address.ts. Do not edit.\n${readFileSync("roam/docs-address.ts", "utf8")}`,
  );
  const json = (file, value) =>
    writeFileSync(join(to, file), `${JSON.stringify(value, null, 2)}\n`);
  json("plugin.json", {
    ...JSON.parse(readFileSync(join(from, "plugin.json"), "utf8")),
    version,
  });
  json("package.json", {
    name,
    version,
    private: true,
    type: "module",
    peerDependencies: { "@earendil-works/pi-roam": "^1.11.0" },
  });
  console.log(`built ${to}`);
}

lay("pc-distill", "roam/distill", folder, [
  "plugin.ts",
  "contract.ts",
  "worker.ts",
  "web.tsx",
  "commands.tsx",
  "web.module.css",
]);
lay("pc-docs-view", "roam/docs-view", view, [
  "plugin.ts",
  "server.ts",
  "web.tsx",
  "web.module.css",
]);
await build({
  entryPoints: ["durable/distill-bundle.ts"],
  outfile: join(folder, "distill.js"),
  bundle: true,
  platform: "neutral",
  format: "esm",
  target: "es2023",
  charset: "utf8",
  loader: { ".md": "text" },
  banner: {
    js: "// GENERATED: cad0p/pi-napkin scripts/build-durable.mjs, from durable/distill.ts. Do not edit.",
  },
});
