#!/usr/bin/env bash
# Run after finish, with dist/SHA256SUMS from the same CI job.
# Keep the private archive outside the public release's dist/*.zip glob.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p dist/private
tmp=$(mktemp -d dist/private/.pack.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT

sha256sum --quiet -c dist/SHA256SUMS
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
const files = JSON.parse(readFileSync('scripts/guard-lock.json')).files;
const sums = readFileSync('dist/SHA256SUMS', 'utf8');
const paths = ['dist/ward.wasm', ...files.map(f => 'dist/chromium/' + f)];
const actual = readdirSync('dist/chromium', {recursive:true}).map(f => 'dist/chromium/' + f);
assert.deepEqual(actual.filter(f => !lstatSync(f).isDirectory()).sort(), paths.slice(1).sort());
for (const path of paths) {
  assert(lstatSync(path).isFile() && sums.includes('  ' + path + '\n'), path);
}
const wasm = readFileSync('dist/ward.wasm').toString('base64');
assert(readFileSync('dist/chromium/bw.js', 'utf8').includes("'" + wasm + "'"), 'Wrong embedded Blood module');
JS

cp -R dist/chromium "$tmp/ward"
(cd "$tmp" && zip -qrX ward-blood.zip ward)
unzip -q "$tmp/ward-blood.zip" -d "$tmp/extracted"
diff -qr dist/chromium "$tmp/extracted/ward"
mv "$tmp/ward-blood.zip" dist/private/ward-blood.zip
sha256sum dist/private/ward-blood.zip
