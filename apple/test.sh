#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

run_simless() {
  local bin
  bin=$(command -v simless || true)
  if [[ -z "$bin" && -x "$HOME/.local/bin/simless" ]]; then bin="$HOME/.local/bin/simless"; fi
  if [[ -z "$bin" ]]; then
    echo "simless not found in PATH or ~/.local/bin/simless" >&2
    exit 1
  fi
  ./argon.sh
  if [[ ! -f ../dist/shared/index.html ]]; then node shared.mjs; fi
  python3 project.py
  (
    cd ..
    trap '"$bin" down >/dev/null 2>&1 || true' EXIT
    "$bin" up --no-tests
    "$bin" render all
  )
}

if [[ ${1:-} == --simless ]]; then
  run_simless
  exit 0
fi

./argon.sh
if [[ ! -f .build/psl.txt ]]; then
  if [[ ! -f ../dist/shared/index.html ]]; then node shared.mjs; fi
  python3 project.py
fi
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
