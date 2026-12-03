/**
 * Bundles the distill workspace-build helper
 * (`extensions/distill/create-workspace.ts`) into plain ESM at
 * `extensions/distill/create-workspace.mjs`.
 *
 * Why a bundle (issue #173): the helper runs in a detached child process
 * (`node create-workspace.mjs`), where pi's jiti TypeScript loader is not
 * available. Plain node cannot load the extension's TS sources (extensionless
 * relative imports, type syntax), so the helper's module graph is compiled
 * and bundled here at build time.
 *
 * Externals stay external ON PURPOSE: `@earendil-works/pi-coding-agent`
 * (SessionManager) and `@cad0p/napkin` are dependency/peer packages that
 * resolve at runtime from the installed package's own node_modules — the
 * same copies the in-process extension uses, so session-format behavior
 * cannot drift between the fork in pi and the fork in the helper. Bundling
 * them would freeze whatever versions the lockfile happened to hold.
 *
 * Output location is load-bearing: `create-workspace.mjs` sits in the same
 * directory as the TS sources so runtime-resolved sibling files
 * (`distill-prompt.md` via import.meta.url, `scripts/` via scripts-paths)
 * land exactly where the unbundled code expects them.
 */
import { build } from "esbuild";

await build({
  entryPoints: ["extensions/distill/create-workspace.ts"],
  outfile: "extensions/distill/create-workspace.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  sourcemap: false,
  minify: false,
  external: [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-coding-agent/*",
    "@cad0p/napkin",
    "@cad0p/napkin/*",
    "@earendil-works/pi-tui",
    "@earendil-works/pi-tui/*",
  ],
  // Banner keeps the generated file recognizable as build output in
  // reviews and debugging sessions.
  banner: {
    js: "// GENERATED FILE — built by scripts/build-helper.mjs from extensions/distill/create-workspace.ts. Do not edit.",
  },
});
console.log("built extensions/distill/create-workspace.mjs");
