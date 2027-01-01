# Roadmap

## Done (2026-11-06)
- Seeded from BW Lite 1d77b9e; own extension ID, name, icon
- CI: guard rails (`scripts/guard.mjs`: permissions, network call sites, URL literals, dynamic code, vendor
  hashes, size budgets), vendored argon2 checked byte-for-byte against npm, Actions pinned by SHA,
  Vaultwarden 1.37.5 integration tests, weekly upstream-watch issue
- Security review of the seed (docs/security-review.md); fixed H1, H2, M1, M3, M5 (auto-lock), L1, L3; mitigated M2
- Auto-lock on screen lock/sleep and after idle
- Touch ID unlock (experimental, WebAuthn PRF), with in-window diagnostics
- Background sync every 5 min and live sync over Vaultwarden's notification hub
- Cards, identities and secure notes: browse, edit, copy, fill checkout and address forms (0.2.0)
- Save offers for typed cards and addresses after a submit; "from page" (0.3.0)
- Settings switches for save offers (0.3.1)
- New UI (option E, inline icons): one list, selection rule, one-click copy; right-click menu; clipboard clearing;
  Settings > Account / Copying / Appearance (0.4.0)
- One-time code button shows only a countdown pie (red for the last 5 s), no digits (0.4.1)
- The in-page login menu and save bar match the popup: system font, letter avatars, name over username (0.4.2)
- Fix: no more console error on every click on pages without a password field (0.4.3)
- The passkey and save windows match the popup: Ward bar, a title that names the site, account rows with avatars (0.4.4)
- Generator: passwords with options, passphrases (EFF word list), usernames; remembered options; Use from the login form (0.5.0)
- Two-step login: email codes, YubiKey, security keys/passkeys (window on the server), method picker, resumes after the popup closes (0.6.0)
- Speed: search ~15x less work per keystroke, in-page menu 3x faster, popup paints ~40% sooner; docs/performance.md (0.6.1)
- Passkey autofill: Ward answers a site's passkey autofill request from its own menu under the field (passkeys first,
  one click signs in, "Use device or security key" hands it to the browser); honours the site's abort; setting (0.7.0)
- Match detection: a picker per URL in the login form (base domain, host, starts with, exact, regex, never) and a
  default in Settings > Matching, e.g. Host so a.example.com's login stays off b.example.com (0.7.1)
- Fix: no more "Cannot read properties of undefined (reading 'sendMessage')" on pages left open while Ward was
  reloaded or updated; the old in-page copy stays quiet (0.7.2)
- Fix: picking a login in Ward's in-page menu fills it on sites whose login popover closes on a click outside it
  (southwest.com); the page no longer sees presses on the menu (0.7.3)
- Locked: a click in a login field shows "Ward is locked" in the in-page menu instead of nothing; it opens Ward to
  unlock. Ward's windows (passkey, save offers, Touch ID, security key) open at the browser window's top right (0.7.4)
- Fix: after unlocking with Touch ID, the in-page menu still said "Ward is locked" until the popup had loaded the
  vault; the service worker now opens the vault's cache itself (0.7.5)
- Item details: the row's open button (or Enter where it can't fill) shows every value without the edit form, secrets
  masked until shown, a copy button per value, open website; Edit from there. Custom fields (text, hidden, checkbox,
  linked) shown and editable for every item type; values an organization hides stay hidden and unchanged (0.8.0)
- Item details in a window of their own (the pop-out button at the top of the details): stays open beside the page for
  copying values one by one, follows edits and syncs, closes when Ward locks or the item is deleted, and opens where
  it was last moved (0.8.1)
- The pop-out button uses the usual square-with-arrow icon; a website's open button is now a globe (0.8.2)
- The search field takes focus when the popup opens, even when the browser builds the popup before giving it focus (0.8.3)
- Design pass (0.9.0): the unlock screen, sign-in, Add vault and two-step login are gates (the brand mark, one column,
  Touch ID as the main action with the master password under "or use master password", Vaults as a footer link, a wrong
  password marked on its field, "Unlocking…" while it runs). Windows wider than the popup fill their width and height
  (the vault list scrolls inside a tall window); the Vaults view and the Touch ID window follow the same button rules
