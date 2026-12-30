#!/bin/sh
# Builds dist/ward-<version>.zip, the release artifact for "Load unpacked" in Chrome, dist/ward-<version>-chrome.zip
# for the Chrome Web Store and dist/ward-<version>-firefox.zip for addons.mozilla.org (files at the root, no "key": the
# stores assign their own ID). Chrome flags background.scripts as MV2-only and Firefox has no service_worker, so the Firefox
# manifest swaps one for the other.
# No .crx: Chrome only installs .crx files signed by the Chrome Web Store. The extension ID is pinned by "key" in
# manifest.json instead (public half of the release key).
set -eu
cd "$(dirname "$0")"
v=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' manifest.json)
manifest() { # manifest <js mutating m> <out file>
  node -e 'const fs = require("fs"), m = JSON.parse(fs.readFileSync("manifest.json", "utf8")); eval(process.argv[1]); fs.writeFileSync(process.argv[2], JSON.stringify(m, null, 2) + "\n")' "$1" "$2"
}
rm -rf dist && mkdir -p dist/ward
cp -R manifest.json popup.html popup.css popup.js send.js attachments.js import-export.js offline-queue.js vault-health.js vault-tools.js ssh-key.js theme.js bw.js background.js bridge.js page.js inpage.js menu.js autofill.js coord.js touch.js pin.js sync.js gen.js twostep.js formfill.js pill.js qr.js otp.js qrspot.js signin.js savebar.js offscreen.html offscreen.js icons vendor LICENSE dist/ward/
# the .sh scripts build the .js files from the source lists; only the .js files are loaded
rm dist/ward/vendor/psl.sh dist/ward/vendor/public_suffix_list.dat dist/ward/vendor/wordlist.sh dist/ward/vendor/eff_large_wordlist.txt
(cd dist && zip -qrX "ward-$v.zip" ward)
cp -R dist/ward dist/chrome && manifest 'delete m.key' dist/chrome/manifest.json
(cd dist/chrome && zip -qrX "../ward-$v-chrome.zip" .) && rm -rf dist/chrome
cp -R dist/ward dist/firefox && manifest 'delete m.key; m.background.scripts = [m.background.service_worker]; delete m.background.service_worker' dist/firefox/manifest.json
(cd dist/firefox && zip -qrX "../ward-$v-firefox.zip" .) # dist/firefox stays for web-ext lint
ls -l dist
