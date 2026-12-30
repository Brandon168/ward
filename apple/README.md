# Ward for iOS • private build

The application, AuthenticationServices provider and Safari Web Extension build
from the same native sources. The only UI bundle is the shared pure-JS build (`apple/shared.mjs`).
The app can replace its copy of that bundle with a newer signed one, see
Updates. There is no web server, account provisioning step or runtime
dependency on a desktop browser. Keep this branch out of the desktop release
until all comparison and device checks pass.

## Reproduce

Use Xcode with the iOS 26.2 or later SDK, Python 3, Node 22+ and the shared
web branch's build output in `dist/shared/`. The deployment target is iOS 18.
From the repository root run

```sh
apple/build.sh
apple/build.sh simulator
apple/test.sh
node apple/Tests/safari.mjs
node apple/Tests/picker.mjs
```

The build downloads the Argon2 reference source once, checks its SHA-256,
uses the portable C backend, and includes its license. For offline builds
prepopulate `apple/.build/argon.tar.gz` with that pinned archive. The project
generator consumes the complete shared bundle, fails if it is missing and
writes `apple/Ward.xcodeproj`. Rebuild it whenever sources or resources change.
The unsigned product is in
`apple/.build/DerivedData/Build/Products/Release-iphoneos/Ward.app`.
The unsigned Simulator product uses Release-iphonesimulator in the same tree.
Both commands check the packaged plists, executable files, shared resources,
and Safari adapter. Neither starts a simulator or installs anything.
If Node runs on another host, generate input with `node apple/Tests/fixture.mjs`,
copy `apple/.build/input.json` to the Mac, run `apple/test.sh --native-only`,
and copy back `apple/.build/output.json` for `node apple/Tests/fixture.mjs verify`.
The output contains synthetic test keys. Keep both files in ignored scratch.

Signing is separate. Override `WARD_ID`, `WARD_TEAM`, `WARD_GROUP`,
`WARD_KEY_GROUP` and `WARD_APP_PROFILE`, `WARD_AUTOFILL_PROFILE`,
`WARD_SAFARI_PROFILE` in a private build environment with signing enabled.
Bundle IDs are the base, base.AutoFill and base.Safari. All three profiles
must already include the same app group and Keychain access group. The app
and AutoFill also require the credential provider entitlement. No team,
identity or profile is checked in. With an external signer, sign each nested
extension with its own expanded entitlements before signing the app.

## Updates

An installed app (build 8 on) replaces its shared page (`dist/shared/`:
list, item, edit, sign-in and two-step screens, their CSS and pure-JS bundle) without a new install. These still need a new app: everything in
Swift (the locked screen, AutoFill and its list, Send, vault, server and
Keychain code), the Safari extension, permissions, icon and signing.
A measured simulator trial with 2,000 logins kept AutoFill's picker native:
native UIKit rendered in 51.5 ms (+0.3 MB extension footprint), whereas a
`WKWebView` loading the shared page took 2,167.7 ms (1,871.8 ms before first
request) and +7.8 MB in the extension process alone before WebKit's separate
WebContent process.

`scripts/ward-ui.mjs` reads its server, folders and key path from
`~/.config/ward-ui.json` or `WARD_UI_CONFIG`
(`{"url","dir","history","key"}`), so none of them is in the repository.
`url` must be HTTPS and serve `dir`.

```sh
node scripts/ward-ui.mjs keygen      # once, writes an Ed25519 key with mode 0600
node scripts/ward-ui.mjs publish     # build dist/shared (apple/shared.mjs), sign, publish, read back
node scripts/ward-ui.mjs rollback    # earlier content again, under a higher version
node scripts/ward-ui.mjs verify      # check what the server hands out
node scripts/ward-ui.mjs settings    # WARD_UI_VERSION, WARD_UI_URL, WARD_UI_KEY for xcodebuild
```

Build an app with those three settings and the same `dist/shared/`. Without
them the app never looks for updates. The app pins the public key. Losing
the private key means a new app before the next update.

* `host-N.json` holds a manifest and its detached signature. The manifest
  names a version, the host version N and the size and SHA-256 of each file.
  Files are stored by hash. `apple/Page/host-version` is N. Raise it with
  every bridge change an older app can't serve. Apps with an older
  N keep reading their own file and never see the new page.
* App/Updates.swift checks one second after the vault opens, or on the
  sign-in screen, over Wi-Fi only. No answer is silent. It verifies the
  signature, host version, order, names, sizes and hashes, then moves the
  complete bundle into place in one rename.
