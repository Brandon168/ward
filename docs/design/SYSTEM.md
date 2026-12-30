# Ward design system

Ward must look and behave like one product everywhere it shows up. This file is the reference for every UI change.
If a change needs something this file doesn't cover, add it here in the same change, rather than inventing a
one-off. The chosen direction is mockup option E (`ward-ui-mockups.html`); `ward-0.4.0-*.png` show it shipped.

## Surfaces

| Surface | Where | Styles |
| --- | --- | --- |
| Toolbar popup: vault list, edit, settings, vaults, unlock | `popup.js` views | `popup.css` |
| Extension windows background.js opens for a page: passkey sign-in and save, login/card save offers, Touch ID; an item's details or full Ward in a mini window | `popup.js` (`#pk=`, `#save=`, `#touch=`, `#item=`, `#popout=`, `#qr=`), `body.window` (except `#popout=`) | `popup.css` |
| In-page UI: menu under fields, save bar (a login, a card, an address, a two-step setup code) | `menu.js` (the menu), `savebar.js` (the bar), closed shadow roots | `THEME` in `inpage.js` (menu.js uses it), a copy of the popup's tokens |
| The passkey pill: a site asks for a passkey Ward holds | `pill.js`, injected into the page's top frame only then, closed shadow root | its own copy of `THEME`, `PALETTE` and the icons it uses |

| The iPhone app | `apple/App/Views/` (SwiftUI), `apple/UI/Gate.swift` (locked screen) | `apple/App/Views/WardTheme.swift`, the same token colours |

All of them use the same tokens, type, avatars, rows and buttons. There is no third look.

## Tokens

Defined once in `popup.css` `:root` (dark) and `:root[data-theme="light"]`. Use the variables; never hard-code a
colour in a view. The only literal colours are the avatar palette and the vault colours below.

- Colour: `--bg`, `--panel` (inputs, hovered rows), `--raised` (buttons, selected rows), `--fg`, `--muted`, `--line`,
  `--accent` (the one accent; primary buttons, focus), `--on-accent`, `--ok`, `--err`. A generated value colours its
  digits `--accent` and its symbols `--err` (`.genout .d`, `.s`); the strength meter is `--err`, `--accent`, `--ok`.
- Shape: `--radius` 8px for controls; 10px for rows and the search field; 12px for the in-page boxes; 7px avatars. The
  passkey pill alone is fully round (999px): its bar, its mark and its buttons.
- Type: system font, 13px/1.4 body; h1 15px/650; small and labels 11.5px; section and group headers 10.5 to 11px
  uppercase, letter-spaced, muted.
- Spacing: 12px window padding; 6, 8 or 10px gaps.
- Avatars: 28px rounded squares, white initial on `PALETTE[hue(name)]` (`popup.js`); cards, identities and notes use
  their icon. The detail pane's head uses the same avatar at 40px (`.av.big`, 10px radius, `avatar(i, true)`). A new login's avatar uses the name it will be saved under, so it matches the vault later.
- Vault colours: `COLORS` in `popup.js`, one per vault by order.
- Light and dark are both first-class. Check every change in both.

`inpage.js` can't load `popup.css` (it renders inside the page), so it carries a copy of the colour tokens, and
`menu.js` a copy of `PALETTE`; `pill.js` copies all three (and the icon paths it draws). `node test.mjs` fails if the
copies drift ("design tokens in step").

## Components (`popup.css`)

- Buttons: default (`--raised`), `.primary` (at most one per view, the expected action), `.link` (quiet text action),
  `.quiet` (icon or small text, no border), `.danger` (destructive, pushed right). Icon-only buttons need a `title`.
  `.block` makes a button full width (a gate's way in, a prompt's main action). While a button's action runs, `run()`
  takes its label for the time ("Unlocking…", "Logging in…"), so the wait names what is happening.
- Action rows: `.inline`. Order is primary first, then secondary, then the way out ("Cancel", "Not now"); a `.link`
  escape hatch or `.danger` goes last, pushed right (`.link.end` or `.danger`). Use `.inline.wrap` where labels can
  overflow 380px.
