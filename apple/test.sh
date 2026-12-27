#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
./argon.sh
node Tests/fixture.mjs
(
  cd .build/argon
  xcrun clang -O2 -Iinclude -c src/{argon2,core,encoding,ref,thread,blake2/blake2b}.c
)
xcrun swiftc -O -swift-version 5 -import-objc-header .build/argon/include/argon2.h Core/*.swift Tests/Flow.swift .build/argon/*.o -o .build/flow
.build/flow
node Tests/fixture.mjs verify
