# Ward vs Bitwarden: speed, memory, CPU and package size

## Browser extension

Measured with [`scripts/bench.mjs`](../scripts/bench.mjs) on 2026-12-30. Raw numbers:
[benchmark-results.json](benchmark-results.json).

| | Ward 0.30.0 | Bitwarden 2026.11.3 | Ratio |
|---|---:|---:|---:|
| **Popup: open to list** (median of 10) | **32 ms** | 492 ms | 15× faster |
| **Login: "Log in" click to list** (key derivation, login, full sync; 1 run) | **0.6 s** | 3.7 s | 6.0× faster |
| **Code added to every page** | **39 KB** | 1,913 KB | 50× less |
| **Script time added per page load** | **+1.2 ms** | +78.9 ms | 66× less |
| **Main-thread time added per page load** | **+3.7 ms** | +122.2 ms | 33× less |
| **Browser memory added** (whole browser, idle, unlocked) | **+32 MB** | +133 MB | 4.2× less |
| **Extension process memory** (idle, unlocked) | **41.7 MB** | 123.7 MB | 3.0× less |
| **Background worker JS heap** (after garbage collection) | **1.2 MB** | 19.3 MB | 16× less |
| **Popup JS heap** | **2.6 MB** | 111.8 MB | 43× less |
| **CPU per popup open** (extension process) | **0.09 s** | 1.01 s | 12× less |
| **CPU while idle for 2 min** (extension process) | **0.12 s** | 0.33 s | 2.8× less |
| **Download size** (unpacked) | **1.4 MB**, 48 files | 113.7 MB, 212 files | 78× smaller |

As an image: [light](ward-vs-bitwarden-light.png), [dark](ward-vs-bitwarden-dark.png)
(`node scripts/compare-image.mjs`, from [benchmark-results.json](benchmark-results.json)).

"Added" figures are compared with the same browser with no extension (page script time 0 ms, main-thread time
10.2 ms per load, browser memory 274.8 MB).

## Native Swift iOS (Build 11)

Verified on 2026-12-30 with `apple/test.sh` (1,554 native checks passing) and Xcode 27.2 Release device build
(`Ward 0.1.0`, Build 11, embedding the app, AutoFill credential provider, and Safari extension). Raw summary in
`ios` of [benchmark-results.json](benchmark-results.json).

| Metric | Ward iOS 0.1.0 (Build 11) | Bitwarden iOS | Notes |
|---|---:|---:|---|
| **Signed IPA size** | **2.92 MB** (2.80 MB unsigned) | 132.1 MB | **45× smaller** |
| **2,000-login AutoFill search** | **0.36 ms** | — | Manual pick across 2,000 logins |
| **Password unlock** (median / p95) | **15.04 ms** / 15.11 ms | — | Native Swift + CryptoKit |
| **List 500 items** (median / p95) | **26.61 ms** / 27.32 ms | — | Decrypt and list 500 ciphers |
| **AutoFill credential fill** (median / p95) | **0.007 ms** / 0.011 ms | — | Sub-millisecond fill |
| **Passkey assertion** (median / p95) | **0.17 ms** / 0.17 ms | — | Native WebAuthn signing |
| **Open protected cache** (median / p95) | **0.21 ms** / 0.23 ms | — | Protected local cache open |
| **Provider handoff** (median / p95) | **3.55 ms** / 3.60 ms | — | Synthetic biometrics handoff |
| **Native test suite** | **1,554 checks passed** | — | `apple/test.sh` (parity, Duo 5-shape layout, AutoFill, Send, TOTP, offline queue) |

## Attack surface

Read from each extension's `manifest.json` and shipped files (`surface` in [benchmark-results.json](benchmark-results.json)).

| | Ward 0.30.0 | Bitwarden 2026.11.3 |
|---|---|---|
| Browser permissions requested | **9** | 16 + 2 optional |
| Files any website can load from the extension (`web_accessible_resources`) | **0** | 8 |
| Runs inside local files (`file://`) | **No** | Yes |
| Code injected into every page | **39 KB** | 1,913 KB |
| What ships | **Its readable source, no build step, plus 1 vendored library** (hash-wasm, checked against npm in CI) | 53 MB of minified JS and WebAssembly (built from open source) |

Bitwarden has independent security audits; Ward has had its own reviews ([security-review.md](security-review.md)).
Less code is not proof of safety, but it is less to attack and less to review.

## Setup

- One throwaway [Vaultwarden](https://github.com/dani-garcia/vaultwarden) 1.37.5 account (PBKDF2, 600,000 iterations)
  with 500 logins, behind a local TLS proxy (Bitwarden only accepts https servers). Every other host is blocked, so
  neither extension reaches the internet.
- Chromium 156 headless (Debian 13), a fresh profile per extension, one extension at a time. Each extension is logged
  in through its own UI. Machine: a Linux VM, so absolute numbers are slower than a laptop and somewhat noisy.
  The ratios are the point.
- **Popup**: the extension's popup page opened in a tab (headless Chromium has no toolbar), timed from navigation
  to the first rows of the vault list, vault unlocked.
- **Per page**: a plain sign-in page (email and password field), loaded 10 times. "Code added" is every script the
  extension parsed in that page; script and main-thread time come from Chromium's performance counters.
- **Memory**: proportional set size (PSS) from `/proc`, median of samples every 10 s during 2 idle minutes with the
  vault unlocked. CPU is user + system time from `/proc`.

## What this does and doesn't say

- Bitwarden still does more for enterprise and team deployments (SSO, organisation administration, enterprise
  policies, and more). Ward focuses on everyday personal and family vault use (search, fill, passkeys, TOTP, cards,
  identities, SSH keys, Send, folders, generator, save prompts, two-step login, and native Swift iOS) with as little
  weight as possible on every page and in the background.
- One machine, one run. Expect different absolute numbers on yours; rerun it to check.

## Reproduce

```sh
docker run -d --name ward-vw -p 127.0.0.1:8099:80 -e I_REALLY_WANT_VOLATILE_STORAGE=true \
  -e LOGIN_RATELIMIT_MAX_BURST=100 -e LOGIN_RATELIMIT_SECONDS=1 vaultwarden/server:1.37.5
# The Chrome Web Store build of Bitwarden, unpacked into its own folder
mkdir -p ~/bitwarden-ext && curl -sSL -o ~/bitwarden.crx 'https://clients2.google.com/service/update2/crx?response=redirect&prodversion=151.0&acceptformat=crx2,crx3&x=id%3Dnngceckbapebfimnlniiiahkandclblb%26uc'
(cd ~/bitwarden-ext && unzip -q ../bitwarden.crx)   # warns about the CRX header; that's fine
node scripts/bench.mjs --bitwarden ~/bitwarden-ext     # about 10-15 minutes; CHROMIUM=/path/to/chromium if needed
```

Options: `--items 500`, `--runs 10`, `--idle 120` (seconds), `--only ward|bitwarden|none`, `--debug` (screenshots
in `bench/`). Restart the Vaultwarden container between runs if registration starts returning 429.
