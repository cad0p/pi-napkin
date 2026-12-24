/** A note's address in Docs, for every plugin here: the same piercloud, the docs name instead of the app's. */
export function docsAddress(host: string, path: string): string | undefined {
  const at = host.indexOf(".");
  if (at < 0 || !/\.piercloud\.net$/.test(host)) return undefined;
  return (
    "https://docs" +
    host.slice(at) +
    "/" +
    path.replace(/\.md$/, "").split("/").map(encodeURIComponent).join("/")
  );
}
