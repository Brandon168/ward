# Performance

Ward should feel instant. `scripts/perf.mjs` measures the moments a user feels, in headless Chromium against a
throwaway Vaultwarden with a 2,000-item vault: the real toolbar popup opened over a sign-in page that has a saved
login, each search keystroke, the in-page menu after a click (with the service worker awake and asleep), Fill from
that menu, and unlocking. Since 0.23.0 it also measures smoothness: layout shift (CLS, the worst open) and long
animation frames (> 50 ms) while the popup opens and lists (`popup.cls`, `popup.longFrames`, `popup.worstFrame`), and
missed 60 Hz frames while a popup view animates in (`viewMotion`: Settings and back) and while the in-page menu appears
(`menu.warmDropped`, `menu.coldDropped`, with the longest frame gap).

```sh
docker run -d --name ward-vw -p 127.0.0.1:8099:80 -e I_REALLY_WANT_VOLATILE_STORAGE=true \
  -e LOGIN_RATELIMIT_MAX_BURST=1000 -e LOGIN_RATELIMIT_SECONDS=1 vaultwarden/server:1.37.5
node scripts/perf.mjs --items 2000 --runs 9      # results in bench/perf-2000.json (about 6 minutes)
```

## Results (0.6.1, 2026-11-07)

0.6.0 and 0.6.1 measured back to back on the same 4-vCPU Linux VM. A laptop is several times faster in absolute terms.

| | 0.6.0 | 0.6.1 |
|---|---:|---:|
| Search: work per keystroke (script + layout), worst | 76–110 ms, 151 ms | **5.5 ms, 9 ms** |
| In-page menu after a click, service worker awake | 52 ms | **16 ms** |
| In-page menu, service worker asleep (it starts) | 188 ms | **86 ms** |
| Fill from the in-page menu | 8.8 ms | **8.5 ms** |
| Popup: list in the page, from the popup's start | 150 ms | **79 ms** |
| Popup: first paint, from the popup's start | 172 ms | **104 ms** |
| Popup: click to first paint (an empty popup: ~320 ms) | 445 ms | **374 ms** |
| Elements in the popup | 944 | **204** |
| Unlock with the master password (600,000 PBKDF2 iterations) | 142 ms | 142 ms |

Most of a popup open is now the browser's: creating the popup takes ~265 ms on this machine before any of Ward's
code runs, and an empty extension popup paints 52 ms after it starts. Ward adds about 50 ms on top: loading its
modules (~17 ms, mostly bytes: `bw.js` and the suffix list), storage and the startup lock (~14 ms), and drawing.

0.7.0 (passkey autofill) against 0.6.1, five back-to-back runs each (500 items, alternating order): warm in-page
menu 14.3 → 14.3 ms, asleep 75.7 → 79.9 ms (within run-to-run spread; lower in the reversed runs), Fill 8.0 → 7.7 ms,
popup list 71.5 → 70.4 ms. The menu asks for passkeys only on pages whose passkey request Ward holds.

0.11.0 (Settings > Autofill; inpage.js and menu.js registered from Settings instead of the manifest) against 0.10.0,
alternating runs with 15 rounds each (50 items) on a busy VM: warm in-page menu 17.6 / 24.5 → 16.2 / 16.7 ms, Fill
from the menu 7.8 / 10.0 → 7.4 / 8.8 ms, asleep within run-to-run spread (72–119 ms both). With the menus off a page no
longer runs the menu's code at all, and a blocked site gets no Ward page script besides the passkey bridge.

0.14.0 (split popup, 680 px wide) against 0.13.1, same box and 2000-item vault, `scripts/perf.mjs`: a search keystroke
(script + layout, median) 6.7 / 5.6 / 1.4 ms on 0.13.1 ("bank", "user0042", "zzz") but 9.4 / 8.5 / 5.0 ms on 0.14.0. A
trace (`devtools.timeline`) showed the cause: a whole-document style recalculation (every element, ~1 ms) in the frame after
every keystroke, which 0.13.1 doesn't have. Chrome lays a popup out at a small size first, so the `@media (min-width:
400px)` block flipped on every layout of the now 680 px popup and restyled everything. With the block turned into plain
`:root:not(.popup)` rules (and the `main:has(> .split)` selectors into classes on `<main>`): 6.2 / 5.0 / 1.7 ms, the
list in the page 77 → 57 ms. Not the detail pane: it already waits for a pause in typing.

## What made the difference

- **Matching a page against the vault** no longer parses every saved URL: base domains are worked out when the vault
  is decrypted and stored with each cached login (tagged with the suffix list version; anything else is recomputed),
  the page is parsed once per lookup, plain `https://host/` URLs skip `URL` (fuzz-tested against it), and lookups
  are cached. Equivalent-domain groups are stored as base domains at sync.
- **The Public Suffix List** ships in lookup form (ASCII, split by rule kind) and is built on first use: from
  ~7–14 ms per popup or worker start to ~2 ms.
- **The list** draws 30 rows, then more as you scroll; a row's buttons are built when it is hovered or selected.
  This site's logins, recent items and search text are worked out once per view, not per keystroke.
- **Startup** reads only what it needs inside the startup lock, and creates `Intl.Collator` (locale data, ~9 ms in a
  fresh service worker) and the generator's word list only when they're used.

## Tried and dropped (measured)

- `<link rel="modulepreload">` for the popup's modules: no gain (A/B, 10 rounds).
- Loading the generator and its word list only when opened: ~3.5 ms, but needs a dynamic `import()` exception in the
  guard rails. Not worth it.
- Splitting the suffix list out of the startup path: it's needed to find this site's logins, which the popup shows first.

