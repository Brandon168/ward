# Ward: notes for coding agents

Ward is a lean, 1Password-style browser extension for Vaultwarden/Bitwarden servers, built as its own product from
BW Lite (github.com/yowmamasita/bw-lite, MIT, seeded at 1d77b9e). It is not a long-lived fork: upstream fixes are
cherry-picked on purpose and must pass the same CI guards. Small in-scope fixes may be offered upstream (security
findings privately). Start with README.md, ROADMAP.md, docs/security-review.md and docs/TESTING.md.

## Repo

- Plain JavaScript, Manifest V3, no build step and no dependencies. Keep it that way unless asked.
- Remotes: `origin` is Brandon168/ward; `upstream` is BW Lite with push disabled. `gh repo set-default`
  is Brandon168/ward (otherwise gh resolves the `upstream` remote).
- Version lives in `manifest.json`; bump it with user-visible changes and mention it in the commit subject, e.g. `(0.4.1)`.
  ROADMAP.md lists shipped versions; update README "Features" and docs/TESTING.md when behaviour changes.
- Commit or push only when the user asks. Never tag or release unless asked.

## Checks

```sh
node test.mjs                 # offline checks
node scripts/guard.mjs        # security guard rails (permissions, size budgets); update scripts/guard-lock.json deliberately
node scripts/perf-gate.mjs    # the speed gate CI runs: this tree against HEAD^ (needs Vaultwarden on :8099 and Chromium)
node test.mjs --integration   # against a throwaway Vaultwarden on 127.0.0.1:8099 (container `ward-vw`, see README)
MAILPIT=http://localhost:8025 node test.mjs --integration   # adds email two-step (Vaultwarden mailing to Mailpit, docs/TESTING.md)
node scripts/e2e-twostep.mjs  # security key two-step through the real popup in Chromium; run after touching that flow
node scripts/e2e-passkey.mjs  # passkey autofill through the real popup and in-page menu; run after touching page.js, bridge.js, the menu or passkeys in background.js
node scripts/e2e-keyboard.mjs  # the in-page menu from the keyboard (arrows, Enter, Esc, typing) on the preview page; run after touching menu.js or inpage.js
node scripts/e2e-fields.mjs    # which login fields get the in-page menu, and the hint where the page places the cursor; run after touching menu.js or loginFields in inpage.js
node scripts/e2e-otp.mjs      # the one-time code on the next page: otp.js's field rules in real pages; run after touching otp.js
node scripts/e2e-signin.mjs   # sign in after filling: bwliteFill's submit rules in real pages; run after touching inpage.js's fill
xvfb-run -a node scripts/e2e-qr.mjs       # Scan for one-time codes: a real tab capture and jsQR decode, and qrspot.js on images/SVG/canvas (no Vaultwarden needed); run after touching qr.js or qrspot.js
SERVER=http://127.0.0.1:8099 node scripts/e2e-vault.mjs  # More, item actions, attachments, import/export, offline queue through the real popup; run after touching vault-tools.js or those
node scripts/e2e-windows.mjs  # windows opened for a page show their buttons; Touch ID in the popup, going back to the page after an unlock, the save bar's one click (parts run side by side, each under xvfb-run); run after touching any of them
```

CI (.github/workflows/ci.yml) runs the guard, the tests and `./pack.sh` in one job, and the speed gate
(`scripts/perf-gate.mjs`) in a second job beside it, on every push except pushes that only change Markdown or docs/.

## Speed

Ward must feel instant. Changes to the popup's start, the list, matching in `bw.js`, or the service worker's menu path
are measured with `node scripts/perf.mjs` before and after (docs/performance.md has the method and budgets). Prefer
work done once (at sync, per view) over work per keystroke or per item, and build UI only when it shows.

