#!/bin/sh
set -eu
# The protocol package is maintained in the Archon monorepo and has no npm release.
ref=f94d0e8e400abdd44dd9cbfdc1fe65e7faf582fc
upstream=${1:?Usage: scripts/vendor-contract.sh /path/to/Archon}
dest=$(cd "$(dirname "$0")/../vendor" && pwd)
tmp=$(mktemp -d)
stage_archive=""
stage_license=""
cleanup() {
    rm -rf "$tmp"
    if [ -n "$stage_archive" ]; then rm -f "$stage_archive"; fi
    if [ -n "$stage_license" ]; then rm -f "$stage_license"; fi
}
trap cleanup EXIT
timestamp=$(git -C "$upstream" show -s --format=%ct "$ref") || {
    echo "Fetch Archon commit $ref into $upstream and retry." >&2
    exit 1
}
git -C "$upstream" -c tar.umask=0002 archive --mtime="@$timestamp" --prefix=package/ "$ref:packages/provider-contract" > "$tmp/contract.tar"

# Read the manifest through a real file and check every extraction step. A
# pipeline here would hide tar's failure and could produce an empty version.
tar -xOf "$tmp/contract.tar" package/package.json > "$tmp/package.json" || {
    echo "vendor-contract: pinned commit $ref has no packages/provider-contract/package.json" >&2
    exit 1
}
[ -s "$tmp/package.json" ] || {
    echo "vendor-contract: extracted package/package.json is empty" >&2
    exit 1
}
version=$(cd "$tmp" && bun -p 'require("./package.json").version') || {
    echo "vendor-contract: could not read the extracted package version" >&2
    exit 1
}
case "$version" in
    ""|undefined|null|*[!0-9A-Za-z.+-]*)
        echo "vendor-contract: extracted package version is not a safe archive component: $version" >&2
        exit 1
        ;;
esac
archive="archon-provider-contract-$version.tgz"
dependency=$(cd "$dest/.." && bun -p 'require("./package.json").dependencies["@archon/provider-contract"]')
if [ "$dependency" != "file:vendor/$archive" ]; then
    echo "Pinned Archon commit $ref provides $archive but package.json declares $dependency." >&2
    exit 1
fi
gzip -n -c "$tmp/contract.tar" > "$tmp/contract.tgz"
git -C "$upstream" show "$ref:LICENSE" > "$tmp/LICENSE"
[ -s "$tmp/contract.tgz" ] && [ -s "$tmp/LICENSE" ] || {
    echo "vendor-contract: refusing to install an empty archive or license" >&2
    exit 1
}

# Stage both files beside their destinations so the final rename never crosses
# a filesystem boundary. Keep the previous pair until both renames succeed.
mkdir -p "$tmp/previous"
had_archive=0
had_license=0
if [ -f "$dest/$archive" ]; then
    cp -p "$dest/$archive" "$tmp/previous/archive"
    had_archive=1
fi
if [ -f "$dest/ARCHON-LICENSE" ]; then
    cp -p "$dest/ARCHON-LICENSE" "$tmp/previous/LICENSE"
    had_license=1
fi
restore() {
    if [ "$had_archive" -eq 1 ]; then
        mv "$tmp/previous/archive" "$dest/$archive" || true
    else
        rm -f "$dest/$archive"
    fi
    if [ "$had_license" -eq 1 ]; then
        mv "$tmp/previous/LICENSE" "$dest/ARCHON-LICENSE" || true
    else
        rm -f "$dest/ARCHON-LICENSE"
    fi
}
stage_archive="$dest/.$archive.tmp.$$"
stage_license="$dest/.ARCHON-LICENSE.tmp.$$"
if ! mv "$tmp/contract.tgz" "$stage_archive" ||
    ! mv "$tmp/LICENSE" "$stage_license"; then
    echo "vendor-contract: could not stage the vendored contract" >&2
    exit 1
fi
# Install the license first. If the second rename is interrupted, the previous
# archive still matches package.json and only the notice is newer.
if ! mv "$stage_license" "$dest/ARCHON-LICENSE" ||
    ! mv "$stage_archive" "$dest/$archive"; then
    restore
    echo "vendor-contract: could not install the vendored contract; restored the previous pair" >&2
    exit 1
fi
stage_archive=""
stage_license=""
