#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "${1:-device}" in
  device) sdk=iphoneos; destination='generic/platform=iOS' ;;
  simulator) sdk=iphonesimulator; destination='generic/platform=iOS Simulator' ;;
  *) echo "Usage: apple/build.sh [device|simulator]" >&2; exit 2 ;;
esac
./argon.sh
if [ ! -f ../dist/shared/index.html ]; then
  node shared.mjs
fi
python3 project.py
xcodebuild -project Ward.xcodeproj -scheme Ward -configuration Release -destination "$destination" \
  -derivedDataPath .build/DerivedData CODE_SIGNING_ALLOWED=NO -quiet build
python3 Tests/package.py ".build/DerivedData/Build/Products/Release-$sdk/Ward.app"