- **Price the speed before building, not after the gate trips.** A feature's plan names which hot paths it touches
  (every page load, a keystroke, the popup's start, the menu, Fill) and what it adds there, and keeps itself off them by
  default: code that only some pages or some fills need loads when used (the 0.23.1 sign-in rules and save bar), work
  runs once at sync or per view, not per keystroke or per item. Before pushing, run `node scripts/perf-gate.mjs`
  (throwaway Vaultwarden on :8099) and put the before/after numbers and the per-page KB in the report. If the plan can't
  stay off a hot path, say what it costs before building it.
- **The speed gate fails CI** when a commit makes a timing clearly worse than the commit before it (over 25% and over
  3 ms), drops a frame or shifts layout, or crosses a hard ceiling (`scripts/perf-thresholds.json`). When it trips,
  fix the cost first. If the cost is accepted, the commit says why and updates the thresholds in the same commit.
- **Weekly drift check**: scheduled CI (Mondays, or run it by hand) runs the same gate against a pinned baseline build
  (`baseline` in `scripts/perf-thresholds.json`), so small slowdowns that each pass on their own still add up to a
  failure. Move the baseline forward only in its own commit with the reason (a deliberate speed-up, an accepted cost).
- **Size budgets don't ratchet**: `scripts/guard.mjs` fails when one commit both raises `pageScriptsBytes` or
  `firstPartyJsBytes` and changes shipped code. Shrink the change first; a raise that is really needed is its own
  commit (only `scripts/guard.mjs`, its reason in the log above `BUDGET`), made before the feature commit.

## UI work

**The UI must stay consistent across every surface**: the toolbar popup, the windows Ward opens for a page (passkey,
save offers, Touch ID) and the in-page menu and save bar. `docs/design/SYSTEM.md` is the design system (tokens,
components, patterns, copy, the checklist) and is binding for every UI change:

- Read it before touching UI. Use its tokens and components; no hard-coded colours, one-off styles or new button
  kinds. If something is missing, extend SYSTEM.md in the same change instead of improvising.
- A new view or window ships with a preview entry (`VIEWS` in `scripts/preview.mjs`, sample hand-off in
  `scripts/preview-shim.js`). Check it in light and dark next to the popup before calling the work done.
- `node test.mjs` checks that inpage.js's copied tokens and avatar palette match popup.css/popup.js.

Preview:

- `node scripts/preview.mjs` builds, in `preview/` (git-ignored): `ward-popup.html` (the real popup with sample data
  from `scripts/preview-shim.js`), one file per extension window (`ward-passkey*.html`, `ward-save*.html`) and
  `ward-inpage.html` (a sample sign-in page running the real inpage.js: field menu, save bar;
  `ward-inpage-passkey.html` is the same page with passkey autofill, `ward-inpage-review.html` with the bar's Review form). Rebuild after every UI change. It must keep
  working in a sandboxed HTML preview panel: inline scripts and blob: modules only, no network, storage, clipboard or
  Web Locks.
- `node scripts/screenshots.mjs` regenerates the README screenshots (`docs/screenshots/`) from those previews. Rerun
  it when a change alters what they show.
- `node scripts/compare-image.mjs` turns `docs/benchmark-results.json` (from `scripts/bench.mjs`) into
  `docs/ward-vs-bitwarden-{light,dark}.png`, `docs/social-preview.png` (uploaded by hand: GitHub Settings > Social
  preview) and the README block between `<!-- compare:start -->` and `<!-- compare:end -->` (image, alt text, text
  table for search engines and screen readers). Never edit that block by hand. Keep every claim measured or read
  from the manifests or the repository.
- docs/design/ holds SYSTEM.md and motion-0.23.0.png.
- The popup refuses to run framed; only the generated preview drops that check. Never weaken it in popup.js.

## iOS / Apple tooling

- `apple/test.sh` runs the native Swift core, parity, Send and view-model tests on a Mac without booting a Simulator.
- `apple/test.sh --simless` uses `simless` (configured via `.simless.json`) for fast headless SwiftUI `#Preview`
  renders and hot-reload view checks with zero Simulator overhead. Keep XCUITests, foldable/Duo poses, and AutoFill or
  Safari extension checks on real Simulators or Linux `x86sim`.
- `apple/sim.sh slim <udid>` (or `apple/sim.sh install <udid>`) slims throwaway Mac Simulator clones offline before
  booting via `simslim on <udid> --no-boot --except connectivity` (opt out with `WARD_SIMSLIM=0`; leave golden
  templates untouched).
- Offload standard iPhone UI passes to slimmed Linux `x86sim` (CT 128) configured with `preset lean`, `wallet=off`, and
  `A64_DROP` for idle simulator-present daemons while **always keeping `com.apple.cloudd` ON** (dropping `cloudd` makes
  `securityd` spin at ~1.9 cores). Reserve the Mac for Duo foldable poses, Safari/AutoFill extension checks, and release
  signing.

- A local pre-push hook (not in the repo) blocks pushes whose tree holds personal details. If it fires, replace them with example.com / 192.0.2.x values; never push with --no-verify.
