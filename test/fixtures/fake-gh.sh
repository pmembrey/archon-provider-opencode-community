#!/bin/sh
set -eu
# Minimal GitHub CLI stub for test/publish-release.test.ts.
state=${FAKE_GH_STATE:?}
log="$state/log"
printf '%s\n' "$*" >> "$log"
shift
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
    pattern=""
    dir=""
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
    for arg in "$@"; do
      case "$arg" in
        --clobber) ;;
        *)
          mkdir -p "$state/assets"
          cp "$arg" "$state/assets/$(basename "$arg")"
          printf '%s\n' "$(basename "$arg")" >> "$state/assets.list"
          printf 'upload %s\n' "$(basename "$arg")" >> "$log"
          ;;
      esac
    done
    ;;
  create)
    printf 'create %s\n' "$tag" >> "$log"
    : > "$state/release"
    printf 'false\n' > "$state/draft"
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
