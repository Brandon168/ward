#!/usr/bin/env node
// Security guard rails for every change, including upstream cherry-picks.
//
//   node scripts/guard.mjs           check the working tree against scripts/guard-lock.json
//   node scripts/guard.mjs --update  rewrite the lock from the working tree (review the lock diff!)
//   node scripts/guard.mjs --commits A..B  also check each commit in A..B for a budget raise mixed with code (CI: the push)
//
// The lock pins everything that widens what Ward can reach or run: manifest permissions and content scripts,
// every network API call site, every URL literal, dynamic-code sinks, the shipped file list and vendored file
// hashes. A change to any of them fails CI until the lock is updated in the same commit, so the risky part of a
// diff is always visible in one small file. Size budgets keep the per-page code lean.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const LOCK = join(root, 'scripts/guard-lock.json');
const update = process.argv.includes('--update');

// Files the extension ships (keep in step with pack.sh).
const SHIPPED = ['manifest.json', 'popup.html', 'popup.css', 'popup.js', 'send.js', 'attachments.js', 'import-export.js', 'offline-queue.js', 'vault-health.js', 'vault-tools.js', 'ssh-key.js', 'theme.js', 'bw.js', 'background.js', 'bridge.js',
  'page.js', 'inpage.js', 'menu.js', 'autofill.js', 'coord.js', 'touch.js', 'pin.js', 'sync.js', 'gen.js', 'twostep.js', 'formfill.js', 'pill.js', 'qr.js', 'otp.js', 'qrspot.js', 'signin.js', 'savebar.js', 'offscreen.html', 'offscreen.js', 'icons', 'vendor', 'LICENSE'];