- Cards and addresses from the page (0.10.0): Ward's menu opens under card and address fields too (name, address, city,
  state, ZIP, email, phone; card number, expiry, security code) and lists identities or cards, most recently used first;
  a click fills the whole form. The right-click menu lists identities on https pages, and cards on a checkout (once a
  card field was clicked, or inside a payment provider's frame), each with Fill and copy entries. Forms with floating
  labels, autocomplete="off" and state dropdowns that list names (Skipify's paylink) are recognised
- Settings > Autofill (0.11.0), after Bitwarden, 1Password, Dashlane, Chrome and Safari: switches for the menu on
  sign-in fields and on card and address fields, the login count on the toolbar icon, the right-click menu and the
  one-time code copied on fill (Copying), plus Blocked sites (no menu, save offers or passkey prompts; "Block <site>"
  for the current page). The page scripts moved out of the manifest: background.js registers inpage.js (and menu.js,
  the menu, now its own file) from the switches, so what is off costs a page nothing. No autofill on page load
- Last search kept for a minute (0.12.0; 0.12.1 limits password next to pastes into input fields; 0.12.2 scopes it to the tab's site where the username was copied, any frame, and offers "Add this site to this login"): copy a username, click into the page to paste, reopen Ward on the same site and the
  search, type chip and selected row are back with the search text selected. Copying a username also arms "password
  next": the first paste on an https page puts that login's password on the clipboard (cleared after 30 s), the next
  paste its one-time code. Settings > Copying switch; skipped for re-prompt logins; pastes outside web pages aren't seen.
- Sign-in cards (0.13.0): in a trusted app (Settings > Autofill > Sign-in cards; none is trusted until you add
  its address; 0.13.1 dropped the built-in default) a form marked `data-ward-site="<host>"` gets that site's logins in the in-page menu, Fill and the
  popup's list, and fills the card's fields by their autocomplete roles. Honored only in the app's top frame, by the
  origin Chrome reports; ignored everywhere else. No save offers and no "Add this site" on those apps.
- Passkey pill and split popup (0.14.0): a site asking for a passkey Ward holds gets a pill centred at the top of the
  page (the login, Use passkey, ×; "Other logins" for the site's other passkeys; Esc or × hands it to the browser),
  injected only then (pill.js); the passkey window stays for saving, a locked vault and pages Ward can't script. The
  toolbar popup splits into the list and the selected item's details (passkey row with its creation date), and the
  generator opens as a panel over the details with a coloured value and a strength bar.
- Pill fix (0.14.1): a pill replaced by a newer request can no longer write its stale request back and block the
  tab's next passkey sign-in ("A passkey request is already pending").
- Generator Fill saves (0.14.2): Fill also copies the value (cleared after 30 s like any copied password) and counts as
  typed, so submitting the form offers to save it (a new login for the site, or an update of the one it matches). The
  split popup's search keystroke is back at main's cost: Chrome re-evaluated the `@media (min-width: 400px)` block
  on every layout of the 680 px popup and restyled the whole page each time; the block is plain `:root:not(.popup)`
  rules now, and `:has()` layout selectors became classes on `<main>` (set by `render()`).
- Pill fixes (0.14.3): only a top-frame request gets the pill (its pick is accepted from frame 0 alone, so a child frame's request
  now goes to the window); a pill row is bound to its credential id, so a sync that reorders a login's passkeys can't make
  a click sign with another one (it hands over to the window).
- Pill fix (0.14.4): the pill sits on a plain `div`, not a custom `<ward-pill>` element: a page can register that tag and read the
  closed root (account names) through `ElementInternals.shadowRoot`; nothing can be defined on a `div` (checked in Chromium).
- Menu and save bar fix (0.14.5): same exposure as the pill, closed: the field menu (`<bwlite-menu>`) and the save bar
  (`<bwlite-save>`) are plain `div`s (`data-ward-menu`, `data-ward-save`), so a page can't read their roots (checked in Chromium).
- Windows fit (0.14.6): every window Ward opens for a page (save offers, passkey, Touch ID) refits to its view, measured in the
  page (content height minus viewport height) instead of trusting `outerHeight - innerHeight`, so a title bar or toolbar the
  browser doesn't report (macOS, Vivaldi) can't push the buttons below the fold. `scripts/e2e-windows.mjs` checks it with a
  simulated title bar.
- Touch ID opens by itself (0.15.0): the toolbar popup asks for Touch ID as it opens on a locked vault, unless the master
  password is due (every 14 days; then its form shows). Settings > Touch ID > "Ask for Touch ID when Ward opens" turns that
  off. Use password is there from the first render, and a cancelled system prompt reads "Cancelled" with Use password as the
  next step. `scripts/e2e-windows.mjs` checks the prompt, the switch and that Use password doesn't loop.
- Touch ID opens by itself in the window Ward opens for a page too (0.15.2): the unlock window behind the in-page menu's
  "Ward is locked" row, Unlock Ward… in the right-click menu and the autofill shortcut (where the toolbar popup can't
  open), and the passkey window on a locked vault. There the prompt comes from the unlock screen itself, not a second
  window, so the passkey or the list carries on in that window; the right-click menu and the shortcut now fall back to
  that window as the menu row does. Once per window: a lock while it sits open, a cancelled prompt and Use password keep
  the form. Measured in Chromium (`scripts/e2e-windows.mjs`, virtual authenticator): the request needs no user activation.
- Self-update for unpacked installs (0.15.1): when a `git pull` (or anything else) puts a newer `manifest.json` version in
  the folder, Ward reloads itself (`chrome.runtime.reload`), checked every 5 minutes, at browser start and when the
  system goes idle or locks. It waits while you are mid-task: no Ward popup or window open, no save offer, form draft or
  paste-next from the last 15 minutes, no clipboard clear due, and, with a vault unlocked, 5 minutes without input. Once
  per version, so a folder the browser can't load never loops. A reload clears session storage, so **unlocked vaults lock**
  (unlock again, Touch ID works) and pages already open get Ward's in-page menu back on their next load. The browser must
  be in developer mode (Chromium disables an unpacked extension that reloads without it; checked in Chromium 151).
- Persistent open view and pop-out mini window (0.17.0): in-progress Add/Edit forms are saved in memory-only session
  storage (`draft:popup`, cleared on Save, Cancel, Delete or Lock) so toggling between the page and the toolbar popup to
  copy/paste never loses your work; last search/selection stays for 5 minutes on the same site. An "Open in a new
  window" button in the toolbar popup's top bar and Add/Edit header pops Ward out into a standalone mini window
  (`#popout=`) that stays open beside the page, carries the current site context and draft, and remembers its moved/resized
  bounds.
- Shadow DOM autofill (0.17.1): login fill, the in-page field menu, save-on-submit capture, card/address fill and
  generator Fill now traverse open shadow roots (and closed custom-element shadow roots via `chrome.dom` where
  available), dispatch composed `input` events, and resolve `activeElement`/events across shadow boundaries, fixing
  web-component login forms such as American Airlines (`login.aa.com`'s `<adc-text-input>`).
- Keyboard-first in-page menu (0.18.0): the menu under a field opens with its first row highlighted; ↓/↑ move the
  highlight (the pointer too), Enter fills that login, card or address, Esc closes. Focus stays in the page field and
  the page never sees those keys. Only real key presses in the menu's own field count, Enter passes the same checks as
  a click (400 ms, visible, unmoved, nothing over the row), and typing drops the highlight so Enter submits the page.
  `scripts/e2e-keyboard.mjs` checks it in Chromium.
- One-time codes from a site's setup QR code (0.19.0): Scan beside the TOTP field of a login's edit form, and "Scan QR
  code for one-time code…" under each login in the right-click menu (it opens the login's edit form in a Ward window and
  scans at once), capture the visible tab only on that click (`captureVisibleTab`, allowed by `activeTab`; no new
  permission) and read the code on the device with the vendored jsQR 1.4.0 (Apache-2.0, `vendor/jsQR.js`, hash-pinned,
  loaded only when Scan is pressed). Only `otpauth://totp/` links are taken, kept whole (issuer, digits, period); HOTP
  and authenticator-export codes get a clear message. The code shows in the field until you press Save; pasting a secret
  or an `otpauth://` link still works.
- The one-time code on the next page (0.20.0): after Ward fills a login that has a TOTP secret (toolbar, shortcut,
  in-page or right-click menu), the site's two-step page in the same tab within 2 minutes gets the current code: an
  `autocomplete=one-time-code` field, one short field labelled as a code (OTP, two-factor, verification…), or 4 to 8
  one-digit boxes. `otp.js` is injected only into frames whose URL matches the filled login, watches for the field (also
  when a page swaps its sign-in form in place), and background.js hands the code over once, only to a frame of that
  tab matching the login, within those 2 minutes. Never on a page still showing a password field, an email or SMS code
  field, one already typed in, or a blocked site. Settings > Autofill "Fill the one-time code on the next page" (on by
  default); copying the code on fill is unchanged. `scripts/e2e-otp.mjs` checks the field rules in Chromium.
- Setup QR codes spotted on the page (0.21.0): after a real focus in a one-time code field (top frame, a site Ward holds
  an editable login for, vault unlocked, Saving offers on), background.js injects the vendored jsQR and `qrspot.js` into
  that document only. It reads the page's own images, inline SVGs and canvases (the 12 largest roughly square ones; a
  cross-origin image taints the canvas and is skipped; nothing is fetched or captured), and a new `otpauth://totp/` code
  goes to the save bar ("Ward found a two-step setup code to save."). Review save opens the login's edit form (`#qr=`)
  with the link in the TOTP field, for the login its label names, else one without a code, else the site's first;
  nothing is saved until Save. A code the login already holds is not offered. No new permission; per-page cost ~490 bytes.
- Encrypted text and file Sends, editable secure note copies, view and lifetime limits, passwords and revocation (0.26.0).
- Pass WebAuthn PRF requests straight to the browser and skip `data-ward-ignore` fields (0.25.6): `navigator.credentials`
  calls requesting the `prf` extension go directly to the platform authenticator without Ward intercepting them, and
  inputs marked `data-ward-ignore` get no in-page menu, hint or save offer.
- No identity menu on vague fields (0.25.5): "Profile name", "Title", "Region" and the like get it only when the site tags the
  field (`autocomplete`) or the same form also has an email, phone, first/last name, street, city or ZIP field.
- No login menu, hint or fill on one-time code boxes (0.25.4): one-digit boxes, masked or not, and fields called a code; they
  are left out of saved logins too. A real username or password marked `one-time-code` still gets the menu.
- Right-click > Ward > a login > Fill username here / Fill password here (0.25.3): one value into the field you clicked,
  for pages where Ward can't tell the fields; it never signs in.
- The menu on fields it missed (0.25.2): a username field known only by its label or placeholder ("Email or mobile
  number", "User ID"), a password field labelled "new password" on a sign-in page or shown as text, a field between the
  username and the password; a scroll elsewhere on the page no longer closes the menu. Where the page places the cursor
  itself, one "Fill with Ward" row under the field opens the list. `scripts/e2e-fields.mjs` checks each in Chromium.
- Extension-internal peek bridge (0.25.1): adds `wardPeekStatus`, `wardPeekMatches` and `wardPeekFill` handlers in
  `background.js`, gated strictly to Ward's own extension origin (never content scripts or web pages). Returns lock
  status and matching login metadata (never passwords, TOTP secrets or keys; respects `reprompt` and blocked sites) and
  fills the matching tab via Ward's standard `fillTab` path. Zero bytes added to per-page scripts.
- Fewer windows (0.25.0). Touch ID runs in the toolbar popup itself; where the system prompt closes the popup (a port to
  background.js drops with the prompt pending) Ward asks again in the Touch ID window by itself and goes straight there
  from then on for that browser version (`touchPopup`). Esc, a press on the page, or a browser where a prompt already
  came and went count as the user closing the popup. One prompt at a time across Ward's windows (a Web Lock); typing the
  password withdraws it. An unlock started from a page's locked menu row closes its window, puts the page back in front
  and lists the logins under the field; the tab closed, went elsewhere or has nothing to list: the window stays. That
  also fixes 0.23.5's reopen, which never ran in a real browser: the field's `focusout` as the window lost the focus
  made menu.js forget it. A new login is saved from the save bar in one click (one vault, open) under the menu's click
  checks; the password stays in the extension. Per-page scripts did not grow.
- Pure-JS iOS/Safari shared UI & polish (0.28.0): ported the shared iPhone/Safari web UI (`apple/Page/`, built by
  `apple/shared.mjs` into `dist/shared/`) cleanly onto pure JavaScript with zero WASM/Blood; added Send-only SignalR
  skip (Types 12–14) in `sync.js`; polished the iPhone web UI (icon-only Back/Lock/Send/Show controls, matching filter
  pills for All/Logins/Notes/Cards/IDs, roomier phone rows and typography, split-only selection highlight, copy
  checkmark morph + light haptic, empty-state Clear search / New login actions, live TOTP with SVG countdown ring and
  Build 8 fallback); and added subtle GPU-composited motion across both the browser extension and iPhone web UI
  (single-pane slide in/out, split detail crossfade, gliding filter pill, checkmark morph, password reveal fade,
  spinning Sync icon, subtle press scale; instant lock and non-animated search typing; respects `prefers-reduced-motion`).
- Archive (0.29.0): Bitwarden's per-user `archivedDate`. Archive and Unarchive from an item's details (extension and
  iPhone), an Archived chip to browse and search them, excluded from every list, match, menu, passkey sign-in, iOS
  AutoFill and the Safari picker. An edit sends `archivedDate` back (Vaultwarden unarchives on a PUT without it), and
  the decrypt cache re-reads it because archiving doesn't move `revisionDate`. Read-only shared items can be archived.
- PIN unlock (0.24.0): Settings > Locking > Unlock with PIN wraps each open vault's 64-byte user key with AES-256-GCM
  (AAD = account ID) under a key derived from any non-empty PIN + random 32-byte salt (`pin.js`). Default mode
  ("Require master password on browser restart" ON) uses PBKDF2-SHA256 (600,000 iterations) in memory-only session
  storage (`pinUnlock`), preserved across manual and idle locks while vault keys, cached lists, drafts and hand-offs
  clear (`coord.js` `clearSessionForLock`). Optional persistent mode (switch OFF) stores the wrapped record in
  `chrome.storage.local` with Argon2id (64 MiB, 3 passes, 4 lanes) and enforces the 14-day master password cadence
  (`passwordAt`, never reset by PIN unlock). Both modes wipe PIN unlock after 5 wrong attempts and fall back to the
  master password; zero new permissions and zero bytes added to page scripts.
- Unlocking Ward never leaves an already-open form unfillable until page refresh (0.23.5): `onInstalled` and Autofill
  settings changes re-inject `inpage.js`/`menu.js` into open non-blocked http(s) tabs so reload/update never strands
  content scripts; unlocking notifies active tabs, `menu.js` closes on window blur and reopens with real logins when
  returning to a user-focused locked field (never if filled or unfocused); fallback unlock windows and Touch ID's
  "Use password" keep the originating tab via session `unlockTab` so `For <site>` and Fill work immediately, `entered()`
  loads equivalent domains before rendering the vault, and Touch ID hands toolbar-popup reopening to `background.js`.
- Sign-in-after-fill fix (0.23.3): signin.js only clicks a form's submit button when its label matches SIGN_IN, dropping the sole-button fallback so password-gated confirmation forms (Delete account, Disable 2FA, Confirm transfer) fill without auto-submitting (#1904).
- Review fixes (0.23.4): sign-in stops when a field it filled is cleared at once (#1905), a site on the no-sign-in list is honoured in every frame of the page, not just the top one (#1906), a formless field's submit button is looked up in its own shadow root and only after the field (#1907), a radio group counts as answered when any of its buttons is checked (#1908); Scan reads only the page's own tab, rejects an empty capture and retries a failed QR reader load, and a read-only login has no Scan (#1916-#1918); the network lock now counts script elements (any case, createElementNS too) and tab captures (#1915). After review: the submit-button search climbs through nested shadow roots and compares order within each tree, a read-only login's right-click menu has no Scan (the list keeps a read-only flag), and a sign-in card's no-sign-in check uses its claimed site.
- Update now says what it did (0.23.2): the banner's **Update now** turns into a disabled "Updating…" at once, Ward
  reloads a moment later and opens again where the click was (the toolbar popup, or the pop-out window; Chrome may
  refuse to open the popup, then the next open says it). That open, within 2 minutes, shows "Updated to Ward x."
  in the banner's place, with "Unlock to continue." on the unlock screen the reload left. The quiet automatic reload
  leaves the same line for whenever Ward is next opened. Once each; popup.js and background.js only, pages unchanged.
- Per-page diet (0.23.1): the code every page loads is back from 39.9 KB to 35.1 KB. The sign-in-after-fill submit
  rules (signin.js) go into a frame only after a fill that asks for them, and the save bar (savebar.js) only when Ward
  offers a save; background.js injects both. No behaviour change: the tests and the fill, sign-in, one-time code, QR
  and passkey e2e scripts pass, and the menu fill is timed the same (the sign-in rules arrive after the fill, inside
  the 100 ms it already waited).
- Smoothness pass (0.23.0): the in-page menu, save bar and passkey pill fade and lift in over 140 ms and fade out over
  100 ms (taking no clicks meanwhile); a new popup view enters over 140 ms (never the first paint, so opening stays
  instant); hover, press and focus-visible states are consistent and ease over 100 ms; only opacity and transform move;
  `prefers-reduced-motion` turns it all off. `scripts/perf.mjs` now measures layout shift, long animation frames and
  dropped frames; before and after: no regressions, zero dropped frames (docs/performance.md, docs/design/motion-0.23.0.png).

- Sign in after filling (0.22.0): after a fill you pick (in-page menu, toolbar Fill, shortcut, right-click menu), Ward
  presses the form's sign-in button; on the username step of a two-step page, its Next (the password step signs in
  when you pick the login again there). Only a plain sign-in form: one password field (not sign-up or change password),
  no other required field left empty, values the page didn't clear, and a submit button in the form (or a "Sign in" /
  "Next" button near the fields on a formless page); a form without one is left alone rather than submitted blind.
  Never on page load, never for a login that asks for the master password. Settings > Autofill "Sign in automatically
  after filling" (on by default, as 1Password ships it) with a per-site off list and a "Don't sign in automatically on
  <site>" button for the current page. `scripts/e2e-signin.mjs` checks the form rules in Chromium.
- Parity wave (0.30.0, extension): Trash (restore, delete forever), folders, favorites, collections, SSH keys, clone,
  bulk actions, attachments, Bitwarden JSON/CSV import and export, vault health, Send editing and an offline edit queue
  with a conflict screen. All in modules loaded when opened. Not included: SSO, organization policies and admin,
  Emergency Access, Duo two-step, encrypted export. The queue is sent while Ward is open, not from the background.
- Security fixes adapted from pull requests 27-32 by bobberb (0.30.1, iOS build 14): only web addresses match web pages,
  PIN attempts are counted before they are checked, re-prompt items stay masked in the detail pane and their drafts ask
  first, passkey options are bounded, a removed vault leaves no offline queue, blocked sites cover iOS passkeys, and iOS
  attachment downloads stay on the vault server. Search stays on screen on a closed, upright iPhone Duo
- A re-prompt login asks for the master password before its passkey is used or one is added to it; a login box embedded
  in another site is filled but never signed in by Ward; PIN setup suggests 6 or more characters, any length works (0.30.2)
- Fixes from a security scan (docs/security-review.md, "Scanner pass"): discarding an offline edit while it is sent no longer
  drops another one, nothing of the page's can cover the passkey pill or the menu, off-screen card and address fields stay
  empty (0.30.3); on the iPhone, background syncs no longer hold off the lock and signing in again keeps the PIN

## Next
1. Touch ID works on macOS (Vivaldi, WebAuthn PRF). Polish: cover vaults unlocked later, and name the button for the
   platform ("Windows Hello" on Windows). Try Windows Hello
   (Windows 11 25H2 and Chrome 147 or newer are needed for PRF).
2. Send the offline edit queue from the service worker too, without waiting for Ward to be opened.
3. Security review leftovers: M4 (server-controlled equivalent domains and match types), L2, L4, L5, M6
   (replace Never lock with Touch ID).
4. Cards and identities: card fill in more payment providers' frames as they turn up; Ward's in-page menu
   inside a payment provider's small card frame (it would be cut off there, so it doesn't open; right-click covers it).
5. Browser behaviour test in CI: headless Chromium with the extension, a local https test site and an
   egress-logging proxy that fails on any request to an unexpected host.
6. Faster per-page code: a tiny loader that pulls in the menu only when a login field appears (0.11.0 already leaves
   menu.js off pages where the menus are switched off or the site is blocked).
