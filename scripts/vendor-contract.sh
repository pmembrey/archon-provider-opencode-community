#!/bin/sh
set -eu
# The protocol package is maintained in the Archon monorepo and has no npm release.
ref=fdc50f6b22095cf4234b51474e55661910cfc1e4
upstream=${1:?Usage: scripts/vendor-contract.sh /path/to/Archon}
dest=$(cd "$(dirname "$0")/../vendor" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
timestamp=$(git -C "$upstream" show -s --format=%ct "$ref") || {
    echo "Fetch Archon commit $ref into $upstream and retry." >&2
    exit 1
}
git -C "$upstream" -c tar.umask=0002 archive --mtime="@$timestamp" --prefix=package/ "$ref:packages/provider-contract" > "$tmp/contract.tar"
version=$(tar -xOf "$tmp/contract.tar" package/package.json | bun -p '(await Bun.stdin.json()).version')
archive="archon-provider-contract-$version.tgz"
dependency=$(cd "$dest/.." && bun -p 'require("./package.json").dependencies["@archon/provider-contract"]')
if [ "$dependency" != "file:vendor/$archive" ]; then
    echo "Pinned Archon commit $ref provides $archive but package.json declares $dependency." >&2
    exit 1
fi
gzip -n -c "$tmp/contract.tar" > "$tmp/contract.tgz"
git -C "$upstream" show "$ref:LICENSE" > "$tmp/LICENSE"
mv "$tmp/contract.tgz" "$dest/$archive"
mv "$tmp/LICENSE" "$dest/ARCHON-LICENSE"
