#!/bin/sh
set -eu
# The protocol package is maintained in the Archon monorepo and has no npm release.
ref=fdc50f6b22095cf4234b51474e55661910cfc1e4
upstream=${1:?Usage: scripts/vendor-contract.sh /path/to/Archon}
dest=$(cd "$(dirname "$0")/../vendor" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
timestamp=$(git -C "$upstream" show -s --format=%cI "$ref")
git -C "$upstream" archive --mtime="$timestamp" --prefix=package/ "$ref:packages/provider-contract" > "$tmp/contract.tar"
gzip -n -c "$tmp/contract.tar" > "$dest/archon-provider-contract-0.17.1.tgz"
git -C "$upstream" show "$ref:LICENSE" > "$dest/ARCHON-LICENSE"
