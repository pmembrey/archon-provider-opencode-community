#!/bin/sh
set -eu
# Publishes the release assets for an existing tag. A published release is
# treated as immutable: existing assets are compared first, missing assets are
# uploaded only after every existing asset matches, and a differing asset
# aborts the retry without changing the public release.
#
# Usage: scripts/publish-release.sh <tag> <release-dir>
tag=${1:?Usage: scripts/publish-release.sh <tag> <release-dir>}
release=${2:?Usage: scripts/publish-release.sh <tag> <release-dir>}
gh=${GH_BIN:-gh}

[ -d "$release" ] || {
	echo "publish-release: release directory not found: $release" >&2
	exit 1
}
has_assets=0
for candidate in "$release"/*; do
	if [ -f "$candidate" ]; then
		has_assets=1
		break
	fi
done
if [ "$has_assets" -eq 0 ]; then
	echo "publish-release: no assets in $release" >&2
	exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if ! "$gh" release view "$tag" >/dev/null 2>&1; then
	# --verify-tag refuses to create the tag from a branch.
	"$gh" release create "$tag" "$release"/* --verify-tag --generate-notes --title "$tag"
	exit 0
fi

if [ "$("$gh" release view "$tag" --json isDraft --jq '.isDraft')" = "true" ]; then
	# Draft assets are private, so replacing them cannot break an install.
	"$gh" release upload "$tag" "$release"/* --clobber
	"$gh" release edit "$tag" --draft=false
	exit 0
fi

# Compare every existing asset before uploading anything. In particular, a
# missing binary must not be uploaded when an existing checksums.txt differs:
# that would leave a public binary the installer rejects.
"$gh" release view "$tag" --json assets --jq '.assets[].name' > "$tmp/existing.txt"
mkdir -p "$tmp/existing"
: > "$tmp/missing.txt"
for file in "$release"/*; do
	[ -f "$file" ] || continue
	name=$(basename "$file")
	if grep -Fxq "$name" "$tmp/existing.txt"; then
		"$gh" release download "$tag" --pattern "$name" --dir "$tmp/existing" --clobber
		if ! cmp -s "$file" "$tmp/existing/$name"; then
			echo "publish-release: published asset $name differs from this build; refusing to publish partial changes" >&2
			exit 1
		fi
	else
		printf '%s\n' "$file" >> "$tmp/missing.txt"
	fi
done
while IFS= read -r file; do
	"$gh" release upload "$tag" "$file"
done < "$tmp/missing.txt"