const NOT_SHIPPED = new Set(['vendor/psl.sh', 'vendor/public_suffix_list.dat', 'vendor/wordlist.sh', 'vendor/eff_large_wordlist.txt']);
// Scripts injected into web pages: they run on every site, so they get the tightest budget. inpage.js and menu.js are
// registered by background.js from Settings (registerContentScripts, pinned below as pageScripts); with every
// Autofill and Saving switch on, a page gets all four.
const PAGE_SCRIPTS = ['page.js', 'bridge.js', 'inpage.js', 'menu.js'];
// pageScriptsBytes is what every page pays and stays strict. firstPartyJsBytes is a sanity cap: popup.js parses in
// ~1.4 ms (measured 2026-11-06), so the popup is not split; raise this only with a reason in the commit.
// 230 -> 240 KB (2026-11-07): two-step login, the generator and the speed work (chunked list, caches, fast paths).
// 240 -> 245 KB (2026-11-06): passkey autofill in the in-page menu (0.7.0).
// 245 -> 246 KB (2026-11-08): the in-page menu hides presses from the page so popovers stay open (0.7.3).
// 246 -> 249 KB (2026-11-08): the locked row in the in-page menu, Ward's windows placed under the toolbar icon (0.7.4).
// 245 -> 262 KB (2026-11-08): item details view and custom fields (0.8.0); the Open website button is the new tabs.create.
// 262 -> 266 KB (2026-11-14): item details in a window of their own (0.8.1); Touch ID's window helper now serves both.
// 266 -> 270 KB (2026-11-28): the gate (unlock, sign-in, two-step) and its wait labels, the window layout and the list's
// titles (0.9.0): the screens Ward shows most, rebuilt on one component.
// 270 -> 282 KB (2026-11-30): cards and identities from the page (0.10.0): the in-page menu under card and address
// fields, identities and cards in the right-click menu, floating labels and state names in formfill.js.
// pageScriptsBytes 30,000 -> 31,000 (2026-11-30): the menu moved out of inpage.js into menu.js (0.11.0), so a page
// with the menu turned off, or a blocked site, pays 12 KB less; the hand-over between the two files costs ~600 bytes.
// 282 -> 288 KB (2026-11-30): Settings > Autofill (0.11.0): the switches, blocked sites, registering the page scripts.
// pageScriptsBytes 31,000 -> 31,500, first-party 288 -> 296 KB (2026-12-01): remembering the last search for a minute
// (popup.js) and copying the password at the next paste (0.12.0): bridge.js reports a trusted paste, ~460 bytes on every page.
// pageScriptsBytes 31,500 -> 32,500, first-party 296 -> 302 KB (2026-12-01): sign-in cards from a trusted app (0.13.0):
// the menu and fill read data-ward-site and the card's own autocomplete roles (~920 bytes); Settings > Sign-in cards.
// first-party 302 -> 315 KB (2026-12-01): the toolbar popup's split view (list beside the selected item's details, one
// detail builder shared with the details view) and the generator panel (coloured value, strength meter, Fill a sign-up form).
// first-party 315 -> 330 KB (2026-12-01): the passkey pill (pill.js, 0.14.0, ~11 KB), injected only into a page that asks
// for a passkey Ward holds, so no page pays for it otherwise; pageScriptsBytes is unchanged.
// first-party 330,000 -> 330,500 (2026-12-02): every window opened for a page refits to its view (0.14.6, ~400 bytes net).
// first-party 330,500 -> 332,500 (2026-12-02): the toolbar popup asks for Touch ID on open (0.15.0, ~2.1 KB: the auto prompt,
// the Settings switch, the Cancelled path, passwordDue in touch.js).
// first-party 332,500 -> 335,000 (2026-12-02): an unpacked install reloads itself when its folder holds a newer version
// (0.15.1, ~2 KB in background.js; its one new fetch reads the extension's own manifest.json).
// first-party 335,000 -> 336,500 (2026-12-03): Touch ID asks by itself in the window Ward opens for a page (0.15.2, ~1.2 KB:
// the prompt runs in the unlock screen there, its Cancelled line; the right-click menu and shortcut fall back to that window).
// first-party 336,500 -> 338,000 (2026-12-04): the detail pane draws the full item (custom fields, password history; 0.16.0)
// and the popup's "Ward x.y.z is ready · Update now" line while a pulled version waits to load (0.16.3, ~0.7 KB).
// first-party 338,000 -> 345,000 (2026-12-06): keep open Add/Edit form drafts across popup close/reopen (draft:popup in
// session storage) and pop out Ward into a standalone mini window (#popout=, 0.17.0, ~5.6 KB).
// pageScriptsBytes 32,500 -> 34,500, first-party 345,000 -> 349,000 (2026-12-10): Shadow DOM traversal, deep activeElement/
// closest, composedPath listeners and shadow-host hints in inpage.js, menu.js, formfill.js and popup.js (0.17.1, ~1.7 KB
// per-page, ~3.8 KB total), fixing web-component logins such as aa.com's <adc-text-input>.
// pageScriptsBytes 34,500 -> 36,000, first-party 349,000 -> 351,000 (2026-12-10): keyboard-first in-page menu in menu.js
// (arrows move a highlighted row, Enter picks it under the same visibility checks as a click; 0.18.0, ~1.9 KB).
// first-party 351,000 -> 354,000 (2026-12-10): Scan for a login's one-time code (0.19.0): qr.js (~2 KB) reads a two-step
// setup QR code off the visible tab with the vendored jsQR (vendor/jsQR.js, Apache-2.0, loaded only when Scan is pressed),
// the Scan button and the #qr= window in popup.js, the right-click entry in background.js; no page pays for it.
// first-party 354,000 -> 362,000 (2026-12-10): the one-time code on the next page (0.20.0): otp.js (~4 KB), injected only
// into the filled login's frames for two minutes after a fill of a login with a TOTP; armOtp/watchOtp in autofill.js, the
// code hand-off (wardOtpCode) and the re-arm after a page load in background.js, the Settings switch. No page pays for it.
// pageScriptsBytes 36,000 -> 36,500, first-party 362,000 -> 369,000 (2026-12-10): spotting a two-step setup QR code on the
// page (0.21.0): inpage.js asks once after a real focus in a one-time code field (~490 bytes); qrspot.js (~2.6 KB, with the offer in background.js ~3.4 KB) and
// jsQR are injected by background.js only then, and only on a site Ward holds a login for.
// pageScriptsBytes 36,500 -> 39,500, first-party 369,000 -> 374,000 (2026-12-10): sign in after a fill (0.22.0): the
// submit rules in inpage.js's bwliteFill (one password field, no empty required field, the form's submit button or a
// nearby "Sign in"/"Next" when formless; ~2.6 KB per page, only run on a fill), the flag through autofill.js,
// background.js and menu.js, the Settings switch and per-site off list in popup.js.
// pageScriptsBytes 39,500 -> 40,500, first-party 374,000 -> 376,500 (2026-12-10): the smoothness pass (0.23.0): open and
// close motion on the in-page menu, save bar and pill, hover/press states, view-enter motion in the popup (~2 KB).
// pageScriptsBytes 40,500 -> 35,500 (2026-12-10): the per-page diet (0.23.1): the sign-in rules (signin.js) and the save
// bar (savebar.js) are injected by background.js only when used; pages carry 35,077 bytes.
// first-party 376,500 -> 379,000 (2026-12-10): Update now says "Updating…", reopens Ward after the reload and the next
// open says "Updated to Ward x" (0.23.2; popup.js and background.js only, ~2.1 KB); pageScriptsBytes is unchanged.
// first-party 379,000 -> 380,500 (2026-12-13): review fixes (0.23.4): Scan checks the page's own tab is in front and
// rejects an empty capture, the QR reader load retries, frame-aware no-sign-in sites, sign-in submitter scoping
// (popup.js, qr.js, signin.js, autofill.js, background.js; ~0.9 KB); pageScriptsBytes is unchanged.
// first-party 380,500 -> 384,000 (2026-12-17): keep open forms fillable after unlock (0.23.5): re-inject page scripts
// into open non-blocked tabs on install/update/settings change, notify active tabs on unlock so menu.js reopens on a
// user-focused locked field, preserve originating tab in unlock fallback and Touch ID -> Use password, and hand Touch ID
// toolbar popup reopening to background.js (background.js, menu.js, popup.js; ~2.9 KB); pageScriptsBytes is unchanged.
// first-party 384,000 -> 400,000 (2026-12-17): PIN unlock (0.24.0): pin.js (~6 KB, PBKDF2-SHA256 600k session PIN and
// Argon2id local PIN with AES-256-GCM key wrapping and 5-attempt wipe), lock session preservation in coord.js, and the
// unlock gate + Settings > Locking UI in popup.js (~7.5 KB); pageScriptsBytes is unchanged.
// first-party 400,000 -> 413,000 (2026-12-22): fewer windows (0.25.0): Touch ID in the toolbar popup with its fallback to a
// window (popup.js, background.js), going back to the page after an unlock, and saving a new login from the save bar in
// one click (savebar.js, injected only to offer a save; background.js). pageScriptsBytes is unchanged.
// first-party 413,000 -> 417,000 (2026-12-22): extension-internal peek bridge (0.25.1): wardPeekStatus, wardPeekMatches
// and wardPeekFill in background.js (~3.5 KB), gated strictly to Ward's own extension origin. pageScriptsBytes is unchanged.
// pageScriptsBytes 35,500 -> 39,500, first-party 417,000 -> 421,000 (2026-12-24): the menu on fields it missed (0.25.2):
// username fields known by their label or placeholder, mislabelled and shown passwords, scrolls that don't move the field,
// and the hint where the page places the cursor (inpage.js, menu.js; ~3.4 KB). It runs on focus and scroll, not page load.
// first-party 421,000 -> 423,500 (2026-12-24): right-click > Fill username here / Fill password here (0.25.3; autofill.js and
// background.js, ~2.2 KB); pageScriptsBytes is unchanged.
// 423,500 -> 437,500: encrypted Send (0.26.0), loaded only from the popup on demand. No page scripts.
// 437,500 -> 442,000 (2026-12-30): Send-only SignalR skip in sync.js (~2.6 KB) and subtle motion in popup.js
// (~2.3 KB: gliding filter pills, split detail crossfade, single-column slide, password reveal fade, sync spin; 0.28.0).
// pageScriptsBytes is unchanged.
// 442,000 -> 443,000 (2026-12-30): Archive (0.29.0): archive/unarchive calls in bw.js, the Archived chip and the details'
// Archive link in popup.js, and archived items kept out of the service worker's matching (~850 bytes over; no page scripts).
// 443,000 -> 545,000 (2026-12-30): the parity wave (0.30.0): attachments, import/export, vault health and the offline
// edit queue (~31 KB), Send editing (~6.5 KB), and Trash, folders, favorites, collections, SSH keys, clone and bulk
// actions (~55 KB). The new screens are modules the popup imports only when one is opened; no page scripts.
const BUDGET = { pageScriptsBytes: 39_500, firstPartyJsBytes: 545_000 };

