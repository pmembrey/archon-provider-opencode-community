#!/bin/sh
set -eu
# Publishes the release assets for an existing tag. A published release is
# treated as immutable: existing assets are compared first, missing assets are
# uploaded only after every existing asset matches, and a differing asset
# aborts the retry without changing the public release.
#
# The release state is established with an authenticated API lookup before any
# mutation. Only a successful list with no matching tag permits creation.
#
# Usage: scripts/publish-release.sh <tag> <release-dir>
tag=${1:?Usage: scripts/publish-release.sh <tag> <release-dir>}
release=${2:?Usage: scripts/publish-release.sh <tag> <release-dir>}
gh=${GH_BIN:-gh}

fail() {
	echo "publish-release: $*" >&2
	exit 1
}

[ -d "$release" ] && [ ! -L "$release" ] || fail "invalid release directory: $release"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Use one inventory for every path. Only plain build filenames are safe for
# line-based comparisons, gh upload (name#label) and gh download (--pattern).
# GitHub can also rename leading/trailing periods on upload.
# https://docs.github.com/en/rest/releases/assets#upload-a-release-asset
intended="$tmp/intended.txt"
: > "$intended"
for entry in "$release"/* "$release"/.[!.]* "$release"/..?*; do
	[ -e "$entry" ] || [ -L "$entry" ] || continue
	name=${entry##*/}
	[ -f "$entry" ] && [ ! -L "$entry" ] || fail "unexpected entry in $release: $name"
	case "$name" in
		.* | *. | -* | *[!a-zA-Z0-9._-]*) fail "unexpected entry in $release: $name" ;;
	esac
	printf '%s\n' "$name" >> "$intended"
done
[ -s "$intended" ] || fail "no assets in $release"
sort "$intended" > "$tmp/intended.sorted"

# 1. The list includes drafts with push access. Count matches across all
# pages before converting the selected ID to text (JSON "42" is not 42).
# https://docs.github.com/en/rest/releases/releases#list-releases
# https://cli.github.com/manual/gh_api
if ! "$gh" api --paginate --slurp "repos/{owner}/{repo}/releases?per_page=100" > "$tmp/releases.json"; then
	fail "cannot list releases to determine the state of $tag"
fi
if ! release_id=$(jq -ers --arg tag "$tag" '
	if length != 1 or (.[0] | type) != "array" or (.[0] | length) == 0
		or any(.[0][]; type != "array")
		or any(.[0][][]; (.tag_name | type) != "string" or .tag_name == "")
	then error("malformed release list") else . end
	| [.[0][][] | select(.tag_name == $tag)]
	| if length == 0 then "absent"
	  elif length > 1 then error("multiple releases share tag \($tag): \(map(.id))")
	  else .[0].id
		| if type == "number" and . > 0 and . <= 9007199254740991 and . == floor then floor
		  else error("release for tag \($tag) has no usable ID") end
	  end
' "$tmp/releases.json"); then
	fail "cannot resolve a unique release for $tag"
fi
if [ "$release_id" = absent ]; then
	# --verify-tag refuses to create the tag from a branch. Use the validated
	# file list rather than the glob so every uploaded path was checked.
	set -- "$tag"
	while IFS= read -r name; do
		set -- "$@" "$release/$name"
	done < "$intended"
	"$gh" release create "$@" --verify-tag --generate-notes --title "$tag"
	exit 0
fi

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
