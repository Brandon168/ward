#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../blood"
v=${VEIN_HOME:?Set VEIN_HOME to a bootstrapped Vein v0.4.17 checkout}
[[ $(git -C "$v" rev-parse HEAD) == be1d4ff55de9d6aabcc739f6ae0323cf46b4f228 ]] || { echo 'Expected Vein v0.4.17' >&2; exit 1; }
export PATH="$v/.toolchain/web/bin:$v/.toolchain/blood-0.0.23:$PATH"
export BLOOD_WASM_LD="$v/.toolchain/web/bin/wasm-ld"
mkdir -p .sdk/bare ../dist
# Only the headless Vein components. No GPU renderer, snapshot or service worker.
echo 'Package { name: "vein" }' >.sdk/package.blood
echo 'Package { name: "vein.bare" }' >.sdk/bare/package.blood
sed '/^\/\/\/ The columns of an app/,$d' "$v/pkg/vein/shell/split.blood" >.sdk/split.blood
sed '/^\/\/\/ The lines of a /,$d' "$v/pkg/vein/bare/list.blood" >.sdk/bare/list.blood
if [[ ${1:-} == test ]]; then exec blood test core.blood core_tests.blood --all-reaching; fi
blood build ward --emit cdylib --target wasm32-unknown-unknown --release --opt s --lto full -o ../dist/ward.wasm
export VEIN_HOME="$v"
node ../scripts/ward-blood-pack.mjs
