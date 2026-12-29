// For esbuild, where napkin-context runs in plain node: pi's own two packages are not there, and what the extension takes
// from them only draws in pi's terminal, which nothing calls in that process. So they are replaced by empty ones; a new
// import from them that isn't listed fails the build.
export const noTerminal = {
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
};
