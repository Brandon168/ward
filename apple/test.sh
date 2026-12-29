#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
./argon.sh
if [[ ${1:-} != --native-only ]]; then node Tests/fixture.mjs; fi
(
  cd .build/argon
  xcrun clang -O2 -Iinclude -c src/{argon2,core,encoding,ref,thread,blake2/blake2b}.c
)
xcrun swiftc -O -swift-version 5 -import-objc-header .build/argon/include/argon2.h Core/*.swift Safari/SendBridge.swift App/Session.swift App/Updates.swift Tests/Flow.swift Tests/SendFlow.swift Tests/UpdateFlow.swift .build/argon/*.o -o .build/flow
.build/flow
if [[ ${1:-} != --native-only ]]; then node Tests/fixture.mjs verify; fi
