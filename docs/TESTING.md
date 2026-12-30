# Testing Ward by hand

The automated checks are in `test.mjs` (see the README). This checklist covers what they can't: the real browser UI.
It was written on Vivaldi on macOS; in Chrome use `chrome://extensions`, and on Windows or Linux read Cmd as Ctrl.

Use a **throwaway Vaultwarden account** first (create one in your server's web vault, here `https://vault.example.com`),
with a few copied logins. Switch to your real account once this checklist passes.

## Install

```sh
git clone https://github.com/Brandon168/ward.git ~/ward   # or: cd ~/ward && git pull
```

1. `vivaldi://extensions` → turn on **Developer mode** → **Load unpacked** → pick `~/ward`.
2. Check the ID is `nnejaecbmnadljdpinaljbdpfcoocain`.
3. Pin Ward to the toolbar. If Cmd+Shift+L does nothing, the browser's own shortcut may win: set it in
   `vivaldi://extensions/shortcuts` (or change the browser's conflicting keyboard shortcut).
4. To keep testing the official Bitwarden extension side by side, leave it installed but turn off its
   autofill/inline menu, so you know which one filled.

After `git pull`, click the reload arrow on Ward's card in `vivaldi://extensions`.

## Send

With a fresh loopback Vaultwarden 1.37.5 (`DOMAIN=http://127.0.0.1:<port>`, `SENDS_ALLOWED=true`) and a free TLS port, run
`SERVER=http://127.0.0.1:<port> FRONT_PORT=<tls-port> node scripts/e2e-send.mjs`.
The Chromium extension uses synthetic data. A separate Node recipient opens the copied fragments.
Check `preview/ward-send.html` in both themes.

- Open Send from the paper plane. Switch unlocked vaults and check each list separately.
  With a protected note, check the master password prompt before **Send a copy**. Change the copy and cancel.
- Create text with a password and one view, then a file. Check that only **Copy link** writes
  the clipboard. Check the view count on reopening and confirm revocation.
- Lock from another window during creation. The draft must disappear without showing or copying a link.
  If interrupted after the server accepts a request, check the list and revoke any incomplete Send.

## Vault screens (More, item actions, offline edits)

With a throwaway Vaultwarden and a free TLS port:
`SERVER=http://127.0.0.1:<port> FRONT_PORT=<tls-port> node scripts/e2e-vault.mjs`. It drives the real popup and checks
the server with Ward's crypto: favorite, folders, collections, Move, Clone, bulk Trash (with the re-prompt), restore,
delete forever, a generated SSH key, an attachment round trip, export (wrong password first), import, vault health,
offline edit, conflict and offline delete. `node scripts/test-standalone-modules.mjs` covers the parsers, crypto and
queue rules offline. Check the `preview/ward-{more,folders,trash,select,move,health,import,export,ssh,ssh-new,pending,
archived}.html` views in both themes. Never try delete forever or import on a real vault.

## Checklist

1. **Log in**: server `https://vault.example.com`. An `http://` address must be refused.
2. **Speed**: open the popup on a site with a saved login. Note how long until the list shows, compared with Bitwarden.
3. **Fill**: popup Fill; Cmd+Shift+L; click into the username field and pick from the menu under it.
   - When the page focuses the field by itself (no click/Tab from you), the list should NOT appear, only one row, "Fill
     with Ward" (0.25.2); click it and the list opens. Esc closes it, and it doesn't come back on that field.
   - On a page asking for a one-time code, the code boxes get no logins and no "Fill with Ward" row (0.25.4).
   - It should look like the popup: rounded, system font, letter avatars, item name over the username; light/dark
     follows the system (Settings > Appearance applies to the popup only).
   - **Keyboard (0.18.0)**: Tab into the username field: the first row is highlighted. ↓/↑ move it, Enter fills it
     (the page doesn't submit), Esc closes the menu. Type a letter: the highlight goes and Enter submits the page as
     usual; ↓ brings it back. The caret stays in the field throughout.
   - **Motion (0.23.0)**: the menu fades in and lifts slightly, and fades out when closed; rows and buttons darken a
     little on press. Turn on Reduce motion (macOS: Accessibility > Display): the menu, save bar, pill and popup views
     appear and go at once.
4. **Save**: sign in somewhere with a login Ward doesn't have → "Save this login for <site>?" → **Save**: the bar says
   **Saved** and leaves by itself, with no window, and the login is in the popup's list (0.25.0; one vault). **Review**
   opens Ward's window instead. Sign in with a changed password for a login you have → "Ward found a login to save" →
   Review save → Update.
5. **Offline**: turn Wi-Fi off, lock (lock button), unlock with the master password, fill. Turn Wi-Fi back on.
6. **Live sync**: with Ward unlocked, change a password for a login on your phone or in the web vault.
   Within a few seconds the popup (reopened) shows the new password, without pressing sync.
7. **Auto-lock**: Settings (popup footer) → Locking, try "5 min idle", then lock the screen (macOS: Ctrl+Cmd+Q; Windows: Win+L): Ward
   should be locked when you come back.
7a. **PIN unlock (0.24.0)**: Settings → Locking → Unlock with PIN → **Set up PIN**, enter a PIN twice and Save. Lock
    Ward (toolbar lock button): the unlock screen focuses the PIN field directly (with **Use master password** in the
    footer). Enter the PIN: Ward unlocks and open-tab menus work at once. Lock again and enter 5 wrong PINs: on the 5th
    try, PIN unlock wipes itself and switches to the master password form with a clear message. Test both modes: default
    ("Require master password on browser restart" ON: cleared after restarting the browser) and OFF (kept across browser
    restarts, Argon2id, master password still required every 14 days).
8. **Touch ID (experimental)**: Settings → Touch ID… → Set up Touch ID. A small window opens and asks for Touch ID
   (maybe twice; on Windows, Windows Hello). Then lock and use **Unlock with Touch ID**.
   - If it fails, press **Copy report** and include it in an issue: it says whether the browser and authenticator
     support WebAuthn PRF for extensions.
   - Auto prompt (0.15.0, in the popup since 0.25.0): lock Ward, then click its toolbar icon. The Touch ID sheet comes up
     over the popup (not when the master password is due, every 14 days: then the password form shows); touch, and the
     popup shows the list. Dismiss the sheet instead: **Cancelled** under the button, the password form below, no second
     prompt. If the browser closes the popup under the sheet, the small Touch ID window opens by itself and asks once
     more; the next time it opens straight away. There, **Use password** opens the password form without asking for
     Touch ID again. No sheet at all: after 4 s the popup offers **Ask in a window**. Settings → Touch ID… → turn off **Ask for Touch
     ID when Ward opens**, lock, and click the toolbar icon: no window opens, the password form shows. Turn it back on.
   - From a page (0.15.2): lock Ward, click a sign-in field and pick **Ward is locked**. Where Ward opens its own window
     (Vivaldi), the Touch ID sheet comes up by itself over that window, with no second window; the button reads
     **Waiting for Touch ID…**. Touch: the window closes, the page is in front and the field's menu lists the logins, with
     nothing filled (0.25.0; the same with the PIN or the master password). Cancel instead:
     **Cancelled** under the button, the password form below, and no second prompt. Leave the window open until Ward
     auto-locks: the unlock screen comes back and does not ask.
9. **Passkeys**: optional; sign in to a site with a passkey stored in your vault. Ward's window says "Sign in to <site>"
   and lists your passkeys for it; **Sign in** answers, **Use device or security key** hands the request to the browser.
   - **Passkey autofill (0.7.0)**: on a site that offers passkeys on its username field (e.g. a site where you saved a
     passkey with Ward), click the username field: Ward's menu shows "Passkey · <you>" first, with no browser
     passkey list on top. Click it: you are signed in, no window. **Use device or security key** at the bottom opens
     the browser's prompt (phone, security key); cancel it and click the field again: Ward's passkey is back.
   - On a site where Ward has only passwords and the passkey is in the browser or on your phone (e.g. chase.com):
     only Ward's menu shows; **Use device or security key** opens the browser's prompt with that passkey.
   - **Passkey pill (0.14.0)**: the site's own "sign in with passkey" button (e.g. a "Verify your identity" step) shows
     Ward's pill centred at the top of the page instead of a window: the login, **Use passkey** and ×. Click **Use
     passkey**: signed in, the pill is gone. With two passkeys for the site, **Other logins** opens the other one and
     "Use device or security key"; a click on a row signs in as that account. × or Esc: the browser's own prompt. Lock
     Ward and press the site's button again: Ward's window opens (it unlocks), not the pill. Creating a passkey still
     opens the window. Check the pill in light and dark (System Settings) on a light and a dark site.
   - Lock Ward and click the field again: the browser's passkey list shows instead. Settings → Passkeys off: the
     browser's list, as before 0.7.0.
10. **Cards / Identities / Notes** (tabs under the toolbar):
    - Add a test card (e.g. `4111 1111 1111 1111`, any future expiry, `123`) and an identity; open a secure note.
    - On a real checkout page, open Ward (it opens on Cards when the page looks like checkout and has no logins),
      press **Fill**: number, name, expiry (dropdowns or `MM/YY`) and security code should fill, including Stripe's
      embedded card box. Don't submit anything.
    - On a shipping/address form, Fill an identity: name, address lines, city, state (dropdown), ZIP, country, phone, email.
    - Items set to "Master password re-prompt" in Bitwarden ask for it before Fill or copying the number/code.
11. **Saving cards and addresses**:
    - On a checkout/address form, type a test card and an address yourself, then submit (a test/sandbox shop, or a
      form that fails safely). Ward's bar says "Ward found a card and an address to save" → Review save → both
      ticked, security code unticked → Save. They appear under Cards / Identities.
    - Submitting the same card/address again offers nothing. Values a page fills in by itself are never offered.
    - **from page** (Cards/Identities tab, on a page with the form filled in) opens a pre-filled new item to review.
12. **Settings → Saving**: turn off "Offer to save cards and addresses" and repeat 11: no bar appears. Turn off
    "Offer to save new and changed logins" and sign in somewhere new: no bar. Sites you pressed **Never** on are
    listed there and can be removed.
13. **New list (0.4.0)**: on github.com (or any site with a login) the site's login is selected with its icons
    visible; click 👤/🔑/code to copy (the icon turns into ✓), Fill to fill. Click another row: it becomes selected,
    nothing is filled. Hover any row for its icons. Copy a password, wait 30 s, paste: empty. The code button is a pie with no
    digits; it empties as the code runs out and turns red for the last 5 s. In a long vault, scrolling to the end of
    the list (or arrowing past the last row) draws the next rows; typing in the search stays instant.
14. **Right-click** a username or password field: Ward → your login → Fill / Fill username here / Fill password here (that
    field only, no sign-in) / Copy …. On an address form, Ward also
    lists your identities (Fill / Copy name, address, email, phone); after clicking a card field (or inside Stripe's
    card box) your cards too. A site with nothing to fill says "No logins for this site".
15. **Settings → Account → Log out** removes the vault (asks "Sure?" first). **Appearance** follows the system unless set.
16. **Generator (0.5.0)**: the dice button in the toolbar → Password: change the length and sets; New gives another;
    Copy, wait 30 s, paste: empty. Passphrase: 5 words by default, separator and Capitalize apply. Username: random word,
    Email with a +tag (defaults to your vault email), Catch-all (asks for a domain). Close and reopen: your choices
    are kept. In Add login, Gen fills with those settings; the dice next to Password or Username opens the generator
    and Use puts the value back into the form. In the split popup open on a sign-up or password-change page: Generator →
    Fill puts the value in the page's new-password field(s) and on the clipboard (0.14.2); submit the form: Ward offers to
    save it (a new login, or "update" when the username already has one). e2e-passkey.mjs step 10 covers it.

17. **Two-step login (0.6.0)**: on a test account, turn on email or a security key in the web vault (Settings →
    Security → Two-step login), then add the vault in Ward. Email: "Enter the code sent to …"; close the popup, get the
    code from your mail, reopen Ward: it is still waiting; enter it. Security key: Use security key opens a small window
    on your server with the browser's prompt; touch the key; the window closes and Ward opens the vault. "Or use"
    switches between the methods the account has. Cancel goes back to the login form.

18. **Match detection (0.7.1)**: save logins for two subdomains of one site (a.example.com, b.example.com). On
    a.example.com both are offered (base domain). Settings → Matching → Host: only a.example.com's login is offered
    there. Edit b.example.com's login, set its URL to Base domain, save: it is offered on a.example.com again, and the
    web vault shows the same match detection. Add URL adds a row, × removes one; an invalid regular expression is
    refused on Save.

19. **Item details and custom fields (0.8.0)**: select a login and press › (or Enter on an item Ward can't fill here):
    every value shows without the edit form. Password, one-time code and hidden fields read •••• until the eye (or a
    click on the dots) shows them; each copy button turns ✓, and a copied password or hidden field is cleared after
    30 s. The globe icon opens the website in a new tab. Edit opens the form; Cancel comes back to the details, Save
    comes back with the new values. In the form, Add field: name, kind (Text, Hidden, Checkbox, Linked) and value;
    save, then check the web vault (or the Bitwarden app) shows the same fields. Remove one with ×. Do the same on a
    card, an identity and a note. An item shared with "Hide passwords" shows its hidden fields as "Hidden by your
    organization" and an edit keeps them.

20. **Locked menu and window placement (0.7.4)**: lock Ward, click a login field: the menu shows "Ward is
    locked" (no logins, no usernames); clicking it opens Ward's popup (or a small Ward window) to unlock. With no
    vault added it says "Sign in to Ward". Unlocked again, the field shows the logins as before. Start a passkey
    sign-in or a save offer: Ward's window opens at the top right of the browser window, not the screen's corner;
    with the browser window across two displays it still opens (where Chrome puts it).
    Unlock with Touch ID from there (0.7.5): close the popup at once and click the field: the logins show, not "Ward
    is locked".

21. **Item details in a window (0.8.1; removed from the UI in 0.16.0: the pane holds every field)**: open a login's details and press the pop-out button (square with an arrow) at the top right: a Ward
    window opens with the same details (brand bar, Edit and Close, no Fill), titled with its name ("GitHub · Ward") in
    the window switcher, and the popup closes. Copy the username, click into a page and paste, switch back (Alt+Tab or
    Cmd+\`) and copy the password: the window is still there. The globe icon opens the site in the browser window and
    the Ward window stays. Edit the login in the toolbar popup (or let a sync change it): the window shows the new
    values. Move the window, close it, open another: it opens where you left it. Lock Ward (or let it auto-lock): the
    window closes. A re-prompt login asks for the master password in the popup only, not again in the window. Reloading
    the window closes it.

22. **Unlock screen and windows (0.9.0)**: lock Ward and open the popup: one vault shows as a card (initial, label,
    email); with Touch ID set up, "Unlock with Touch ID" is the big button, and "or use master password" sits
    under it with the password field and a plain Unlock. Type a wrong password and press Enter: the field turns red and
    is selected, the message says "Wrong master password". While it checks, the button reads "Unlocking…". Two locked
    vaults: both are listed, one password opens them. "Vaults" is the footer link. Resize the popup window wider and taller
    (e.g. 500x560): the screen is centred in it; the vault list fills the height and scrolls inside it, with no second
    scrollbar. Repeat in dark mode. Add vault (from Vaults) and a two-step login (email code) use the same layout.

23. **Cards and addresses from the page (0.10.0)**: on a checkout or address form (e.g. a Skipify paylink:
    "First name", "Last name", "Address", "City", a State dropdown, "Zip code"), click "First name": Ward's menu lists
    your identities (person avatar, name, "First Last · City"). Pick one: every address field fills, the State
    dropdown included, card fields untouched. Click "Card number": the menu lists your cards ("Visa •••• 1111 ·
    03/29"); pick one: number, expiry and security code fill. The login menu on sign-in pages is unchanged. A
    re-prompt identity or card is not listed (use the popup). Locked: "Ward is locked · Unlock to fill your
    addresses". Repeat in dark mode.
    A lone "Profile name" or "Title" box gets no menu; "Name" beside "Email" still does (0.25.5).

24. **Settings → Autofill (0.11.0)**: all five switches are on (Autofill: menu on sign-in fields, on card and address
    fields, number on the toolbar icon, right-click menu; Copying: one-time code on fill). Turn off "Show Ward's menu on
    sign-in fields", reload a login page and click the username: no menu, the toolbar icon still shows the count and its
    Fill works, as do Cmd+Shift+L and right-click. A passkey-autofill page shows the browser's own passkey list. Turn
    off "card and address fields": no menu on a checkout; the popup's Fill still fills. Turn off the number: the icon
    has no count. Turn off the right-click menu: no Ward entry. Turn off the one-time code: Fill on a login with a TOTP
    leaves the clipboard alone. On a login page, Settings → "Block this-site.com": reload, click the username: no
    menu, no save offer after signing in, no Ward passkey window; the toolbar icon still fills. A subdomain of a
    blocked site is blocked too. "remove" undoes it. Repeat the Settings view in dark mode.
25. **Last search and password next (0.12.0)**: on a login page, search for a login, click its username copy, click into the
    page's username field and paste (the popup closes). Within a minute reopen Ward on the same site: the search, type chip
    and selected row are back, the text selected (typing replaces it). After a minute, or on another site: the usual view.
    After the username paste, paste again into the password field: it is the password; paste once more (a login with a TOTP,
    with "copy the one-time code" on): the code. A paste in a tab of another site, or into a textarea or rich-text box, does nothing and leaves it armed (the right paste within 60 s still works). The login's own saved URLs don't matter: search for a login that doesn't match the page, copy its username and paste on the page (also into a field of a cross-origin iframe on it): the password follows. The status line then offers "Add <site> to this login"; one tap adds the page's address to the login, and next time the toolbar icon fills it. A re-prompt login
    never copies its password this way. Settings > Copying > "After pasting a username, copy the password next" off:
    nothing is copied at a paste. The status line under the list says "Password next" after the username copy.
26. **Sign-in cards (0.13.0)**: in an app you trust (first add its address under Settings > Autofill > Sign-in cards; nothing is trusted by default), have it show a sign-in form marked `data-ward-site="adp.com"` with
    `autocomplete="username"` and `"current-password"` fields. Click the username
    field: Ward's menu lists the adp.com logins; pick one: both fields fill. Reopen and use the popup instead: the list
    says "For adp.com" and Fill fills the card. Copy a username in the popup there: no "Add this site" offer; submitting
    the card brings no save offer. Settings > Autofill > Sign-in cards lists the app (type its address, press Add; `app.example.com/x` is stored as `https://app.example.com`, `http://` is refused); remove it: the card
    gets nothing (the app page's own logins, usually none). Add it back with the field. On any other page a form with
    `data-ward-site` behaves as if the attribute weren't there (try a local test page naming a site you have a login for).
27. **Self-update (0.15.1, unpacked install, developer mode on)**: keep Ward's popup open and raise `version` in the
    folder's `manifest.json` (or pull a newer commit). Nothing reloads while the popup is open. Close it and leave the
    vault locked (or stop typing for 5 minutes): within about 5 minutes the extensions page shows the new version, and
    the vault is locked. Put the version back afterwards.
    **Update now (0.23.2)**: raise the version again and open the popup: a banner says "Ward x is ready." Click **Update
    now**: it turns into "Updating…" (disabled), the popup closes, and Ward's popup opens again by itself (if Chrome
    doesn't, click the icon) saying "Updated to Ward x. Unlock to continue." above the unlock screen; with a vault that
    stays open (Never lock) just "Updated to Ward x." Close and reopen: the line is gone. Do the same from the
    pop-out window (Open in a new window): the pop-out comes back. After the automatic reload above, the next open says
    "Updated to Ward x." too.
28. **One-time code from a setup QR code (0.19.0)**: open a page showing a TOTP setup QR code (a site's "set up
    authenticator app" step, or any page with an `otpauth://totp/` QR code). Toolbar popup → the site's login → Edit →
    **Scan** beside TOTP: the field fills with the `otpauth://` link and Scan flashes green; Save, and the login shows a
    running code that matches another authenticator app's. Right-click a field on that page → Ward → the login → **Scan
    QR code for one-time code…**: a Ward window opens on the login's edit form with the field already filled. A page with
    no QR code says "No QR code found"; a plain link QR code says it isn't a one-time code setup. Nothing is saved until Save.
    From the right-click window, switch the browser to another tab and press Scan: it says to switch back and reads
    nothing (0.23.4). A read-only (shared, no-edit) login has no Scan.
    Automated: `xvfb-run -a node scripts/e2e-qr.mjs` captures a real tab and decodes it in Chromium.
29. **One-time code on the next page (0.20.0)**: with a login that has a TOTP secret for a site with two-step sign-in
    (e.g. a GitHub test account), fill it from the toolbar, the shortcut or Ward's menu and sign in: on the two-step page
    the code field fills by itself (and is still on the clipboard). Wait more than 2 minutes before submitting the
    password: nothing is filled. Turn off Settings > Autofill > "Fill the one-time code on the next page": nothing is
    filled. An email or SMS code page is left alone. Automated: `node scripts/e2e-otp.mjs` (the field rules).
30. **Setup QR code spotted on the page (0.21.0)**: unlock Ward, then open a site's "set up authenticator app" page for
    a login Ward holds (or any https page of that site with an `otpauth://totp/` QR code as an image, SVG or canvas and
    a code field). Click into the "enter the code" field: the save bar says "Ward found a two-step setup code to save."
    **Review save** opens the login's edit form with the `otpauth://` link already in TOTP; Save, and the login shows a
    running code. No bar when the login already holds that code, on a site with no login, with Saving offers off, or
    for a QR code that isn't a TOTP setup. Automated: `node test.mjs` (background hand-off, the #qr= form) and
    `xvfb-run -a node scripts/e2e-qr.mjs` (qrspot.js reads an image, an SVG and a small canvas in Chromium).
31. **Sign in after filling (0.22.0)**: on a site's sign-in page, pick a login from Ward's menu: the fields fill and the
    page signs in. Same from the toolbar's Fill and the shortcut. On a two-step page (username first), picking the login
    fills the username and presses Next; pick it again on the password step to sign in. A sign-up form, a form with a
    captcha or another required field empty, and a login that asks for the master password only fill. Settings >
    Autofill: "Don't sign in automatically on <site>" (or the switch off) makes fills on that site fill only; removing
    the site from the list brings it back. Automated: `node scripts/e2e-signin.mjs` (the form rules).

### Automated two-step checks

- Email: run Vaultwarden with mail going to [Mailpit](https://mailpit.axllent.org/) and pass `MAILPIT`:

  ```sh
  docker network create ward-test
  docker run -d --name ward-mail --network ward-test -p 127.0.0.1:8025:8025 axllent/mailpit:v1.33.0
  docker run -d --name ward-vw --network ward-test -p 127.0.0.1:8099:80 -e I_REALLY_WANT_VOLATILE_STORAGE=true \
    -e LOGIN_RATELIMIT_MAX_BURST=100 -e LOGIN_RATELIMIT_SECONDS=1 -e DOMAIN=https://vault.test \
    -e UNAUTHENTICATED_RATELIMIT_MAX_BURST=1000 -e UNAUTHENTICATED_RATELIMIT_SECONDS=1 \
    -e SMTP_HOST=ward-mail -e SMTP_PORT=1025 -e SMTP_SECURITY=off -e SMTP_FROM=vault@vault.test vaultwarden/server:1.37.5
  MAILPIT=http://localhost:8025 node test.mjs --integration
  ```
- Security key: with that container (`DOMAIN=https://vault.test` matters), `node scripts/e2e-twostep.mjs` logs in through
  Ward's real popup in headless Chromium with a virtual authenticator.
- Windows: `node scripts/e2e-windows.mjs` (same container, needs xvfb-run) runs its parts side by side, each in its own
  browser and display (`PART=views|toolbar|page|here|back|save` runs one). It opens the save offers (login, update, card), the passkey
  windows, Touch ID and the popup window at the sizes background.js asks for, with a simulated 28 px title bar (and with
  `REPORTED=0`, a page that can't see it), and checks the lowest button is inside the window; screenshots in `OUT`. It also
  checks the toolbar popup's Touch ID prompt (0.15.0: opened with `action.openPopup`, the switch, a due password, Use
  password not looping back) and the page-opened window's (0.15.2: it asks in the window, a cancel keeps the form, a lock
  while it sits open does not ask, the switch and a due password wait). Chromium here has no Touch ID, so the shim rejects
  the prompt with `NotAllowedError` after 4 s, as a dismissed sheet does; one window gets Chromium's virtual platform
  authenticator (PRF) instead and unlocks by itself with no user activation. The real sheet in Vivaldi is checked by hand
  (step 8). Since 0.25.0: Touch ID in the toolbar popup (`here`: unlock with the virtual authenticator, cancel, the user
  closing the popup, the popup dying under the prompt, the remembered window, one prompt at a time), going back to the
  page after an unlock with the password, PIN or Touch ID (`back`), and saving from the bar (`save`: also a covered and a
  restyled bar, which only open the review window).
- Passkey autofill: with the same container, `node scripts/e2e-passkey.mjs` signs in on a test page from Ward's in-page
  menu and from the passkey pill (and checks both signatures), checks the page's abort, "Use device or security key" and
  Esc on the pill (a virtual authenticator), that a page restyling the pill gets Ward's window instead,
  and fills an address and a card from the menu on a Skipify-like billing form; a blocked site and the menus switched
  off get no menu (it checks which page scripts Chromium has registered).
- Archive (0.29.0): `node test.mjs` checks that the service worker offers and fills no archived login; with
  `--integration` it archives and unarchives against Vaultwarden, checks that a cached entry picks up the change and
  that an edit keeps the item archived. `apple/test.sh` covers the same for the app session, AutoFill identities and
  the picker; `apple/Tests/app-ui.mjs` the iPhone's Archived chip and the chips' fit at every iPhone width.
- Extension-internal peek bridge (0.25.1): `node test.mjs` checks that `wardPeekStatus`, `wardPeekMatches` and
  `wardPeekFill` reject web/content-script senders, never return secrets, honour `reprompt` and blocked sites, enforce
  the tab URL match guard, and invoke `fillTab`.

## iPhone app

`apple/test.sh` (on a Mac) covers the session, vault rules, offline queue, PIN, health, import/export and the native
view model against stand-ins. The screens need a simulator or a phone, with a throwaway account:

1. Sign in, a wrong password, two-step (authenticator, email, security key on a phone).
2. List, chips (Favorites, Folders, Archived, Trash), search; every item type's detail and edit.
3. New item, generator, Send, Select (archive, trash, folder, favorite), restore and delete permanently.
4. Settings: PIN, lock timeout, blocked sites, default match, folders, import and export, Waiting changes.
5. Add a second account, switch, sign out of one. Offline: edit twice, reconnect, check Waiting changes.
6. Foldable poses (closed and open, portrait and landscape), light and dark, Reduce Motion.
7. On a real phone: Face ID, AutoFill and passkeys, the Safari extension, the camera for a one-time code.

The app has no signed page updates any more: every change needs a new build.

## What's not there yet

Ward's in-page menu doesn't open inside a payment provider's small card frame such as Stripe's (it would be cut off
there): use right-click or the popup. Touch ID covers the vaults that were open when you set it up.
See ROADMAP.md.
