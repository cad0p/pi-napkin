#!/usr/bin/env bash
# Pack pi-napkin's piercloud halves (pc.json, durable/, bb/) as the one
# archive a piercloud slice pins: pi-napkin-<tag>-pc.tar.gz plus its
# .sha256, built from a tag so both halves ship with the npm release's tag.
# Reproducible: sorted names, root-owned, the tag's commit time, gzip -n.
#
#   scripts/pc-pack.sh <tag> [outdir]     e.g. v0.7.3-20261214.1
set -euo pipefail
tag="${1:?usage: pc-pack.sh <tag> [outdir]}"
out="${2:-.}"
repo="$(git rev-parse --show-toplevel)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git -C "$repo" archive "$tag" pc.json durable bb | tar -x -C "$work"
when="$(git -C "$repo" log -1 --format=%ct "$tag")"
name="pi-napkin-${tag#v}-pc.tar.gz"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$when" \
  -C "$work" -cf - pc.json durable bb | gzip -n -9 >"$out/$name"
(cd "$out" && sha256sum "$name" >"$name.sha256")
cat "$out/$name.sha256"
