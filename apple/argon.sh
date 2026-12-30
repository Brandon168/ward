#!/bin/sh
# Reference implementation, CC0 / Apache 2.0. Build the portable backend for both architectures.
set -eu
cd "$(dirname "$0")"
mkdir -p .build
archive=.build/argon.tar.gz
if ! test -f "$archive"; then
  curl -fsSL --retry 2 https://codeload.github.com/P-H-C/phc-winner-argon2/tar.gz/refs/tags/20190702 -o "$archive.tmp"
  mv "$archive.tmp" "$archive"
fi
echo "daf972a89577f8772602bf2eb38b6a3dd3d922bf5724d45e7f9589b5e830442c  $archive" | shasum -a 256 -c -
mkdir -p .build/argon
tar xzf "$archive" --strip-components=1 -C .build/argon
