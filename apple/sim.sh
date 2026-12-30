#!/bin/bash
# Prepare and install Ward onto a throwaway/CI Mac iOS Simulator clone.
# Never run slim on a golden template simulator. Set WARD_SIMSLIM=0 to opt out.
#
# Usage:
#   apple/sim.sh slim <udid>
#   apple/sim.sh install <udid> [path/to/Ward.app]
set -euo pipefail
cd "$(dirname "$0")"

find_simslim() {
  local bin
  bin=$(command -v simslim || true)
  if [[ -z "$bin" && -x "$HOME/.local/bin/simslim" ]]; then bin="$HOME/.local/bin/simslim"; fi
  printf '%s' "$bin"
}

slim_sim() {
  local udid="$1"
  if [[ "${WARD_SIMSLIM:-1}" == "0" ]]; then
    echo "sim.sh: WARD_SIMSLIM=0, skipping simslim for $udid"
    return 0
  fi
  local bin
  bin=$(find_simslim)
  if [[ -z "$bin" ]]; then
    echo "sim.sh: simslim not found, booting $udid unslimmed"
    return 0
  fi
  "$bin" on "$udid" --no-boot --except connectivity
}

cmd="${1:-}"
udid="${2:-}"
case "$cmd" in
  slim)
    [[ -n "$udid" ]] || { echo "Usage: apple/sim.sh slim <udid>" >&2; exit 2; }
    slim_sim "$udid"
    ;;
  install)
    [[ -n "$udid" ]] || { echo "Usage: apple/sim.sh install <udid> [Ward.app]" >&2; exit 2; }
    app="${3:-.build/DerivedData/Build/Products/Release-iphonesimulator/Ward.app}"
    [[ -d "$app" ]] || { echo "Missing simulator app bundle: $app (run apple/build.sh simulator)" >&2; exit 1; }
    slim_sim "$udid"
    xcrun simctl bootstatus "$udid" -b
    xcrun simctl uninstall "$udid" org.example.Ward >/dev/null 2>&1 || true
    xcrun simctl install "$udid" "$app"
    ;;
  *)
    echo "Usage: apple/sim.sh {slim|install} <udid> [Ward.app]" >&2
    exit 2
    ;;
esac
