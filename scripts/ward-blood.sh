#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
mode=${1:-build}
if (( $# )); then shift; fi
case $mode in
  changed)
    [[ $# == 1 ]] || { echo 'Expected changed BASE' >&2; exit 2; }
    base=$(git rev-parse --verify --end-of-options "$1^{commit}")
    # Compare the working tree directly to the task base. A rename includes
    # a deletion, so widen even if its destination is a valid test target.
    changes=$(mktemp)
    trap 'rm -f "$changes"' EXIT
    git -C .. diff --name-only -z --no-renames "$base" -- blood scripts/ward-blood.sh >"$changes"
    git -C .. ls-files -z --others --exclude-standard -- blood scripts/ward-blood.sh >>"$changes"
    targets=()
    full=false
    while IFS= read -r -d '' path; do
      case $path in
        scripts/ward-blood.sh|*/package.blood|*/workspace.blood|*/blood.lock) full=true; break ;;
        *.blood)
          [[ -f ../$path && ! -L ../$path ]] || { full=true; break; }
          targets+=("./${path#blood/}") ;;
        *) continue ;;
      esac
    done <"$changes"
    if $full; then
      echo 'Structural change. Running all Blood tests.'
      set --
    elif (( ${#targets[@]} )); then
      set -- "${targets[@]}"
    else
      echo 'No Blood changes. Check the affected host separately.'
      exit 0
    fi
    mode="test" ;;
  test) ;;
  build|finish) [[ $# == 0 ]] || exit 2 ;;
  *) echo 'Expected [test [selectors...] | changed BASE | finish | build]' >&2; exit 2 ;;
esac

v=${VEIN_HOME:?Set VEIN_HOME to an absolute Vein v0.5.23 checkout path}
rev=4fe58ca06a3fd4f8c7185381d05be2a0eccc8bc3
[[ $v == /* && $(git -C "$v" rev-parse HEAD) == "$rev" ]] || { echo 'Expected Vein v0.5.23' >&2; exit 1; }
# Vein's own CLI still selects Blood 0.0.24. Never resolve the compiler on PATH.
blood=${BLOOD_BIN:-$v/.toolchain/blood-0.0.26/blood}
export BLOOD_CACHE_MAX_GB=${BLOOD_CACHE_MAX_GB:-60}
[[ $blood == /* && -x $blood ]] || { echo "Missing Blood: $blood" >&2; exit 1; }
version=$("$blood" --version)
[[ $version == 'blood 0.0.26 ('*')' ]] || { echo "Expected Blood 0.0.26, got $version at $blood" >&2; exit 1; }
echo "$version ($blood), Vein $rev ($v)"

mkdir -p .sdk/bare
write_sdk() {
  local content
  content=$(cat)
  if ! cmp -s "$1" - <<<"$content"; then
    printf '%s\n' "$content" >"$1"
  fi
}
# Extract only the layout math and list state. Ranges refer to the immutable
# Git blobs above, including their derive attributes, never a working copy.
echo 'Package { name: "vein" }' | write_sdk .sdk/package.blood
echo 'Package { name: "vein.bare" }' | write_sdk .sdk/bare/package.blood
git -C "$v" show "$rev:pkg/vein/shell/split.blood" |
  sed -n '3p;65,120p' | write_sdk .sdk/split.blood  # SplitSpec through split_columns
git -C "$v" show "$rev:pkg/vein/bare/list.blood" |
  sed -n '3,20p;35,76p' | write_sdk .sdk/bare/list.blood  # ListTap, List and follow helpers
if [[ $mode == test ]]; then
  "$blood" test "$@" --all-reaching
  exit 0
fi
if [[ $mode == finish ]]; then
  "$blood" test
  "$blood" check
  "$blood" lint
fi
mkdir -p ../dist
export BLOOD_WASM_LD=${BLOOD_WASM_LD:-$v/.toolchain/web/bin/wasm-ld}
[[ $BLOOD_WASM_LD == /* && -x $BLOOD_WASM_LD ]] || { echo "Missing wasm-ld: $BLOOD_WASM_LD" >&2; exit 1; }
"$blood" build ward --emit cdylib --target wasm32-unknown-unknown --release --opt s --lto full -o ../dist/ward.wasm
node ../scripts/ward-blood-pack.mjs
if [[ $mode == finish ]]; then
  cd ..
  node scripts/ward-blood-search-check.mjs
  node scripts/ward-blood-check.mjs --functional
  sha256sum dist/ward.wasm dist/shared/*
fi
