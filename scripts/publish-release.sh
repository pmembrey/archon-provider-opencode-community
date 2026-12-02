#!/bin/sh
set -eu
# Publishes the release assets for an existing tag. A published release is
# treated as immutable: existing assets are compared first, missing assets are
# uploaded only after every existing asset matches, and a differing asset
# aborts the retry without changing the public release.
#
# The release state is established with an authenticated API lookup before any
# mutation. Only a 404 may create a release; a transport, authorization,
# rate-limit, or malformed response stops the script instead of guessing.
#
# Usage: scripts/publish-release.sh <tag> <release-dir>
tag=${1:?Usage: scripts/publish-release.sh <tag> <release-dir>}
release=${2:?Usage: scripts/publish-release.sh <tag> <release-dir>}
gh=${GH_BIN:-gh}
endpoint="repos/{owner}/{repo}/releases/tags/$tag"

fail() {
	echo "publish-release: $*" >&2
	exit 1
}

[ -d "$release" ] || fail "release directory not found: $release"
has_assets=0
for candidate in "$release"/*; do
	if [ -f "$candidate" ]; then
		has_assets=1
		break
	fi
done
[ "$has_assets" -eq 1 ] || fail "no assets in $release"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. Look up the release by tag. 404 is confirmed absence; anything else is
# indeterminate and must not create, upload, or edit anything.
"$gh" api -i "$endpoint" > "$tmp/release.http" 2> "$tmp/lookup.err" || true
status=$(head -n 1 "$tmp/release.http" 2>/dev/null | tr -d '\r' | awk '{print $2}')
if [ "$status" = "404" ]; then
	# --verify-tag refuses to create the tag from a branch.
	"$gh" release create "$tag" "$release"/* --verify-tag --generate-notes --title "$tag"
	exit 0
fi
if [ "$status" != "200" ]; then
	if [ -s "$tmp/lookup.err" ]; then
		cat "$tmp/lookup.err" >&2
	fi
	fail "cannot determine release state for $tag; no HTTP 200 or 404 from the GitHub API"
fi

# 2. The draft flag decides which publication path runs. A missing or
# malformed value cannot be treated as a public release.
if ! "$gh" api "$endpoint" --jq '.draft' > "$tmp/draft" 2> "$tmp/draft.err"; then
	if [ -s "$tmp/draft.err" ]; then
		cat "$tmp/draft.err" >&2
	fi
	fail "cannot determine whether $tag is a draft"
fi
draft=$(tr -d '\r\n' < "$tmp/draft")
case "$draft" in
	true)
		# Draft assets are private, so replacing them cannot break an install.
		"$gh" release upload "$tag" "$release"/* --clobber
		"$gh" release edit "$tag" --draft=false
		;;
	false)
		# Compare every existing asset before uploading anything. In
		# particular, a missing binary must not be uploaded when an existing
		# checksums.txt differs: that would leave a public binary the installer
		# rejects.
		"$gh" release view "$tag" --json assets --jq '.assets[].name' > "$tmp/existing.txt"
		mkdir -p "$tmp/existing"
		: > "$tmp/missing.txt"
		for file in "$release"/*; do
			[ -f "$file" ] || continue
			name=$(basename "$file")
			if grep -Fxq "$name" "$tmp/existing.txt"; then
				"$gh" release download "$tag" --pattern "$name" --dir "$tmp/existing" --clobber
				if ! cmp -s "$file" "$tmp/existing/$name"; then
					fail "published asset $name differs from this build; refusing to publish partial changes"
				fi
			else
				printf '%s\n' "$file" >> "$tmp/missing.txt"
			fi
		done
		while IFS= read -r file; do
			"$gh" release upload "$tag" "$file"
		done < "$tmp/missing.txt"
		;;
	*)
		fail "GitHub returned a malformed draft state for $tag: '$draft'"
		;;
esac