0.23.0 (smoothness pass: open/close motion on the menu, save bar and pill, hover/press states, view-enter motion in the
popup) measured as a change on top of 0.19.0 (before 0.20.0-0.22.0 landed), two alternating rounds each on one throwaway sbx VM (2000 items, 9 runs; medians, round 1 / round
2). No dropped frames, no long animation frames and no layout shift on popup open in any run, before or after.

| | 0.19.0 | 0.19.0 + this pass |
|---|---|---|
| Popup: list in the page | 44.7 / 39.6 ms | 39.2 / 49.0 ms |
| Popup: first paint | 56 / 56 ms | 52 / 56 ms |
| Search: work per keystroke, "bank" | 3.8 / 3.5 ms | 3.9 / 3.4 ms |
| In-page menu, awake / asleep | 8.6 / 7.7, 54.8 / 53.7 ms | 7.4 / 9.0, 58.3 / 56.3 ms |
| Fill from the menu | 7.5 / 5.9 ms | 6.3 / 5.0 ms |
| Unlock | 213 / 219 ms | 215 / 221 ms |
| Dropped frames: view change, menu appearing | 0, 0 | 0, 0 |
| Layout shift: popup open; view change | 0; 0.077 | 0; 0.0004 |

Every difference flips sign between rounds (run-to-run spread). The 0.077 on a view change is the toolbar popup's width
change between the split list (680 px) and the centred 560 px column of other views; the 140 ms enter now covers it.

## Budgets for changes

Run `scripts/perf.mjs` before and after a change to the popup's start, the list, matching (`bw.js`), or the service
worker's menu path. On the reference VM: a search keystroke stays under 8 ms of work, the warm in-page menu under
20 ms, and the popup's first paint doesn't move by more than a few ms. Smoothness: no dropped frames while a view or the menu
animates in, no long animation frames and CLS 0 while the popup opens. A regression needs a reason in the commit.

## The speed gate (CI)

Every push that changes code runs `scripts/perf-gate.mjs` in its own CI job (`perf`, about 4 minutes, beside the tests).
It makes one 500-item vault, then runs `scripts/perf.mjs` (5 runs) on the pushed commit and on the build before the push, in
alternating rounds on the same runner, loading both builds with the pushed commit's harness. It judges the median over
rounds against `scripts/perf-thresholds.json`:

- **Against the previous build**: a timing (popup click, list, first paint, script, layout; search work per keystroke;
  in-page menu awake, asleep, Fill; unlock) fails when it is worse by more than 25% **and** by more than 3 ms. Both, so
  a 1 ms metric can't fail on noise and a 300 ms one can't hide a real 60 ms loss.
- **Must be 0**: dropped frames while a popup view and the in-page menu animate in, long animation frames and layout
  shift while the popup opens. Layout shift on a view change stays at or under 0.1.
- **Hard ceilings**, against slow drift that no single commit shows: about 2× the slowest CI runner seen today (runners
  differ by ~1.5×: first paint 40–66 ms across five jobs) (search work 10 ms, warm menu 20 ms, first paint 120 ms, list 100 ms, asleep menu 75 ms, Fill 12 ms, unlock 210 ms, click
  650 ms).

Over a threshold, it runs one more round on each side and judges again on all rounds, so one noisy round can't fail
a push. The job summary shows the table; `gate.json` (artifact) has every round. 2,000-item runs stay manual
(`node scripts/perf.mjs`).

**Weekly drift check.** Each push is only compared with the push before it, so ten pushes that each add 10% pass one
by one. A scheduled CI run (Mondays 09:17 UTC, or `gh workflow run ci.yml`) runs the same gate with `--base baseline`:
main against the build pinned as `baseline` in `scripts/perf-thresholds.json` (0.23.1, `ba77f9a`), with the same 25% and
3 ms rule. Move the baseline forward only in its own commit, with the reason.

When the gate trips, fix the cost first. If it is accepted (a feature worth the milliseconds), the commit says why and
updates `scripts/perf-thresholds.json` in the same commit.

Proof, 2026-12-10: current main passed (run 48672281213); the same code with a 5 ms busy loop added to each search
keystroke failed on all three search metrics (+88–275%; also over the 8 ms search ceiling it had then) after the re-run,
and on nothing else (run 48672285694). The first run on main passed too (run 48673318447, a faster runner: first paint
40 ms, search 3.2 ms), which is why the search ceiling went from 8 to 10 ms.

0.23.0 (`58b7208`) on GitHub's ubuntu-latest runners, 500 items, medians over 2–3 rounds of 5 runs, five jobs (0.20.0 to
0.22.0 were never timed on their own; this covers them):

| | ms |
|---|---|
| Popup: click to first paint (mostly the browser's) | 305–331 |
| Popup: list in the page / first paint | 33–52.8 / 40–66 |
| Search: work per keystroke, "bank" / "user0042" / "zzz" | 3.15–4.7 / 3.1–4.85 / 1.25–1.6 |
| In-page menu, awake / asleep | 6.8–9.5 / 24.9–36.5 |
| Fill from the menu | 4.3–5.7 |
| Unlock (600,000 PBKDF2 iterations) | 75.5–105 |
| Dropped frames, long frames, layout shift on open and on a view change | 0 |

Size budgets: `scripts/guard.mjs` also fails a commit that both raises `pageScriptsBytes`/`firstPartyJsBytes` and
changes shipped code (checked for uncommitted changes, for HEAD, and in CI for every commit of a push), so a feature
can't quietly raise the budget it needs. A needed raise is its own commit, with its reason in the log above `BUDGET`.
