# Ward Blood candidate

Use a bootstrapped Vein 0.4.17 checkout at
`be1d4ff55de9d6aabcc739f6ae0323cf46b4f228` with its Blood 0.0.23
and WebAssembly linker. The build runs offline.

```sh
export VEIN_HOME=/path/to/vein
scripts/ward-blood.sh test
scripts/ward-blood.sh
node scripts/ward-blood-check.mjs --compare
```

Load `dist/chromium/` unpacked in an isolated Chromium profile. It has
the original manifest, extension ID, popup.html and permissions. Do not
install it beside an existing Ward profile. The builder copies the guard
inventory and runs the unmodified guard on the output. The repository's
root extension and pack.sh still build the 0.25.6 reference. Running
pack.sh clears dist, so build this candidate afterwards.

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
* `scripts/ward-blood-pack.mjs` binds to narrow sections of the reference
  popup and worker. Recheck the hooks when rebasing. The original browser
  protocol code, WebCrypto, sync, session locking, fill authorization,
  passkeys, OTP and injected page scripts stay in place. The worker only
  instantiates WASM on a save decision. No page receives the native bridge.

## Verification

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
individual flows by passing `twostep`, `passkey` or `windows`. The passkey
check uses the autofocus hint introduced in 0.25.2, as in e2e-fields.
The unmodified 0.25.6 test still expects an absent menu container.