* The app picks a page when it makes a web view, always locked: at launch,
  when it leaves the screen after the vault was open, or on return behind
  the native locked screen. It checks the signature and every
  file again then. Navigation and messages are limited to that one file.
* A page that fails to load, never asks for the list, hangs, or can't draw
  its locked screen or the list is dropped for the built-in copy, and that
  version is never tried again. Publish a fix or roll back under a higher
  version. A mistake inside a later screen isn't noticed. Roll back.
* Versions only go up. A newer app's built-in copy beats an older download.

`apple/test.sh` covers refusal, order, damage and fallback in the store.

## Boundaries

* App/App.swift and App/Session.swift implement the v1 host bridge on the top-level index.html
  of the built-in or verified downloaded bundle only, plus native `haptic` (`{style: "light"|"success"|"error"}`,
  immediate on the main actor without touching vault state), `totp` (`{id}` returning `{code,left,period}`,
  respecting re-prompt), and `delete` (`{id}` soft-deleting editable items via `PUT /ciphers/<id>/delete`,
  respecting re-prompt, updating the encrypted snapshot, republishing AutoFill identities, and returning
  `{deleted: id}`). Structured replies use callAsyncJavaScript arguments.
  The WebView is pinned edge-to-edge (`contentInsetAdjustmentBehavior = .never`), and Core/DuoLayout.swift
  computes iPhone Duo safe-area and iOS 27.1+ occlusion cutout metrics (`--sa-*`, `--duo-rail*`,
  `--duo-band-*`, `data-duo-rail`, and `window.wardLayout?.(metrics)`) on load, fold, rotation, and resize.
  The app disables navigation, uses a nonpersistent store, hides inactive
  content, replaces the web view with a fresh locked one on background once the vault has opened, and
  expires unlocks after two minutes. UI/Gate.swift draws the locked screen
  natively over the loading page, so a cold start never waits for WebKit. On unlock the shield pops
  briefly and the gate fades out once the vault list has painted (skipped under Reduce Motion); locking
  remains completely instant. A wrong master password shakes the field (skipped under Reduce Motion),
  marks its border in Ward error red until edited, and fires an error haptic; successful unlock fires
  a success haptic. A page process ended by iOS is
  replaced the same way. Copies are local to the device and expire after 30 seconds.
* App/SendScreen.swift uses Ward's design tokens from UI/Gate.swift (`bg`, `panel`, `raised`, `fg`, `muted`,
  `line`, `accent`, `ok`, `err`), Ward-styled primary/secondary/danger buttons, a dedicated empty state with
  a New Send button, and a light haptic on Copy link.
* UI/Picker.swift renders AutoFill rows in Ward's phone row layout with a subtle scale-down press feel
  (skipped under Reduce Motion) and a light haptic on tap without delaying credential selection.
* Core/Server.swift uses HTTPS, ephemeral direct requests and a short-lived
  two-step challenge. It supports the two public cloud origins and self-hosted
  origins. Login requires network. Password unlock uses the cached protected
  key. Sync and writes use access/refresh tokens protected with the vault key.
  Updates preserve unknown cipher fields and send lastKnownRevisionDate.
* Core/Storage.swift keeps the snapshot encrypted in the app group with
  complete file protection and backup exclusion. A Keychain device-only
  key protects the outer AES-GCM envelope. The vault key is stored separately
  under current-set biometrics and a device passcode. Password unlock remains
  available in the app. Reverify with the password after 14 days. A file lock
  and random revision prevent stale commits. Mutations and explicit locks
  invalidate outstanding extension tickets.
* AutoFill/Provider.swift publishes identities to the OS. It requires an
  interactive unlock before returning a password, OTP or passkey. When
  biometric enrollment is absent or password verification is due, a native
  secure field accepts the master password, and a wrong one can be retried.
  Cancelling biometrics ends the request. UI/Gate.swift and UI/Picker.swift
  replace each other in one view. Alerts would add their closing animations
  to every fill. The list shows matches for the site or app first, then every
  other login (Core/Finder.swift) with its saved site, and searches them by
  name, username and site. With no match the search field has the keyboard.
  Picking one fills it once and saves nothing. Passkeys are listed only for
  the relying party that asked. Reprompt and hidden-password entries never show.
  A request with no usable site, or for a plain HTTP page, matches nothing
  and still lists everything to pick from. ES256
  assertions bind the OS client data hash and RP. Registration saves a new
  encrypted entry before completing. On 26.2 and later the OS presents
  generated passwords. Saving and updating require confirmation.
