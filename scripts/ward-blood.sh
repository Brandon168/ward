#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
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

mkdir -p .sdk/bare ../dist
# Extract only the layout math and list state. Ranges refer to the immutable
# Git blobs above, including their derive attributes, never a working copy.
echo 'Package { name: "vein" }' >.sdk/package.blood
echo 'Package { name: "vein.bare" }' >.sdk/bare/package.blood
git -C "$v" show "$rev:pkg/vein/shell/split.blood" |
  sed -n '3p;65,120p' >.sdk/split.blood  # SplitSpec through split_columns
git -C "$v" show "$rev:pkg/vein/bare/list.blood" |
  sed -n '3,20p;35,76p' >.sdk/bare/list.blood  # ListTap, List and follow helpers
if [[ ${1:-} == test ]]; then
  shift
  exec "$blood" test core.blood core_tests.blood --all-reaching "$@"
fi
export BLOOD_WASM_LD=${BLOOD_WASM_LD:-$v/.toolchain/web/bin/wasm-ld}
[[ $BLOOD_WASM_LD == /* && -x $BLOOD_WASM_LD ]] || { echo "Missing wasm-ld: $BLOOD_WASM_LD" >&2; exit 1; }
"$blood" build ward --emit cdylib --target wasm32-unknown-unknown --release --opt s --lto full -o ../dist/ward.wasm
node ../scripts/ward-blood-pack.mjs
