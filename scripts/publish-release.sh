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

fail() {
	echo "publish-release: $*" >&2
	exit 1
}

[ -d "$release" ] || fail "release directory not found: $release"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The intended assets are decided once, before any release work. A directory or
# socket in the release directory is a build error, not an asset to publish.
intended="$tmp/intended.txt"
: > "$intended"
for entry in "$release"/*; do
	[ -e "$entry" ] || [ -L "$entry" ] || continue
	[ -f "$entry" ] || fail "unexpected entry in $release: $(basename "$entry")"
	printf '%s\n' "$(basename "$entry")" >> "$intended"
done
[ -s "$intended" ] || fail "no assets in $release"
sort "$intended" > "$tmp/intended.sorted"

# 1. List releases including drafts. The release-by-tag endpoint returns 404
# for a draft, so it cannot distinguish a draft from a missing release. An
# empty, successful list is the only confirmed absence; a failed list stops.
if ! "$gh" api --paginate "repos/{owner}/{repo}/releases?per_page=100" \
	--jq '.[] | [.id, .tag_name, (.draft | tostring)] | @tsv' > "$tmp/releases.tsv" 2> "$tmp/lookup.err"; then
	if [ -s "$tmp/lookup.err" ]; then
		cat "$tmp/lookup.err" >&2
	fi
	fail "cannot list releases to determine the state of $tag"
fi
matches=$(TAG="$tag" awk -F '\t' '$2 == ENVIRON["TAG"]' "$tmp/releases.tsv")
matches_count=$(printf '%s\n' "$matches" | grep -c . || true)
if [ "$matches_count" -gt 1 ]; then
	# gh release upload/edit resolve a tag again and can pick the other release.
	# With two releases on one tag no choice is safe, so stop before any mutation.
	described=$(printf '%s\n' "$matches" | awk -F '\t' '{ printf "%s%s (draft=%s)", separator, $1, $3; separator = ", " }')
	fail "multiple releases share tag $tag: $described; refusing to guess which one to publish"
fi
if [ "$matches_count" -eq 0 ]; then
	# --verify-tag refuses to create the tag from a branch. Use the validated
	# file list rather than the glob so every uploaded path was checked.
	set -- "$tag"
	while IFS= read -r name; do
		set -- "$@" "$release/$name"
	done < "$intended"
	"$gh" release create "$@" --verify-tag --generate-notes --title "$tag"
	exit 0
fi
# Exactly one release. A match whose ID is missing, null, or not a positive
# number is not evidence of absence and must not fall through to create.
release_id=$(printf '%s\n' "$matches" | awk -F '\t' 'NF { print $1; exit }')
case "$release_id" in
	'' | 0 | *[!0-9]*)
		fail "release for tag $tag has no usable ID ('$release_id'); refusing to publish"
		;;
esac

# 2. The draft flag decides which publication path runs. jq validates the JSON
# type before the value is converted to shell text: the string "false" must not
# pass as the boolean false.
if ! "$gh" api "repos/{owner}/{repo}/releases/$release_id" \
	--jq 'if (.draft | type) == "boolean" then (.draft | tostring) else error("release draft flag is not a boolean") end' \
	> "$tmp/draft" 2> "$tmp/draft.err"; then
	if [ -s "$tmp/draft.err" ]; then
		cat "$tmp/draft.err" >&2
	fi
	fail "cannot determine whether $tag is a draft"
fi
draft=$(tr -d '\r\n' < "$tmp/draft")
case "$draft" in
	true)
		# Draft assets are private, so replacing them cannot break an install.
		# Refuse to publish a draft carrying an asset this build does not produce;
		# leave the attachments in place for the maintainer.
		if ! "$gh" api "repos/{owner}/{repo}/releases/$release_id" --jq '.assets[].name' > "$tmp/draft-assets.txt" 2> "$tmp/assets.err"; then
			if [ -s "$tmp/assets.err" ]; then
				cat "$tmp/assets.err" >&2
			fi
			fail "cannot read the assets on draft $tag"
		fi
		while IFS= read -r name; do
			[ -n "$name" ] || continue
			if ! grep -Fxq "$name" "$intended"; then
				fail "draft $tag contains asset $name that this build does not produce; leaving the draft private"
			fi
		done < "$tmp/draft-assets.txt"
		while IFS= read -r name; do
			"$gh" release upload "$tag" "$release/$name" --clobber || fail "failed to upload $name to $tag; the draft is still private"
		done < "$intended"
		# Verify the complete inventory before making the release public.
		if ! "$gh" api "repos/{owner}/{repo}/releases/$release_id" --jq '.assets[].name' > "$tmp/final-assets.txt" 2> "$tmp/assets.err"; then
			if [ -s "$tmp/assets.err" ]; then
				cat "$tmp/assets.err" >&2
			fi
			fail "cannot verify the assets on draft $tag; leaving it private"
		fi
		sort "$tmp/final-assets.txt" > "$tmp/final.sorted"
		if ! cmp -s "$tmp/intended.sorted" "$tmp/final.sorted"; then
			fail "draft $tag does not contain exactly this build's assets; leaving it private"
		fi
		"$gh" release edit "$tag" --draft=false
		;;
	false)
		# Compare every existing asset before uploading anything. In
		# particular, a missing binary must not be uploaded when an existing
		# checksums.txt differs: that would leave a public binary the installer
		# rejects.
		if ! "$gh" api "repos/{owner}/{repo}/releases/$release_id" --jq '.assets[].name' > "$tmp/existing.txt" 2> "$tmp/assets.err"; then
			if [ -s "$tmp/assets.err" ]; then
				cat "$tmp/assets.err" >&2
			fi
			fail "cannot read the assets on published release $tag"
		fi
		mkdir -p "$tmp/existing"
		: > "$tmp/missing.txt"
		while IFS= read -r name; do
			file="$release/$name"
			if grep -Fxq "$name" "$tmp/existing.txt"; then
				"$gh" release download "$tag" --pattern "$name" --dir "$tmp/existing" --clobber
				if ! cmp -s "$file" "$tmp/existing/$name"; then
					fail "published asset $name differs from this build; refusing to publish partial changes"
				fi
			else
				printf '%s\n' "$name" >> "$tmp/missing.txt"
			fi
		done < "$intended"
		while IFS= read -r name; do
			"$gh" release upload "$tag" "$release/$name"
		done < "$tmp/missing.txt"
		;;
	*)
		fail "GitHub returned a malformed draft state for $tag: '$draft'"
		;;
esac