- Lists: `.list` of `.item` rows: avatar, `.info` (`b` name, `small` detail), then actions. In the vault list the
  actions float in `.acts` and show on hover or selection (in the split view on hover only: the details pane holds the selected item's); in prompts (`.item.choice`) they are always visible.
- Views: one `h1` title (`title()`), optional `h2` sections, `.muted` helper text, `.err` under the form. A wrong
  master password marks its field with `aria-invalid="true"` (the border turns `--err`) and selects it, so typing
  replaces it (the unlock screen; other fields keep their error line under the form).
- Gates (`gate(heading, lede, ...)`): the views that stand between the user and Ward: the unlock screen, sign-in
  (first run and Add vault) and the two-step prompts. One centred column, at most 320px: the brand mark (`.mark`, the
  shield on an accent tile), the title, one muted `.lede` line, then the parts. Who is signing in is a `.who` row
  (avatar, name, detail line; panel background, 10px radius); several locked vaults are one `.who` each under an `h2`.
  The way in is one `.block` button, and it is the only accent button in the view. With Touch ID, Touch ID is that
  button and the password form sits below an `.or` divider ("or use master password"), its Unlock is plain. The way
  out is a `footer` of `.link`s (Vaults, Skip, Cancel, Send the code again), centred. In a window wider than 400px the
  gate is centred in the window, vertically too (`popup.css`, `main.has-gate`, set by `render()`). In the Touch ID window
  a cancelled system prompt (`NotAllowedError`) is a choice, not a fault: its line reads "Cancelled" in `.muted`, with
  Use password as the primary button and no Copy report; any other failure keeps the red `.err`, Copy report and Try again.
  The gate asks for Touch ID itself, in the toolbar popup and in a window Ward opened for a page: the button is disabled
  and reads "Waiting for Touch ID…", and a cancel is the same "Cancelled" `.muted` line under it, above the divider. In
  the popup, when no prompt has settled after 4 s, that line offers a way out: "No Touch ID prompt? Ask in a window"
  (`.link`). The Touch ID window is for setting it up and for browsers whose popups close under the system prompt.
- The toolbar popup is 680 x 580 (`:root.popup`, marked by `theme.js` before the first paint from
  `chrome.extension.getViews({ type: 'popup' })`). Its vault view is split (below); every other view is one column,
  560px at most, centred (`@media (min-width: 400px)`), and a long one scrolls the popup. Tabs at least 600px wide
  split too; narrower ones keep the one-column list (`splitView()`), filling the window's height with the list
  scrolling inside it, so a window never shows a second scrollbar. The windows Ward opens for a page (`body.window`)
  keep their own width and content height (`fitWindow()`). Check a change in the popup (680 x 580), at 380px and at
  500x560.
- Split vault view (`vaultView()`, `.split`): the bar across the top (brand, the search field, then the icon buttons:
  Send, New item, Generator, Sync, Lock, Settings, and Open in a new window when in the toolbar popup); under it the list on the left (`.side`, 300px: chips, groups, rows,
  the status line and the vaults footer) and the selected item's details on the right (`.pane`), divided by `--line`
  rules, each scrolling on its own. Something is always selected: this site's best login, else the first row; arrows
  move the selection, Enter fills (or opens what can't be filled), as in the one-column list.
- Detail pane (`.pane .detail`, `showDetail()`): built from the list's own entry when the selection changes, never
  per keystroke while it stays, then redrawn from the full item (one cipher decrypted: custom fields, notes, password
  history), so the pane holds every field and scrolls (0.16.0; no pop-out, no "All details"). Head (`.bar.dhead`): the
  big avatar, the name as `h1`. Then one action row: Fill (primary, when it can fill here), Edit (primary otherwise). Then the fields in one
  card (`.details.card`: the item details' `.kv` rows inside a `--line` border, 10px radius, rows divided by `--line`),
  and a muted "Last edited Mon D, YYYY" line. Notes stay encrypted until their eye or copy is pressed. A re-prompt
  item shows nothing secret until its re-prompt is answered: its eye and copy ask for the master password
  first, and the pane shows its values (masked) for the rest of that popup.
- Other ways to do the same step (two-step methods): one `p.muted.switch` line, "Or use" followed by `.link` buttons.
- Generated values: `.genout`, a monospace panel box (`--panel`, `--line`, 10px radius) that selects as a whole; a
  password or passphrase colours its digits and symbols (`paintValue()`). Under it the strength meter (`.meter`, a 4px
  `--line` track filled by bits of randomness: `--err` under 60 bits, `--accent` under 90, `--ok` above; hidden for
  usernames), then the muted bits line. Tab rows that switch a view's mode reuse the vault list's chips
  (`nav.kinds`, `button.on`).
- Generator panel (`genPanel()`, `.genpanel`): in the split view the Generator button slides a panel over the detail
  pane from the right (0.18 s, none with reduced motion); the list stays usable beside it. A `.bar` with the title
  "Password generator" and a close icon (× or Escape), one action row: Copy, the `.quiet` regenerate icon (`redo`), and
  Fill (primary, pushed right) only when the page the popup was opened on has a password field to fill (asked once as
  the panel opens; a username is never filled); then the value, the meter, the type chips and the options. Without
  Fill, Copy is primary. Fill writes the value into the page's own top frame (in a form with several password fields,
  not the current password), copies the value to the clipboard (cleared like any copied password), counts it as typed (so
  submitting the form gets the save offer) and the panel stays open. Forms that need a value (the edit form) still open the whole
  generator view with Use and Cancel (`generatorView({ use, back })`), as does the one-column list.
- Archive (0.29.0): archiving is light and reversible, so it is a quiet `.link`, never `.danger` and never a
  confirmation. **Archive** (or **Unarchive** on an archived item) sits pushed right under the details, apart from Move to
  trash. **More > Archived** (the iPhone app: its Archived chip) is the only place archived items show; they have no Fill. The
  popup's chips say "IDs" so they fit the 300px column.
- More (0.30.0): the last chip opens `.list.nav`, rows of `button.item.nav` (a muted `.av.plain` icon, the name, a
  `.count`) under `h2` sections. Picking a folder, collection, Favorites or Archived narrows the list; `.scope` under the
  chips names it with a × to show everything. This replaces the Archived chip in the popup.
- Item actions: one row of `.link`s under the details (`.inline.wrap.under`): Favorite, Move…, Clone, Attach…, then
  Archive pushed right. Files sit above them under an `h2`.
- Selecting several (`vault-tools.js` `bulkView`): `label.item.pick` rows with a checkbox, "Select all" and the count
  above, one action row under the list with the destructive action as `.danger`. Anything that can't be undone gets its
  own view that names what goes and says so; a re-prompt item asks for the master password there.
- Waiting offline changes: the `.update` banner (`#pending`) with a `.link` "Review"; each change is a `.card` with its
  choices.
- Forms: `label` wraps its input (`field()`); checkboxes are `label.check`. A field with several controls (a login's URLs)
  is a `div.field` (same look as a label): its caption in a `span`, one `.inline` row per entry (input, then a `select`
  with an `ariaLabel`, then a `.quiet` remove icon), then a `.link` add button ("Add URL").
- Item details (`itemView()`): `.details` holds `.kv` rows: `.info` with a `small` caption over `.val`, the value in full
  (wrapped, never cut off; `.mono` for secrets and codes), then `.actions` icon buttons in the list's style: eye
  (show/hide, secrets start masked, `.masked`), globe (open a website), copy. Read-only facts (a linked field, a
  passkey) are rows without actions. A passkey is a row of its own: caption "Passkey", the value "created Jun 7, 2026"
  (from its `creationDate`; its user name when that isn't known), the full user name and site in the row's `title`,
  and the passkey icon (`passkey`, a person with a key) in a muted `.slot` where the actions go. One action row closes
  the view: Fill (primary, when it can fill), Edit, Back.
  The title sits in a `.bar` (0.16.0: no pop-out button; the `#item=` window below only opens from a hand-off). That window (`#item=`) is an extension window: brand bar, the item's name as the title (and as the
  window's title, "GitHub · Ward", so the window switcher names it), the same rows, then Edit and Close. It has no
  Fill: the page in front of it may be another site's.
- The TOTP field in a login's edit form is an `.inline` row: the input, then a plain "Scan" button (title "Read the
  two-step setup QR code on <site>") that reads the page's setup QR code into the field; while it runs it reads
  "Scanning…" and on success turns `--ok` for a moment (`.inline button.done`), failures go to the form's `.err` line.
  Scan shows only when the form belongs to a web page. The right-click "Scan QR code for one-time code…" opens the same
  form in a window of its own (`#qr=`), which scans as it opens; Save or Cancel closes it.
- Custom fields in a form (`fieldsEditor()`): a `div.field` like URLs, one `.cfield` per field: an `.inline` row with
  the name, a kind `select` (Text, Hidden, Checkbox, Linked) and a `.quiet` remove icon, the value under it; entries
  are divided by a `--line` rule. "Add field" is the `.link` at the end.
- The brand bar `.bar .brand` ("Ward") tops the main list and every extension window. The gate carries the mark
  instead: the locked, sign-in and two-step views are the first thing a user sees of Ward, so they show it.

## Patterns

- Extension windows (passkey, save offers) use `promptHead()`, `choice()` and `promptActions()` in `popup.js`: brand
  bar, a title that names the site ("Sign in to github.com", "Save this login for news.example?"), the choices as
  rows, one action row, and `fitWindow()` to size the window to the content. A prompt that acts for a page always
  names that page's site: that is both consistency and security.
  They open at the top right of the browser window, under the toolbar icon (`wardWindow()` in background.js;
  `openWindow()` in popup.js for the Touch ID and item windows). The item window, which stays open, opens where the
  user last moved one instead (kept in the extension's `localStorage`, not `chrome.storage`).
- In-page UI stays minimal and points to Ward's own windows for anything sensitive; it reuses the row, avatar and
  primary-button look from the popup. Its rows act on a genuine click only (`genuine()` in `menu.js`): a login row
  fills, a passkey row signs in to the page's own site (like Fill; no window). When Ward holds the page's passkey
  autofill request, passkey rows come first (their detail line starts with "Passkey · ") and the menu ends with one
  `.link` row, "Use device or security key", the same escape hatch as the passkey window.
  Under a card or address field the rows are cards or identities with the popup's icon avatars (card on `#374151`,
  person on `#0891b2`), the item's name and the list's detail line ("Visa •••• 1111 · 03/29", "Ann Lee · Austin");
  a click fills the whole form.
  The save bar has two forms. Something to review: one line ("Ward found a login to save.") and the primary "Review
  save". A new login with one vault, open: the title names the site ("Save this login for news.example?") over the muted
  username, then the primary Save, Review as a `.link` and ×. Save acts on a genuine click (the menu's checks; otherwise
  the review window opens), reads "Saving…", then "Saved" in `--ok` under the title "Saved in Ward", and the bar leaves
  after 1.6 s. A failure says "Ward could not save this login." and leaves Review as the primary.
  A window opened from the page to unlock Ward closes once the vault is open, and the page's menu takes over.
  The menu is keyboard-first but never takes focus: one row is highlighted (`.on`, `--raised`; the first on open,
  the pointer moves it too), ↓/↑ move it, Enter acts on it under the same checks as a click, Esc closes. Typing in
  the field clears the highlight so Enter belongs to the page again.
  While a vault is locked and nothing can be filled, the menu has one row instead: a grey lock avatar, "Ward is
  locked", "Unlock to fill your logins" ("… your cards" / "… your addresses" under those fields; "Sign in to Ward"
  with no vault), which opens Ward.
  Where the page places the cursor in a login field by itself, the menu is only a hint (`.link.hint`, no "Ward" head):
  "Fill with Ward", or "Ward is locked". It names no login and has no highlight; a genuine click on it opens the list.
- The passkey pill (`pill.js`) is Ward's first answer when a site asks for a passkey (a modal sign-in, e.g. after its
  "Use passkey" button) and an open vault holds one for it. A bar centred at the top of the page, 12px down: the mark
  (the shield on an accent circle), the passkey's login (name over username, the vault after it with several), one
  primary "Use passkey" with the passkey icon, and a `.quiet` × . Its border is `--accent` with a soft accent ring, so
  it reads as a question waiting for an answer. With more passkeys for the site, a tab hangs under it, "Other logins"
  and a chevron; it opens a 300px in-page box of rows (avatar, name, username) and ends with the `.link` "Use device or
  security key". One genuine click on "Use passkey" or a row signs in (the menu's checks: visible, unmoved, 400 ms
  after it appeared or changed). × or Esc hands the request to the browser's own prompt. A page that moves or
  restyles the pill gets the passkey window instead, and so does anything the pill can't do (a locked vault, saving a
  passkey, a page Ward can't script): the window stays the fallback.
- The iPhone AutoFill list (`apple/UI/Picker.swift`): the site as the title, Cancel, a "Search Ward" field (`--panel`, `--line`,
  10px radius), then the rows. Matches lead with their username under the name. Under the section caption "Other logins"
  every other login follows, its detail line starting with its saved site ("substack.com · ann@example.org"), so picking it is an
  informed choice. With no match a muted line over the list says so and the field has the keyboard. A search without
  results says what was searched. Its text follows the phone's text size.
- The iPhone app (`apple/App/Views/`) uses system navigation, sheets, menus and switches with `WardTheme`'s colours,
  so it behaves like an iPhone app and looks like Ward. Sign-in, the list with its filter chips, item detail and edit,
  generator, Send, Settings with its Folders, Import and export, and Waiting changes screens all live there. The chips
  are a row of their own above the list. On a Duo the actions sit in a side rail; with an item open in the one-column
  layout the rail goes away so the system Back button stays reachable. The locked screen offers the PIN first when one
  is set, with "Use master password" under it, and an account menu. Reduce Motion turns off the unlock and shake motion.
- Settings lists of sites (Never offered, Blocked sites): one `.row` per host with a `.quiet` "remove", "None." when
  empty; a `.link` under the list acts on the page the popup was opened on ("Block github.com"). A list that grants
  trust (Sign-in cards) is never offered for the current page: it adds through an `.inline` row under the list (input,
  then an "Add" button) with an `.err` line, typed by hand.
- Two panes (the popup's vault view): selecting shows, acting is explicit. A click or an arrow key selects a row and
  shows its details beside the list; Fill, Enter or a double-click fills. A tool that serves the list (the generator)
  slides over the detail pane instead of replacing the popup, and closes back to it. Work follows the selection, not
  the keystroke: the pane is rebuilt only when the selected item changes.
- Feedback goes on the control that caused it (a copied button turns `--ok`), not in toasts.
- The update banner (`.update`, over the list; `updateBanner()` in popup.js): "Ward x is ready." with a `.link`
  "Update now", which turns into a disabled "Updating…" at full strength (a state, not a faded button) until the reload.
  The next open says "Updated to Ward x." in the same slot (`.update.done`, an `--ok` border, `role="status"`), over the
  unlock gate too, ending "Unlock to continue." there. Once per update.

## Motion

Ward glides rather than snaps, and never waits on motion (0.23.0, expanded in 0.28.0; `docs/design/motion-0.23.0.png` shows the initial pass).

- Only `opacity` and `transform` move, so nothing relayouts or shifts. Durations 100-180 ms; easing
  `cubic-bezier(.2, 0, 0, 1)` for entering, linear for fading out.
- Enter and navigation: the in-page menu, save bar and pill (`.box`, `ward-in` in the shared `THEME`) fade in and lift 4 px over 140 ms;
  a new popup view (not the first paint, not a redraw of the same view) fades in and rises 4 px over 140 ms (`render()`).
  In narrow/single-column views (phone and narrow browser windows), opening an item slides in from the right and Back slides back out over 180 ms.
  In split view (toolbar popup and open Duo), switching items crossfades the detail pane over 140 ms with no blank flash.
  The generator panel slides in over 160 ms.
- Filter chips (`nav.kinds`): every chip is a matching pill; switching filters glides the active `.pill` indicator over 180 ms using GPU-composited `transform`.
- Controls: copy morphs the icon into a checkmark (`ward-check-in`, 160 ms) and returns cleanly after ~1.1-1.2 s; revealing a masked password or code fades opacity over 140 ms; Sync spins its icon while running (`ward-spin`); pressing a row or button shrinks slightly (`scale(.98)` / `scale(.97)`, 120 ms).
- Hard limits: locking is always instant (never animated, so secrets never linger); typing in search never animates; no list cascades, blur effects, or spring bounce.
- Leave: the in-page menu, save bar and pill fade out over 100 ms and take no clicks meanwhile (`fadeOut` in inpage.js).
- States: background, border, colour, filter and shadow changes ease over 100 ms. Hover is one step up (`--panel` on
  rows, `--raised` on quiet buttons); press is one step further (`--line` on quiet buttons, `--raised` on rows,
  `brightness(.94)` on filled buttons); focus is the `:focus-visible` outline below.
- `prefers-reduced-motion: reduce` turns all of it off. `node scripts/perf.mjs` measures it: layout shift and long
  animation frames while the popup opens, dropped frames while a view and the menu animate in (docs/performance.md).

## Copy

- Sentence case. Buttons are short verbs: Save, Update, Sign in, Fill, Not now, Cancel.
- Say what will happen and for which site or account. No exclamation marks, no jargon (say "passkey", not "WebAuthn
  credential"), no blame in errors: say what to do next.

## Accessibility

- Every control is reachable by keyboard and shows `:focus-visible` (2px accent outline; fields show an accent border).
- Text keeps readable contrast on both themes; muted text is for secondary information only.
- Truncated text (`text-overflow: ellipsis`) carries the full value in `title`.

## Every UI change

1. Use existing tokens and components; extend this file first if something new is needed.
2. Every window a user can see has a preview: add new ones to `VIEWS` in `scripts/preview.mjs` with sample data in
   `scripts/preview-shim.js`.
3. `node scripts/preview.mjs`, then look at the affected previews in light and dark next to the popup.
4. `node test.mjs` (includes the token check) and `node scripts/guard.mjs`.
5. Update screenshots in this folder when a surface changes noticeably.
