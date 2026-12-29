# Ward Blood candidate

Use [Vein v0.5.23](https://github.com/jersco/vein/tree/4fe58ca06a3fd4f8c7185381d05be2a0eccc8bc3)
at `4fe58ca06a3fd4f8c7185381d05be2a0eccc8bc3` and the separate
[Blood v0.0.26 release](https://github.com/anomalyco/blood/releases/tag/v0.0.26).
Vein's CLI selects 0.0.24. Ward reads the two headless components directly
from Git and checks the compiler version before running it. No Vein bootstrap
is needed. Verify the Blood archive against the release's SHA256SUMS.txt
(Linux x86-64 SHA-256 `48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6`)
and extract it with its adjacent `std-store`. Install Clang and LLD
(including wasm-ld), Git and Node before going offline.

From the Ward root, use absolute paths. The compiler and linker default to
`.toolchain/blood-0.0.26/blood` and `.toolchain/web/bin/wasm-ld` under
`VEIN_HOME`. Neither is looked up on PATH. Keep Blood's default per-checkout
store warm across these commands.

```sh
export VEIN_HOME=/path/to/vein
export BLOOD_BIN=/path/to/blood-0.0.26/blood
export BLOOD_WASM_LD=/usr/bin/wasm-ld
export BLOOD_CACHE_MAX_GB=60
export CHROMIUM=/path/to/chromium
```

## Worker workflow

Read [Blood AGENTS](https://github.com/anomalyco/blood/blob/dev/AGENTS.md)
and the [0.0.26 skill](https://github.com/anomalyco/blood/blob/v0.0.26/skills/blood/SKILL.md).
Apply Vein's [agent](https://github.com/jersco/vein/blob/v0.5.23/docs/agents.md)
and [testing](https://github.com/jersco/vein/blob/v0.5.23/docs/testing.md)
principles to the hosts. Ward uses headless list and split helpers. There
is no Vein app loop for `vein do` or `vein test`. Test pure rules in Blood.
In the actual DOM or native host, use synthetic data, locate controls by
role and label, act, then assert visible state, focus and accessibility.
Check narrow and wide layouts with long values, keyboard and touch as
applicable. Wait for state changes and use screenshots for visual issues.

* **Edit.** Run `scripts/ward-blood.sh changed "$BASE"` with the task's
  starting commit. This passes changed Blood paths (committed, staged,
  unstaged and untracked) to `blood test ... --all-reaching`. Deletions,
  renames, package/workspace or builder changes widen to the full suite.
  Alternatively use `scripts/ward-blood.sh test -k 'fold and navigate' core_tests.blood`
  (paths relative to blood/). Add `--list` only to resolve unclear coverage.
  Exercise uncovered entry points directly, using a dev build where useful.
  Keep the same store and normal cache. Report executed and cached separately.
* **Host only.** Skip unrelated compiler work. Run `node test.mjs` for
  root logic. For candidate JS/CSS changes with unchanged WASM inputs,
  run `node scripts/ward-blood-pack.mjs` with the verified dist/ward.wasm,
  then `node scripts/ward-blood-search-check.mjs` for search or
  `node scripts/ward-blood-check.mjs --functional` for popup and shared UI.
  Use the affected browser flows in AGENTS.md and native checks below.
* **Finish a candidate once.** Run `scripts/ward-blood.sh finish` with
  Chromium available and sha256sum installed. This runs the native suite
  once, check, lint, release build, packaging with candidate guard and
  syntax checks, search parity and functional Chromium checks without
  timing. Keep the printed SHA-256 lines and verify with `sha256sum -c`
  from the root before reusing the same shared bundle across platforms.
  Reuse only for matching source, toolchain and packaging inputs.
  The no-argument builder still builds and packs only. Root CI runs
  `./pack.sh` for the legacy zip and cannot certify this candidate.
* **Separate slow checks.** Retain the security, integration, native and
  release gates below and in AGENTS.md. Run
  `node scripts/ward-blood-check.mjs --compare` separately for a requested
  timing comparison. Keep performance runs out of routine verification.

Load `dist/chromium/` unpacked in an isolated Chromium profile. It has
the original manifest, extension ID, popup.html and permissions. Do not
install it beside an existing Ward profile. The builder copies the guard
inventory and runs the unmodified guard on the output. The repository's
root extension and pack.sh build Ward 0.26.0 with Send. The parity
reference stays the pinned 0.25.6 package from f7c2521 (ward-parity.mjs).
Running pack.sh clears dist, so build this candidate afterwards.

Bundle the complete `dist/shared/` directory for Apple. See [host.md](host.md).
The Apple target supplies the bridge before the first request. The native
app can add or edit a login, note, card or identity. Filter by type before
pressing New to create an item of that type. Safari's picker exposes only
the host-authorized rows, detail and fill actions.

## Implementation

* `core.blood` uses Vein's headless list and split layout. The build takes
  their pure components from the pinned SDK, without bringing in the GPU
  host, persistence, snapshots, network or service worker. The WASM module
  must have no imports. Both bundles embed the same bytes from
  `dist/ward.wasm` so WebKit can open a local file without cross-file fetch.
* `view.js` projects the list, selection, heading and controls onto Ward's
  native DOM elements and CSS. Browser focus, real inputs and accessibility
  stay in the document. The host supplies case folding and a prefix check.
  Blood performs substring search, grouping, match decisions, ordering,
  navigation, action availability and save-offer selection. The URL parser
  and Ward's versioned public suffix list supply domain comparisons.
* Send stays the reference `send.js`, copied unchanged and imported only
  when Send opens. The detail header keeps every reference action
  (Fill, Send a copy, Edit). The Apple bundle leaves out the popup's
  Send loader. iOS and Safari Send go through the native `openSend` host.
* Search text crosses into WASM in batches of about 16,000 characters, a
  few hundred items a call, in one buffer that is zeroed before the call
  returns. Texts are joined by NUL. A batch holding a NUL or a lone
  surrogate falls back to one text at a time.
  The vault's joined batches are kept from the first search until the view
  is redrawn. Typing on joins only the hits, once they are under a quarter
  of the vault: joining nearly all of them on each keystroke left garbage
  whose collection landed on a later key.
* Memory here is mostly Chromium's own code. Running hot in either JS or
  WASM loads its optimizing compiler, 2 to 4 MiB of pages. So no JS loops
  over bytes, no WASM call per item, a scan of 32 places at a time in small
  functions, and a module of its own for each document (`site.js`), since
  Chromium adds up the work of identical modules across popups. To check a
  change, start Chromium with
  `--js-flags="--trace-opt --trace-osr --trace-wasm-compilation-times"`
  and look for TurboFan in its output while typing in the popup.
* The public suffix list stays one string until a vault's worth of lookups
  comes along. As Sets it took over half a MB and 5 ms in every popup and
  worker, to look up one page. This more than pays for the roughly 0.5 MiB
  of WebAssembly engine code Chromium loads for any module.
* `scripts/ward-blood-pack.mjs` binds to narrow sections of the reference
  popup and worker. Recheck the hooks when rebasing. The original browser
  protocol code, WebCrypto, sync, session locking, fill authorization,
  passkeys, OTP and injected page scripts stay in place. The worker only
  instantiates WASM on a save decision. No page receives the native bridge.

## Verification

`scripts/ward-blood-search-check.mjs` compares the built search with Ward's
`text.includes(query)` over typed, narrowed, deleted and pasted queries,
with non-ASCII, malformed and NUL text. It also checks that no text stays
in WASM memory and that a keystroke takes few calls. Pass another build's
directory to check that one.

`scripts/ward-send-parity.mjs` compares the Send screens, which 0.25.6
does not have, with a packed 0.26.0: opening Send, text and file Sends,
the list, revoking, and a note's editable copy. It uses the blocks,
identical control and paired rules of `ward-parity.mjs`.

The Chromium check uses synthetic accounts in disposable profiles. It
records a local list mark and median search work for 2,000 items. Release
requires separate paired measurements including time to interactive list,
on every path. These sample timings cannot certify parity.

With Playwright WebKit already installed, run
`node scripts/ward-blood-check.mjs --webkit /path/to/playwright/index.mjs`
to exercise a local file with touch input. Screenshots go to dist.

With a disposable Vaultwarden configured as in scripts/e2e-passkey.mjs,
set SERVER to its loopback HTTP URL. Use `node scripts/ward-blood-e2e.mjs`
to check the candidate's security key, passkey and window flows. Select
individual flows by passing `twostep`, `passkey`, `windows` or `send`. The same
tests run on both builds. In shadow DOM, autofocus must show only
the inert hint. Test both pressing it and dismissing it before clicking
the field. The windows test uses six ports starting at FRONT_PORT.

Pass `integration` to run the original offline and Vaultwarden suite
on a temporary copy of the package. Set MAILPIT to the disposable local
Mailpit URL for email two-step login. Keep both services on loopback.

Pass `send` to run scripts/e2e-send.mjs on the candidate: text, note copy
and file Send with an independent Node recipient. It is not in the default
set because it needs its own Vaultwarden, with Sends allowed and without the
`DOMAIN=https://vault.test` that security keys need. For Vivaldi, set
CHROMIUM to its `vivaldi-bin` and run the same command under `xvfb-run -a`.

For Vivaldi, load the unpacked package in a disposable profile and
open Ward by clicking its toolbar icon. Check search focus, a nonempty
list beside the detail pane and the arrow keys after a search. Vivaldi
8.3 on Linux can keep keyboard focus in the address bar even with
the search outline showing, on both builds. Click inside Ward before
typing. The toolbar is a webview in Vivaldi. Its action.openPopup API
can report that the window has no toolbar.
