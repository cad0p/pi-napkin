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
 * `@cad0p/napkin` stays external ON PURPOSE: it is a real runtime
 * dependency of this package, resolvable from the installed package tree,
 * and bundling it would freeze whatever version the lockfile happened to
 * hold.
 *
 * `@earendil-works/pi-coding-agent` is external as a TRIPWIRE. The helper
 * must not import pi's SessionManager at all: pi installs extensions with
 * peer resolution disabled (`--legacy-peer-deps`), so the peer is NOT
 * resolvable from the installed package, and a static import kills the
 * helper at module load — before any forensic code runs (review round-1
 * PoC). Keeping the specifier external means such an import shows up
 * verbatim in this bundle instead of being silently inlined, and CI greps
 * the built bundle for it (see .github/workflows/ci.yml).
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

/**
 * `extensions/napkin-context/context-tool.mjs`: the napkin-context extension
 * for one call in plain node (see context-tool.ts). It sits beside the
 * sources for the same reason: overview-child.mjs is found there.
 *
 * pi's own two packages are not resolvable here either (see above), and what
 * the extension takes from them only draws in pi's terminal, which nothing
 * calls in this process. So they are replaced by empty ones; a new import from
 * them that isn't listed fails this build.
 */
await build({
  entryPoints: ["extensions/napkin-context/context-tool-main.ts"],
  outfile: "extensions/napkin-context/context-tool.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["@cad0p/napkin", "@cad0p/napkin/*"],
  plugins: [
    {
      name: "no-terminal",
      setup(built) {
        built.onResolve({ filter: /^@earendil-works\/pi-/ }, ({ path }) => ({
          path,
          namespace: "no-terminal",
        }));
        built.onLoad({ filter: /.*/, namespace: "no-terminal" }, () => ({
          contents:
            "export const keyHint = () => ''; export class Text {} export class Markdown {}",
        }));
      },
    },
  ],
  banner: {
    js: "// GENERATED FILE — built by scripts/build-helper.mjs from extensions/napkin-context/context-tool-main.ts. Do not edit.",
  },
});
console.log("built extensions/napkin-context/context-tool.mjs");
