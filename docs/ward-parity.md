# Paired Chromium performance checks

Use [ward-parity.mjs](../scripts/ward-parity.mjs) on a built, unpacked MV3 directory. It compares that exact
directory to **Ward 0.25.6** at `f7c2521c991938307d3e4f2a61d3b81846138487`. The comparison is separate from
[the CI speed gate](performance.md#the-speed-gate-ci). Both still apply. Passing a desktop timing check says
nothing about feature coverage, security or another platform.

## Run

Use a quiet machine, Node 24+, Chromium or Chrome for Testing with unpacked extensions, Git with the reference commit available,
tar, zip and OpenSSL. Linux also needs read access to the test browser's own `/proc/<pid>/smaps_rollup`.
Set `CHROMIUM` if the binary is elsewhere. Reserve a free `FRONT_PORT` (default 8443) for the local TLS front.
Run one comparison at a time. Build the candidate first.

```sh
node --test scripts/ward-parity.test.mjs
out=$(mktemp -d)
vw=$(docker run -d --rm -p 127.0.0.1::80 \
  -e I_REALLY_WANT_VOLATILE_STORAGE=true -e DOMAIN=https://vault.test \
  -e LOGIN_RATELIMIT_MAX_BURST=1000 -e LOGIN_RATELIMIT_SECONDS=1 \
  -e UNAUTHENTICATED_RATELIMIT_MAX_BURST=1000 -e UNAUTHENTICATED_RATELIMIT_SECONDS=1 \
  vaultwarden/server:1.37.5@sha256:4fe17f415f90087377d37c755e0ea3cf189dcc6794e49cdd2a9adbb4937d9e1f)
trap 'docker stop "$vw" >/dev/null' EXIT
server="http://$(docker port "$vw" 80/tcp)"
curl -fsS --retry 20 --retry-connrefused --retry-delay 1 "$server/alive"

node scripts/ward-parity.mjs --control --server "$server" --out "$out/control"
node scripts/ward-parity.mjs --candidate dist/chromium --wasm dist/ward.wasm \
  --server "$server" --out "$out/candidate"
```

Use a dedicated throwaway server on `http://127.0.0.1:PORT`. The script creates two synthetic accounts per run.
Use `--wasm` for Blood builds. It hashes the given file and requires those exact compiled bytes in **each real
candidate toolbar popup**. It inspects already loaded modules with DevTools after the timed actions. It never
loads the expected file into the browser. Omit this option for a JS-only candidate.

Repeat controls and comparisons separately in Vivaldi. Point `CHROMIUM` at the Vivaldi executable.
Use a private display on Linux, for example

```sh
CHROMIUM=/path/to/vivaldi-bin xvfb-run -a -s "-screen 0 1440x960x24" \
  node scripts/ward-parity.mjs --candidate dist/chromium --wasm dist/ward.wasm \
  --server "$server" --out "$out/vivaldi"
```

`--pairs` defaults to 10 per size. Choose an even count before starting. Two pairs are useful for a smoke test.
The default makes 40 independent browser runs plus the auxiliary search profiles. Keep all runs, including
failures. An existing output directory, a folder inside the repo, or a build with symlinks is refused.

## Reading the result

* Candidate exit **0** requires all comparisons to pass. Exit **1** with a complete report blocks the candidate.
  Exit **2** signals invalid evidence or setup. Treat any missing report as an invalid run.
* `--control` runs two identical copies of 0.25.6. Its exit 0 means the control finished collecting valid
  evidence. Read its zero-margin result for the scale of host noise. A control never certifies a candidate.
* `run.json` pins the reference, package and harness hashes, fixtures, browser version, host and pair count.
  Each `<size>-<pair>-<side>.json` contains one observation, its position, load, worker and rendering state,
  scripts, WASM hashes and measured values. `report.json` contains every path, raw signed pair differences,
  min, upper median, nearest-rank p95, max and reasons. Preserve the whole directory outside Git.
* For **each size and path**, a positive upper median of candidate minus paired reference, a higher candidate
  median, or a higher candidate p95 blocks. For ten pairs p95 is the maximum. Ties pass. No percentage,
  millisecond allowance, pooled score, rounding to whole milliseconds or automatic retry applies. A single dropped
  frame in the monitored transitions, popup long frame or popup layout shift also blocks. Other measured layout
  shifts must stay at or below 0.1.
* `consistent` lists paths slower in **every** pair. Mixed signs can reflect noise and still block.
  This is a conservative screen, with no claim of statistical significance. On a loaded host even identical
  packages can cross zero. Check the paired signs, order, tails and control. Investigate the cost and use a
  planned rerun on a quieter machine before claiming parity.

With jq, list all blocked paths with both medians, both tails and the paired differences.

```sh
jq -r '.rows[] | select(.reasons|length>0) |
  [.items,.path,.base.p50,.candidate.p50,.base.p95,.candidate.p95,
   .paired.p50,(.deltas|tostring),(.reasons|join(", "))] | @tsv' "$out/candidate/report.json"
```

## What runs

Git exports the full pinned commit with replacement objects disabled. Its own `pack.sh` builds the unpacked
reference in a fresh temporary directory. Its sorted file names and SHA-256 hashes must produce the pinned
package digest in [ward-parity-gate.mjs](../scripts/ward-parity-gate.mjs). The candidate is snapshotted once.
Build hashes are checked again at the end. The runner never reads previous timings or uses a working tree as the
reference. It loads the pinned `cdp.mjs`, `testfront.mjs`, `perf.mjs --make-vault` and `bw.js` for both sides.
Workers are selected by extension ID and manifest path. The ID comes from the manifest's public key or, for
keyless builds on Linux and macOS, the canonical path of the copy. Only the test extension's worker is stopped.

At each of **500 and 2,000 logins** the arms share one verified fixture, including a unique site username. The
runner rechecks the server's cipher IDs and revisions after every arm. Pair 1 runs reference then candidate,
pair 2 reverses that order, and so on. Every arm starts a new browser, a clean profile, one test extension,
the same window and flags, a real sign-in with PBKDF2 at 600,000 iterations and the local `vault.test` and
`login.test` hosts. No session is copied across arms.

| Path | Observation |
|---|---|
| `login.visibleMs` | Final Log in press to the correct visible total, leading fixture rows and enabled search input in an extension tab. |
| `page.*` | Script-free sign-in page after login. Navigation to load, script, layout plus style, task, JS heap and browser CPU over the load and a 2 s settling window. A separate navigation counts parsed JS and WASM bytes. `scriptBytes` counts Ward by extension URL or execution context. `allScriptBytes` also includes browser scripts and unattributed code. Both are gated. |
| `popup.*` | First real toolbar open over the matching site with the worker awake. The clock starts at `chrome.action.openPopup()` in headless Chromium or at the trusted toolbar press in headed Vivaldi. A pre-document observer measures list readiness, first contentful paint and a usable list confirmed across two frame callbacks, never earlier than FCP. Both navigation-relative and click-relative timings are recorded. Allow 700 ms for settling, layout shifts and long animation frames. |
| `search.*` | Trusted insertions and Backspace through `bank`, `user0042` and `zzz` and back to empty. Each prefix and direction has separate script plus layout work and input-to-confirmed-result timings. The digit denotes resulting length. Each command starts on a fresh animation frame. `state.inputPhaseMs` records actual event timing relative to that frame so the previous key's work and frame scheduling can be checked. |
| `settings.*` | Real Settings and Done clicks. Count missed 60 Hz intervals, worst frame gap and layout shifts over 400 ms per transition. |
| `unlock.visibleMs` | Lock all, observe the locked screen, type the master password, time from Unlock press through the restored usable toolbar list. |
| `menu.warm.*`, `menu.cold.*` | Real field press with the same worker alive, then on a fresh page with its worker explicitly stopped and a new worker verified after the click. Measure host insertion, the visible matching login inside its closed root and 500 ms of motion. Click the verified row after Ward's 400 ms protection. Fill ends only when both previously blank fields have the exact expected values. |
| `direct.*` | Separate disposable profile at 2,000 items only. Reproduce the Blood check's in-memory Bank/Mail fixture, 680×580 popup tab and nine synchronous `b → bank → user0042 → zzz → clear` cycles. Record every forced-layout time, each query's median and its worst sample. The real-vault typing checks above remain mandatory. |

Browser CPU uses the change in CDP process CPU time for processes present at the end, including new ones.
Processes that exit during the interval can be missed. Linux browser memory is total proportional set size
in KiB at the page and popup checkpoints. Other platforms explicitly omit PSS. JS heap alone excludes some
native and WASM memory. The counters include browser work, the fixture and observation overhead on both sides.
These numbers are for paired comparisons within one browser on one host. Frame callbacks and hit testing
approximate presentation. They cannot time a physical display or the hardware button press.

In Vivaldi the popup is a webview. [The adapter](../scripts/ward-parity-vivaldi.mjs) creates fresh tabs
through the installed extension's public tabs API, waits for the tab to finish loading and clicks the actual
Ward toolbar button. It uses the same pre-document observer and checks the same content. Vivaldi's own
worker stays alive while the cold test stops just Ward's worker.

## Renderer binding

[ward-parity-ui.mjs](../scripts/ward-parity-ui.mjs) checks the visible count, up to four expected names and
usernames, `#search`, and the enabled, hit-testable Fill action for the current site's first login. It requires
real result changes and an explicit empty state only for the deliberate misses. The browser driver also checks
real input, Settings, lock, unlock, the closed menu and actual fill. Native DOM projection works for the current
Vein UI. If controls change, update these probes against the visible controls and preserve the same content and
input assertions. A canvas renderer needs a binding from rendered text and row geometry to the presented frame,
with hit testing and verified interaction. A mark, hidden accessibility mirror, empty container or compiled
module alone cannot establish a usable screen.

## Reproduce a visibility regression

In a disposable checkout at the reference commit, build with `./pack.sh`. Copy `dist/ward` outside the checkout.
In **that copy only**, immediately after `globalThis.performance?.mark('ward:list');` in `popup.js`, insert

```js
if (toolbar) {
  const rows = document.querySelector('.list');
  rows.style.visibility = 'hidden';
  setTimeout(() => { rows.style.visibility = ''; }, 120);
}
```

Run the candidate command on the copy without `--wasm`. The mark still fires and the shell can paint, but
the list and click-to-usable paths should block. As a separate invalid-content control, keep an unmodified
`popup.js` and append `:root.popup .list { opacity: 0 !important; }` to the copy's `popup.css`. That arm should
fail before a report is produced. The offline tests also cover sub-millisecond regressions, tails, paired
order, stale and incomplete samples, missing WASM and the output-directory rule.
