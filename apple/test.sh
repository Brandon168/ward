#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
./argon.sh
if [[ ${1:-} != --native-only ]]; then node Tests/fixture.mjs; fi
(
  cd .build/argon
  xcrun clang -O2 -Iinclude -c src/{argon2,core,encoding,ref,thread,blake2/blake2b}.c
)
xcrun swiftc -O -swift-version 5 -import-objc-header .build/argon/include/argon2.h Core/*.swift Safari/SendBridge.swift App/Session.swift App/SessionNative.swift Tests/Flow.swift Tests/SendFlow.swift .build/argon/*.o -o .build/flow
.build/flow
# Core modules, then the live-sync socket, generator and view model. Each is its own program.
xcrun swiftc -swift-version 5 -parse-as-library -import-objc-header .build/argon/include/argon2.h Core/*.swift Tests/CoreParityTests.swift .build/argon/*.o -o .build/parity
.build/parity
xcrun swiftc -swift-version 5 -parse-as-library -import-objc-header .build/argon/include/argon2.h Core/*.swift App/Views/VaultModel.swift App/Views/WardTheme.swift App/Views/QRScannerView.swift Tests/NativeSwiftTests.swift .build/argon/*.o -o .build/native
.build/native
if [[ ${1:-} != --native-only ]]; then node Tests/fixture.mjs verify; fi