* Web/safari.js runs in the extension popup. No always-on content scripts
  or website message bridge. The popup captures the active HTTPS tab's
  top frame once and holds an encrypted selection ticket for up to 60 s.
  Native operations are unlock, lock and fill. Detail uses only the already
  returned summaries. Fill requires a selected row and user activation.
  It rechecks the URL, tab, document nonce, form, visibility and field
  identities, then dispatches input and change events without submitting.
  Modes are form, username and password. The last two act on one focused
  input. Cards and addresses use autocomplete tokens and never fill SSNs,
  passport numbers or license numbers. The provider handles passkeys and OTP.

## Verification and limits

The native test uses random synthetic keys and 500 ciphers made by bw.js,
an in-process transport, temporary storage and an injected biometric read.
It checks login, two-step cancellation and retry, offline unlock, provider handoff,
lock revocation, stale edits, matching, MAC rejection, TOTP, passkey
assertion and a native-to-WebCrypto round trip. It prints warm medians
and p95 over 15 samples per operation. These are native component costs.
They exclude Face ID, keyboard presentation, network and UI. The JS tests
use the project's disposable Chromium harness. The picker test needs a
generated project, loads the shared bundle and substitutes browser APIs.

Before release compare with the reference app on identical isolated hardware
and OS versions, using identical synthetic accounts, item counts, KDF, lock
state and network conditions. Record cold launch, warm list/search, login,
offline password and biometric unlock, sync, credential suggestion to fill,
passkey registration and assertion, OTP, save and Safari per mode. Test
cancellation, background, biometric changes, duplicate prompts, wrong RP,
swapped fields, app-group isolation, light/dark and narrow/wide layouts.
Block release on any slower path, safety loss or feature regression.

On 2026-12-29 the owner waived the reference speed comparison for the private
iPhone build (build 5). Small timing differences do not hold it. The device
checks above still need a real phone.

This branch supports one account, explicit sync and online writes. Saved
addresses match as on the desktop: base domain with the server's equivalent
domains, host, starts with, exact, regular expression and never. The native
test compares every rule with bw.js. Pages must be HTTPS.
Reprompt and hidden-password entries are withheld from fill.
Opening a reprompt item in the app requires native master password
confirmation. This grants access to that item for that unlocked revision
only. Sync, save and lock clear grants. The server policy is preserved.
Generation supports common password rules and declines unsupported constraints.
Safari only targets the top frame. Split flows need a fresh selection on
each page. No private API, automatic submission or silent password update.

## Send

Open Send from the unlocked vault, or choose Share with Send on a Secure Note.
Review the name and text before tapping Create. The recipient sees both.
This makes a separate copy. Edits to the original note do not update it.

On iOS, open an existing Send and choose Edit Send. Save updates the same link.
A file stays attached and cannot be replaced. Private notes stay with the owner.
Set an expiration to stop access before deletion, or disable the Send temporarily.
An existing password stays in place unless you confirm Remove password.
Hide my email hides the sender address. Vaultwarden 1.37.5 rejects verification
by recipient email. Ward leaves restricted Sends read-only in the editor.

In Safari, unlock on an HTTPS page and choose Send beside the lock button.
Use New Send or pick an eligible Secure Note to copy. The popup keeps the
same tab, URL, storage revision and 60-second selection deadline as Fill.
A token refresh changes the revision and requires another unlock. Reopen
the list before retrying a change. Safari copies a link to the system
clipboard. Anyone with the link and any required password can open it.

Choose a nonempty file from an empty text draft. Direct uploads stream
through a temporary encrypted multipart file. Safari also stages encrypted
256 KiB chunks in its temporary directory, removed after creation or swept
at the next transfer after expiry. Free space must cover these copies.
The server enforces size, quota and organization limits. Cloud blob
uploads are unsupported. Delete a Send to revoke the link. A failed upload attempts cleanup,
but check the list after a connection loss or lock during creation.

For the local interoperability check, run apple/test.sh on a Mac first.
Run `node apple/Tests/send.mjs PORT` only against a fresh throwaway
Vaultwarden 1.37.5 on 127.0.0.1 with registration enabled and no SMTP.
It creates a synthetic account, replays the Swift requests, decrypts the
recipient payloads from the native link fragments with bw.js, checks edits and
recipient email rejection, and deletes the test Sends. Discard the server
and its database afterwards.
