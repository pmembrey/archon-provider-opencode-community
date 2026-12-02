#!/bin/sh
set -eu
# Minimal GitHub CLI stub for test/publish-release.test.ts.
state=${FAKE_GH_STATE:?}
log="$state/log"
printf '%s\n' "$*" >> "$log"

# Replace an asset entry so a clobber leaves a realistic, duplicate-free list.
replace_asset() {
	name=$1
	mkdir -p "$state/assets"
	if [ -f "$state/assets.list" ]; then
		grep -Fxv "$name" "$state/assets.list" > "$state/assets.list.tmp" || true
		mv "$state/assets.list.tmp" "$state/assets.list"
	fi
	printf '%s\n' "$name" >> "$state/assets.list"
}

command=$1
shift

case "$command" in
  api)
    filter=
    endpoint=
    while [ $# -gt 0 ]; do
      case "$1" in
        --paginate) shift ;;
        --jq) filter=$2; shift 2 ;;
        *) endpoint=$1; shift ;;
      esac
    done
    case "$endpoint" in
      'repos/'*'/releases?per_page=100')
        if [ -f "$state/lookup.fail" ]; then
          echo "fake-gh: unable to list releases" >&2
          exit 1
        fi
        [ -f "$state/release" ] || exit 0
        id=42
        if [ -f "$state/release.id" ]; then
          id=$(cat "$state/release.id")
        fi
        printf '%s\t%s\t%s\n' "$id" "$(cat "$state/tag")" "$(tr -d '\n' < "$state/draft")"
        if [ -f "$state/duplicates" ]; then
          cat "$state/duplicates"
        fi
        ;;
      'repos/'*'/releases/'[0-9]*)
        [ -f "$state/release" ] || {
          echo "gh: Not Found (HTTP 404)" >&2
          exit 1
        }
        case "$filter" in
          *'draft | type'*)
            if [ -f "$state/draft.fail" ]; then
              echo "gh: Server Error (HTTP 500)" >&2
              exit 1
            fi
            draft_type=boolean
            if [ -f "$state/draft-type" ]; then
              draft_type=$(cat "$state/draft-type")
            fi
            if [ "$draft_type" != "boolean" ]; then
              echo "gh: release draft flag is not a boolean" >&2
              exit 1
            fi
            cat "$state/draft"
            ;;
          '.assets[].name')
            if [ -f "$state/assets.fail" ]; then
              echo "gh: Server Error (HTTP 500)" >&2
              exit 1
            fi
            if [ -f "$state/assets.fail-at" ]; then
              calls=0
              if [ -f "$state/assets.calls" ]; then
                calls=$(cat "$state/assets.calls")
              fi
              calls=$((calls + 1))
              printf '%s\n' "$calls" > "$state/assets.calls"
              if [ "$calls" -ge "$(cat "$state/assets.fail-at")" ]; then
                echo "gh: Server Error (HTTP 500)" >&2
                exit 1
              fi
            fi
            if [ -f "$state/assets.list" ]; then
              cat "$state/assets.list"
            fi
            ;;
          *)
            echo "fake-gh: unsupported jq filter $filter" >&2
            exit 1
            ;;
        esac
        ;;
      *)
        echo "fake-gh: unsupported endpoint $endpoint" >&2
        exit 1
        ;;
    esac
    ;;
  release)
    sub=$1
    shift
    tag=$1
    shift
    case "$sub" in
      view)
        [ -f "$state/release" ] || exit 1
        if [ "${1:-}" = "--json" ]; then
          field=$2
          case "$field" in
            isDraft) cat "$state/draft" ;;
            assets)
              if [ -f "$state/assets.list" ]; then
                cat "$state/assets.list"
              fi
              ;;
          esac
        fi
        ;;
      download)
        pattern=
        dir=
        while [ $# -gt 0 ]; do
          case "$1" in
            --pattern) pattern=$2; shift 2 ;;
            --dir) dir=$2; shift 2 ;;
            --clobber) shift ;;
            *) shift ;;
          esac
        done
        mkdir -p "$dir"
        cp "$state/assets/$pattern" "$dir/$pattern"
        ;;
      upload)
        if [ -f "$state/upload.fail" ]; then
          echo "fake-gh: upload failed" >&2
          exit 1
        fi
        for arg in "$@"; do
          case "$arg" in
            --clobber) ;;
            *)
              cp "$arg" "$state/assets/$(basename "$arg")"
              replace_asset "$(basename "$arg")"
              printf 'upload %s\n' "$(basename "$arg")" >> "$log"
              ;;
          esac
        done
        ;;
      create)
        printf 'create %s\n' "$tag" >> "$log"
        : > "$state/release"
        printf 'false\n' > "$state/draft"
        : > "$state/assets.list"
        for arg in "$@"; do
          case "$arg" in
            --*) ;;
            *)
              if [ -f "$arg" ]; then
                mkdir -p "$state/assets"
                cp "$arg" "$state/assets/$(basename "$arg")"
                printf '%s\n' "$(basename "$arg")" >> "$state/assets.list"
              fi
              ;;
          esac
        done
        ;;
      edit)
        if [ "${1:-}" = "--draft=false" ]; then
          printf 'false\n' > "$state/draft"
        fi
        ;;
    esac
    ;;
  *)
    echo "fake-gh: unsupported command $command" >&2
    exit 1
    ;;
esac
