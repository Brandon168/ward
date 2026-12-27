# Paired Chromium performance checks

Use [ward-parity.mjs](../scripts/ward-parity.mjs) on a built, unpacked MV3 directory. It compares that exact
directory to **Ward 0.25.6** at `f7c2521c991938307d3e4f2a61d3b81846138487`. The comparison is separate from
[the CI speed gate](performance.md#the-speed-gate-ci). Both still apply. Passing a desktop timing check says
nothing about feature coverage, security or another platform.

## Run

Use the quietest machine available, Node 24+, Chromium or Chrome for Testing with unpacked extensions, Git with the reference commit available,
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

`--pairs` is the number of blocks per size, a multiple of six (two with `--control`), 18 by default. Every block runs
0.25.6, a second copy of 0.25.6 and the candidate once each, in rotating order. Fewer than 18 can never pass: use six
for a smoke test. An existing output directory, a folder inside the repo, or a build with symlinks is refused. Keep all
runs, including failures.

### On a shared machine

Timing needs CPU when it asks for it. Give the run and its Vaultwarden a cgroup of their own that outweighs the build
work, for example on Linux with systemd

```sh
systemctl --user set-property --runtime wardperf.slice CPUWeight=100
systemd-run --user --scope --slice=wardperf.slice --unit=wardperf-candidate node scripts/ward-parity.mjs ...
```

Check `/proc/<pid>/cgroup` of the browser too. Chromium normally asks systemd for its own scope and leaves the group; the
runner prevents that. Each sample records `cpuWait`, the share of its time in which one of its processes was runnable
without a CPU, and `load1m`. They describe the run. No sample is dropped or repeated because of them.

## Reading the result

Every path at each size gets one of three verdicts from its paired differences against the reference.

| Verdict | Meaning |
|---|---|
| **slower** | The candidate is reliably slower (or bigger), however small the difference. Exact signed-rank test, plus a test of whose runs make up the slowest quarter, at 5% over all paths together (Benjamini-Hochberg). |
| **unknown** | Not shown slower, but the 95% upper bound of the difference is above what this path must be able to resolve. Also given for dropped or long frames in at least two more samples than the reference had. |
| **match** | Equal or faster as far as the path's resolution, with neither of the above. |

The resolution is a demand on the measurement, **not an allowed slowdown**. It is fixed in
[`resolution()`](../scripts/ward-parity-gate.mjs) before a run: half a 60 Hz frame for what is only seen on frames, 5% but
at least 0.5 ms for other times, 10 ms for the browser's CPU counter (its step), 2% for memory, and nothing at all for
page bytes and dropped frames.

* **Decision and exit code.** `pass` (0) needs `match` on every path. `slower` and `unknown` (both 1) mean no switch. Exit 2
  signals invalid evidence or setup. Treat any missing report as an invalid run.
* **The same-build arm judges the rule itself.** The second copy of 0.25.6 goes through the same rule in the same run. If it
  does not come out clean, the host was too noisy to clear anything and the decision cannot be `pass`. About one run in
  twenty can call an identical build slower by chance; check that arm before believing a `slower` on the candidate.
* `leaning` lists matches whose lower bound is above zero: possibly slower by less than the resolution. With 216 paths a
  few appear by chance. A path that leans again in an independent run deserves a look.
* On `unknown`, use a quieter host or more blocks. Choose the number before starting. Do not add blocks until it passes.
* `--control` runs only the two copies of 0.25.6, to qualify a host.
* `run.json` pins the reference, package and harness hashes, fixtures, browser version, host and block count.
  Each `<size>-<block>-<side>.json` holds one sample: position, load, worker and rendering state, scripts, WASM hashes, every
  round and the resulting values. `report.json` has every path with both sides' min, median, p95 and max, the bounds, the
  limit, the p-value and the raw differences. Preserve the whole directory outside Git.

The first version of this check blocked on any positive median or p95. It failed 0.25.6 against itself on 142 to 164 of
216 paths, so it could not tell a regression from noise.

```sh
jq -r '.candidate.rows[] | select(.verdict != "match") | [.verdict,.items,.path,.base.p50,.other.p50,
  .bound.low,.bound.mid,.bound.high,.limit,.p] | @tsv' "$out/candidate/report.json"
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
runner rechecks the server's cipher IDs and revisions after every arm. The two sizes alternate. Every arm starts a new browser, a clean profile, one test extension,
the same window and flags, a real sign-in with PBKDF2 at 600,000 iterations and the local `vault.test` and
`login.test` hosts. No session is copied across arms.

Within an arm the page load, the popup with its typing, and the warm and cold menus with their fills each run three times.
The arm's value is the middle one, or the worst for layout shifts and dropped or long frames. Login, Settings, lock and
unlock run once.

| Path | Observation |
|---|---|
| `login.visibleMs` | Final Log in press to the correct visible total, leading fixture rows and enabled search input in an extension tab. |
| `page.*` | Script-free sign-in page after login. Navigation to load, script, layout plus style, task, JS heap and browser CPU over the load and a 2 s settling window. Heap is read after a forced collection. A separate navigation counts parsed JS and WASM bytes. `scriptBytes` counts Ward by extension URL or execution context. `allScriptBytes` also includes browser scripts and unattributed code. Both are gated. |
| `popup.*` | Real toolbar open over the matching site with the worker awake. The clock starts at `chrome.action.openPopup()` in headless Chromium or at the trusted toolbar press in headed Vivaldi. A pre-document observer measures list readiness, first contentful paint and a usable list confirmed across two frame callbacks, never earlier than FCP. Both navigation-relative and click-relative timings are recorded. Allow 700 ms for settling, layout shifts and long animation frames. |
| `search.*` | Trusted insertions and Backspace through `bank`, `user0042` and `zzz` and back to empty. Each prefix and direction has separate script plus layout work and input-to-confirmed-result timings. The digit denotes resulting length. Each command starts on a fresh animation frame. `state.inputPhaseMs` records actual event timing relative to that frame so the previous key's work and frame scheduling can be checked. |
| `settings.*` | Real Settings and Done clicks. Count missed 60 Hz intervals, worst frame gap and layout shifts over 400 ms per transition. |
| `unlock.visibleMs` | Lock all, observe the locked screen, type the master password, time from Unlock press through the restored usable toolbar list. |
| `menu.warm.*`, `menu.cold.*` | Real field press with the same worker alive, then on a fresh page with its worker explicitly stopped and a new worker verified after the click. Measure host insertion, the visible matching login inside its closed root and 500 ms of motion. Click the verified row after Ward's 400 ms protection. Fill ends only when both previously blank fields have the exact expected values. |
| `direct.*` | Separate disposable profile at 2,000 items only. Reproduce the Blood check's in-memory Bank/Mail fixture, 680×580 popup tab and five batches of nine synchronous `b → bank → user0042 → zzz → clear` cycles. Record every forced-layout time, each query's median and the middle batch's worst sample. The real-vault typing checks above remain mandatory. |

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
