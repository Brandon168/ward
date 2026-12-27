#!/bin/sh
set -eu
cd "$(dirname "$0")"
./argon.sh
python3 project.py
exec xcodebuild -project Ward.xcodeproj -scheme Ward -configuration Release -destination 'generic/platform=iOS' -derivedDataPath .build/DerivedData CODE_SIGNING_ALLOWED=NO -quiet build
