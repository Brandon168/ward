# Ward design system

Ward must look and behave like one product everywhere it shows up. This file is the reference for every UI change.
If a change needs something this file doesn't cover, add it here in the same change, rather than inventing a
one-off. The chosen direction is mockup option E (`ward-ui-mockups.html`); `ward-0.4.0-*.png` show it shipped.

## Surfaces

| Surface | Where | Styles |
| --- | --- | --- |
| Toolbar popup: vault list, edit, settings, vaults, unlock | `popup.js` views | `popup.css` |
| Extension windows background.js opens for a page: passkey sign-in and save, login/card save offers, Touch ID; an item's details in their own window | `popup.js` (`#pk=`, `#save=`, `#touch=`, `#item=`), `body.window` | `popup.css` |
| In-page UI: menu under fields, "found a login to save" bar | `menu.js` (the menu), `inpage.js` (the bar), closed shadow roots | `THEME` in `inpage.js` (menu.js uses it), a copy of the popup's tokens |

All of them use the same tokens, type, avatars, rows and buttons. There is no third look.

## Tokens

Defined once in `popup.css` `:root` (dark) and `:root[data-theme="light"]`. Use the variables; never hard-code a
colour in a view. The only literal colours are the avatar palette and the vault colours below.

- Colour: `--bg`, `--panel` (inputs, hovered rows), `--raised` (buttons, selected rows), `--fg`, `--muted`, `--line`,
  `--accent` (the one accent; primary buttons, focus), `--on-accent`, `--ok`, `--err`.
- Shape: `--radius` 8px for controls; 10px for rows and the search field; 12px for the in-page boxes; 7px avatars.
- Type: system font, 13px/1.4 body; h1 15px/650; small and labels 11.5px; section and group headers 10.5 to 11px
  uppercase, letter-spaced, muted.
- Spacing: 12px window padding; 6, 8 or 10px gaps.
- Avatars: 28px rounded squares, white initial on `PALETTE[hue(name)]` (`popup.js`); cards, identities and notes use
  their icon. A new login's avatar uses the name it will be saved under, so it matches the vault later.
- Vault colours: `COLORS` in `popup.js`, one per vault by order.
- Light and dark are both first-class. Check every change in both.

`inpage.js` can't load `popup.css` (it renders inside the page), so it carries a copy of the colour tokens, and
`menu.js` a copy of `PALETTE`. `node test.mjs` fails if the copies drift ("design tokens in step").

## Components (`popup.css`)

- Buttons: default (`--raised`), `.primary` (at most one per view, the expected action), `.link` (quiet text action),
  `.quiet` (icon or small text, no border), `.danger` (destructive, pushed right). Icon-only buttons need a `title`.
  `.block` makes a button full width (a gate's way in, a prompt's main action). While a button's action runs, `run()`
  takes its label for the time ("Unlocking…", "Logging in…"), so the wait names what is happening.
- Action rows: `.inline`. Order is primary first, then secondary, then the way out ("Cancel", "Not now"); a `.link`
  escape hatch or `.danger` goes last, pushed right (`.link.end` or `.danger`). Use `.inline.wrap` where labels can
  overflow 380px.
- Lists: `.list` of `.item` rows: avatar, `.info` (`b` name, `small` detail), then actions. In the vault list the
  actions float in `.acts` and show on hover or selection; in prompts (`.item.choice`) they are always visible.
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
  gate is centred in the window, vertically too (`popup.css`, `main:has(> .gate)`).
- Windows wider than the toolbar popup (380px) fill their width and height (`@media (min-width: 400px)` in `popup.css`):
  the view keeps one column, 560px at most, centred; the vault list takes the window's height and scrolls inside it, so
  a window never shows a second scrollbar. The toolbar popup stays 380px, and the windows Ward opens for a page
  (`body.window`) keep their content height (`fitWindow()`). Check a change at 380px and at 500x560.
- Other ways to do the same step (two-step methods): one `p.muted.switch` line, "Or use" followed by `.link` buttons.
- Generated values: `.genout`, a monospace panel box (`--panel`, `--line`, 10px radius) that selects as a whole. Tab
  rows that switch a view's mode reuse the vault list's chips (`nav.kinds`, `button.on`).
- Forms: `label` wraps its input (`field()`); checkboxes are `label.check`. A field with several controls (a login's URLs)
  is a `div.field` (same look as a label): its caption in a `span`, one `.inline` row per entry (input, then a `select`
  with an `ariaLabel`, then a `.quiet` remove icon), then a `.link` add button ("Add URL").
- Item details (`itemView()`): `.details` holds `.kv` rows: `.info` with a `small` caption over `.val`, the value in full
  (wrapped, never cut off; `.mono` for secrets and codes), then `.actions` icon buttons in the list's style: eye
  (show/hide, secrets start masked, `.masked`), globe (open a website), copy. Read-only facts (a linked field, a
  passkey) are rows without actions. One action row closes the view: Fill (primary, when it can fill), Edit, Back.
  The title sits in a `.bar` with a `.bar` icon button at the right: the pop-out icon (`launch`, a square with an arrow), "Open in a new window"
  (`popOut()`). That window (`#item=`) is an extension window: brand bar, the item's name as the title (and as the
  window's title, "GitHub · Ward", so the window switcher names it), the same rows, then Edit and Close. It has no
  Fill: the page in front of it may be another site's.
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
  primary-button look from the popup. Its rows act on a genuine click only (`genuine()` in `inpage.js`): a login row
  fills, a passkey row signs in to the page's own site (like Fill; no window). When Ward holds the page's passkey
  autofill request, passkey rows come first (their detail line starts with "Passkey · ") and the menu ends with one
  `.link` row, "Use device or security key", the same escape hatch as the passkey window.
  Under a card or address field the rows are cards or identities with the popup's icon avatars (card on `#374151`,
  person on `#0891b2`), the item's name and the list's detail line ("Visa •••• 1111 · 03/29", "Ann Lee · Austin");
  a click fills the whole form.
  While a vault is locked and nothing can be filled, the menu has one row instead: a grey lock avatar, "Ward is
  locked", "Unlock to fill your logins" ("… your cards" / "… your addresses" under those fields; "Sign in to Ward"
  with no vault), which opens Ward.
- Settings lists of sites (Never offered, Blocked sites): one `.row` per host with a `.quiet` "remove", "None." when
  empty; a `.link` under the list acts on the page the popup was opened on ("Block github.com"). A list that grants
  trust (Sign-in cards) is never offered for the current page: it adds through an `.inline` row under the list (input,
  then an "Add" button) with an `.err` line, typed by hand.
- Feedback goes on the control that caused it (a copied button turns `--ok`), not in toasts.

## Copy

- Sentence case. Buttons are short verbs: Save, Update, Sign in, Fill, Not now, Cancel.
- Say what will happen and for which site or account. No exclamation marks, no jargon (say "passkey", not "WebAuthn
  credential"), no blame in errors: say what to do next.

## Accessibility

- Every control is reachable by keyboard and shows `:focus-visible` (2px accent outline).
- Text keeps readable contrast on both themes; muted text is for secondary information only.
- Truncated text (`text-overflow: ellipsis`) carries the full value in `title`.

## Every UI change

1. Use existing tokens and components; extend this file first if something new is needed.
2. Every window a user can see has a preview: add new ones to `VIEWS` in `scripts/preview.mjs` with sample data in
   `scripts/preview-shim.js`.
3. `node scripts/preview.mjs`, then look at the affected previews in light and dark next to the popup.
4. `node test.mjs` (includes the token check) and `node scripts/guard.mjs`.
5. Update screenshots in this folder when a surface changes noticeably.