const read = (f) => readFileSync(join(root, f), 'utf8');
const sha256 = (f) => createHash('sha256').update(readFileSync(join(root, f))).digest('hex');
const walk = (p) => statSync(join(root, p)).isDirectory()
  ? readdirSync(join(root, p)).sort().flatMap((n) => walk(join(p, n))) : [relative(root, join(root, p))];
const files = SHIPPED.flatMap(walk).filter((f) => !NOT_SHIPPED.has(f)).sort();
const firstPartyJs = files.filter((f) => f.endsWith('.js') && !f.startsWith('vendor/'));

// Network and code-loading APIs. Each match is pinned by file and API with a count, so a new call site anywhere
// (or a moved one into a new file) fails until it is reviewed.
const NETWORK = {
  fetch: /\bfetch\s*\(/g,
  XMLHttpRequest: /\bXMLHttpRequest\b/g,
  WebSocket: /\bWebSocket\b/g,
  EventSource: /\bEventSource\b/g,
  sendBeacon: /\bsendBeacon\b/g,
  importScripts: /\bimportScripts\b/g,
  dynamicImport: /\bimport\s*\(/g,
  imageLoad: /\bnew\s+Image\s*\(|\.(src|srcset|href)\s*=(?!=)/g,
  openWindow: /\bwindow\.open\s*\(|chrome\.(tabs|windows)\.create\s*\(/g,
  nativeMessaging: /\bconnectNative\b|\bsendNativeMessage\b/g,
  externalMessaging: /\bonMessageExternal\b|\bonConnectExternal\b/g,
  pageScripts: /\b(register|update)ContentScripts\b/g, // scripts registered on web pages outside the manifest
  scriptElement: /\bcreateElement(?:NS\s*\([^,)]*,|\s*\()\s*['"`]script['"`]/gi, // a script element, however its src is set (#1915)
  tabCapture: /\bcaptureVisibleTab\b|\btabCapture\b/g, // a screenshot of a page (#1915)
};
// Never allowed in first-party code.
const FORBIDDEN = {
  eval: /\beval\s*\(/g,
  newFunction: /\bnew\s+Function\s*\(/g,
  stringTimer: /\bset(Timeout|Interval)\s*\(\s*['"`]/g,
  htmlSink: /\.(innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(|\bdocument\.write(ln)?\s*\(|\bcreateContextualFragment\b/g,
  remoteScript: /<script[^>]+src\s*=\s*["']?https?:/gi,
};
const URL_LITERAL = /\bhttps?:\/\/[a-z0-9.*${}\-[\]]+/gi;

const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1'); // comments only explain; ignore them

function snapshot() {
  const m = JSON.parse(read('manifest.json'));
  const manifest = {
    permissions: m.permissions || [], optional_permissions: m.optional_permissions || [],
    host_permissions: m.host_permissions || [], optional_host_permissions: m.optional_host_permissions || [],
    content_scripts: m.content_scripts || [], web_accessible_resources: m.web_accessible_resources || [],
    externally_connectable: m.externally_connectable || null, content_security_policy: m.content_security_policy || null,
    background: m.background || null, key: m.key || null,
  };
  const network = {}, urls = new Set();
  for (const f of files.filter((x) => x.endsWith('.js') || x.endsWith('.html'))) {
    const src = f.startsWith('vendor/') ? read(f) : strip(read(f));
    for (const [api, re] of Object.entries(NETWORK)) {
      const n = (src.match(re) || []).length;
      if (n) (network[f] ||= {})[api] = n;
    }
    if (!f.startsWith('vendor/')) for (const u of src.match(URL_LITERAL) || []) urls.add(u.toLowerCase());
  }
  const vendor = Object.fromEntries(files.filter((f) => f.startsWith('vendor/')).map((f) => [f, sha256(f)]));
  return { manifest, network, urls: [...urls].sort(), files, vendor };
}

const problems = [];
const now = snapshot();

for (const f of firstPartyJs.concat(files.filter((f) => f.endsWith('.html')))) {
  const src = strip(read(f));
  for (const [what, re] of Object.entries(FORBIDDEN)) {
    const n = (src.match(re) || []).length;
    if (n) problems.push(`${f}: forbidden ${what} (${n}x)`);
  }
}
const pageBytes = PAGE_SCRIPTS.reduce((s, f) => s + statSync(join(root, f)).size, 0);
const jsBytes = firstPartyJs.reduce((s, f) => s + statSync(join(root, f)).size, 0);
if (pageBytes > BUDGET.pageScriptsBytes) problems.push(`per-page scripts are ${pageBytes} bytes, budget ${BUDGET.pageScriptsBytes}`);
if (jsBytes > BUDGET.firstPartyJsBytes) problems.push(`first-party JS is ${jsBytes} bytes, budget ${BUDGET.firstPartyJsBytes}`);

// A size-budget raise is its own commit, with its reason in the log above BUDGET, never inside a change to shipped code:
// a feature that needs more bytes stops here, so the cost is seen and argued for (2026-12-10: page scripts went 34.5 ->
// 40.5 KB in one day, each feature raising the budget by what it needed). Checked for uncommitted changes against HEAD,
// for HEAD itself, and with --commits for every commit of a push (CI).
const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const lines = (s) => (s || '').split('\n').filter(Boolean);
const budgetOf = (src) => src?.match(/const BUDGET = \{ pageScriptsBytes: ([\d_]+), firstPartyJsBytes: ([\d_]+) \}/)?.slice(1).map((n) => +n.replace(/_/g, ''));
const shippedPath = (f) => SHIPPED.some((s) => f === s || f.startsWith(`${s}/`)) && !NOT_SHIPPED.has(f);
const raisedWithCode = (before, after, changed, what) => {
  const a = budgetOf(before), b = budgetOf(after), code = changed.filter(shippedPath);
  if (a && b && (b[0] > a[0] || b[1] > a[1]) && code.length) problems.push(`${what} raises a size budget and changes shipped code (${
    code.slice(0, 4).join(', ')}${code.length > 4 ? ', …' : ''}): commit the budget raise on its own, its reason in the log above BUDGET`);
};
const range = process.argv.includes('--commits') ? process.argv[process.argv.indexOf('--commits') + 1] : null;
const listed = range ? lines(git('rev-list', range)) : [], commits = listed.length ? listed : lines(git('rev-parse', 'HEAD'));
for (const c of commits) {
  if (!git('rev-parse', '--verify', '-q', `${c}^`)) continue; // the first commit, or a shallow clone
  raisedWithCode(git('show', `${c}^:scripts/guard.mjs`), git('show', `${c}:scripts/guard.mjs`),
    lines(git('diff-tree', '--no-commit-id', '--name-only', '-r', c)), `commit ${c.slice(0, 7)}`);
}
if (git('rev-parse', '--verify', '-q', 'HEAD')) raisedWithCode(git('show', 'HEAD:scripts/guard.mjs'), read('scripts/guard.mjs'),
  [...lines(git('diff', '--name-only', 'HEAD')), ...lines(git('ls-files', '--others', '--exclude-standard'))], 'the working tree');

if (update) {
  writeFileSync(LOCK, JSON.stringify(now, null, 2) + '\n');
  console.log(`wrote ${relative(root, LOCK)}; review its diff before committing`);
} else {
  if (!existsSync(LOCK)) problems.push('scripts/guard-lock.json is missing: run node scripts/guard.mjs --update and review it');
  else {
    const lock = JSON.parse(readFileSync(LOCK, 'utf8'));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    for (const k of Object.keys(now.manifest)) if (!same(now.manifest[k], lock.manifest?.[k]))
      problems.push(`manifest.${k} changed:\n    lock: ${JSON.stringify(lock.manifest?.[k])}\n    now:  ${JSON.stringify(now.manifest[k])}`);
    const keys = new Set([...Object.keys(now.network), ...Object.keys(lock.network || {})]);
    for (const f of keys) if (!same(now.network[f] || {}, lock.network?.[f] || {}))
      problems.push(`network/code-loading call sites changed in ${f}: lock ${JSON.stringify(lock.network?.[f] || {})} now ${JSON.stringify(now.network[f] || {})}`);
    const added = now.urls.filter((u) => !lock.urls?.includes(u));
    if (added.length) problems.push(`new URL literals: ${added.join(', ')}`);
    const newFiles = now.files.filter((f) => !lock.files?.includes(f)), gone = (lock.files || []).filter((f) => !now.files.includes(f));
    if (newFiles.length || gone.length) problems.push(`shipped files changed: +[${newFiles.join(', ')}] -[${gone.join(', ')}]`);
    for (const [f, h] of Object.entries(now.vendor)) if (lock.vendor?.[f] !== h) problems.push(`vendored file changed: ${f} (${h})`);
  }
}

console.log(`per-page scripts ${pageBytes} / ${BUDGET.pageScriptsBytes} bytes, first-party JS ${jsBytes} / ${BUDGET.firstPartyJsBytes} bytes`);
if (problems.length) {
  console.error(`\nguard: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
  console.error('\nIf a change is intended, run `node scripts/guard.mjs --update` and commit the lock with a note on why.');
  process.exit(1);
}
console.log('guard ok');
