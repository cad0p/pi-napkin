// The version a built plugin folder names: the release's own (v0.7.3-20261225.0) in a tree at its tag, so whoever lays the
// folder can compare it with the pinned release. With changes on top it ends in -dirty; anywhere else it is package.json's,
// which names no release.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function releaseVersion() {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  try {
    const tag = execFileSync(
      "git",
      [
        "describe",
        "--tags",
        "--exact-match",
        "--dirty",
        "--match",
        "v[0-9]*.[0-9]*.[0-9]*",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return tag.trim().slice(1);
  } catch {
    return version;
  }
}
