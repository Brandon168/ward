import * as bw from './bw.js';
import { fillTab, fillFormTab, formFrameAllowed } from './autofill.js';
import * as touch from './touch.js';
import * as pin from './pin.js';
import * as gen from './gen.js';
import * as qr from './qr.js';
import { storeSync, strip } from './sync.js';
import { withStateLock, mutateAccounts, clearSessionForLock, AUTO_LOCK_CHOICES, autoLockMinutes } from './coord.js';

const app = document.getElementById('app');
const local = chrome.storage.local, session = chrome.storage.session; // session = memory only, gone when the browser quits
const td = new TextDecoder();
// Created on first sort: the first Intl object loads locale data, which a popup or worker start shouldn't wait for.
let collatorObj;
const collator = { compare: (a, b) => (collatorObj ||= new Intl.Collator()).compare(a, b) };

// accounts: ordered list (the order is the autofill priority) of
//   { id, server, email, label, kdf, protectedKey, tokens, lastSync, persistKey? }
// Per account in local storage: `${id}:index4` (encrypted list; entries carry passkeys, match types, note flag), `${id}:ids`,
// `${id}:profile`, `${id}:eq` (equivalent domain groups), `${id}:c:${cipherId}` (raw).
// Per account in session storage: `${id}:key` and `${id}:list` (decrypted list, so an open is a read + JSON.parse).
let st, accounts = [], keys = Object.create(null), lists = Object.create(null), vault = [], archived = [], equiv = new Map(), tab, host, pageUrl, query = '', wide = false, pinRec = null;
let pageWindow = null, pageTab = null; // the browser window and tab of the page Ward is for: Scan captures it, only it
// A trusted app's page (bw.cardApps): onApp is true there; signin is { origins, site } when its sign-in card names
// a site, and matchUrl / siteHost are that site's (the page's own otherwise), for "here", Fill and the list heading.
let unlockFor = null; // the page this unlock is for (openUnlock's unlockTab): Ward goes back there
let onApp = false, signin = null, matchUrl = null, siteHost = null, asked = null;
// Ward: which item type the vault view shows. Types as in Bitwarden: 1 login, 2 secure note, 3 card, 4 identity.
let kind = 0, kindPicked = false; // 0 = all types
const typeOf = (i) => i?.type || 1;
const ARCHIVED = -1; // the iOS app's Archived chip (apple/Page shares these lines): a filter, not an item type
const KINDS = [[1, 'Logins', 'login'], [3, 'Cards', 'card'], [4, 'Identities', 'identity'], [2, 'Notes', 'note'], [5, 'SSH keys', 'SSH key']];
const kindName = (t) => KINDS.find(([k]) => k === t)?.[2] || 'item';
// Reprompt-protected items ask for the master password before anything sensitive is shown or used.
const guarded = (i, fn) => (i.reprompt ? repromptView(i, fn) : fn());
let scope = null; // what the list is narrowed to (More): { t: 'fav' | 'archived' | 'folder' | 'col', name, a?, id? }
const queued = new Set(); // vaults with changes made offline, still to be sent
let waiting = null; // { n, attention } of those, for the list's banner
// Opened by background.js for a page: #pk=<key> a passkey request or #save=<key>
// an extension-owned save confirmation window. pk / sv are hand-offs from session storage.
// #item=<key>: an item's details in a window of their own; popped is its hand-off.
// #popout=<key>: full Ward in a mini window of its own, keeping the toolbar popup's site context and open draft.
// #qr=<key>: a login's edit form in a window of its own that scans the page's two-step setup QR code (right-click menu).
const [mode, modeKey] = location.hash.slice(1).split('=');
const unlockMode = !mode || (mode === 'touch' && modeKey === 'password');
let pk, sv, popped;
if (mode && mode !== 'popout') document.body.classList.add('window'); // a prompt/item window of its own, not the toolbar popup
// The toolbar popup (theme.js marks it before the first paint) and tabs/popout windows at least 600 px wide show the
// vault list and the selected item side by side (vaultView's split view); narrower ones keep one column.
let toolbar = !mode && !!document.documentElement.classList?.contains('popup'); // start() confirms it (markToolbar)
const wideQuery = (!mode || mode === 'popout') && !toolbar && typeof matchMedia === 'function' ? matchMedia('(min-width: 600px)') : null;
const splitView = () => toolbar || !!wideQuery?.matches;
wideQuery?.addEventListener?.('change', () => !toolbar && document.getElementById('search') && vaultView()); // a tab/popout resized across 600 px
let saveCancelled = false;
let saveTimer;

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v != null && v !== false) el[k] = v;
  }
  el.append(...kids.flat().filter((k) => k != null && k !== false && k !== '' && k !== 0)); // `n && node` children
  return el;
}
// Replaces the whole view; skips the false/null left by `condition && element` (the DOM would print them).
// What the view is made of is a class on <main> (popup.css lays it out by these): a :has() selector would be re-checked on every DOM change in the list, each keystroke.
// A new view (not the first, so the popup paints at once; not a redraw of the same one) enters in 140 ms: opacity and
// transform only, so nothing shifts or relayouts; none with reduced motion.
const reducedMotion = () => !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const fadeEl = (el, ms = 140) => !reducedMotion() && el.animate?.({ opacity: [0, 1] }, { duration: ms, easing: 'cubic-bezier(.2, 0, 0, 1)' });
function glidePill(nav, active, animate) {
  if (!active || !active.offsetWidth) return;
  let pill = nav.querySelector('.pill');
  if (!pill) { pill = h('span', { className: 'pill', ariaHidden: 'true' }); nav.prepend(pill); nav.classList.add('has-pill'); }
  const prev = pill._at, left = active.offsetLeft, width = active.offsetWidth;
  pill.style.left = `${left}px`;
  pill.style.top = `${active.offsetTop}px`;
  pill.style.width = `${width}px`;
  pill.style.height = `${active.offsetHeight}px`;
  if (animate && prev && !reducedMotion()) {
    pill.animate?.([{ transform: `translate(${prev.left - left}px, ${prev.top - active.offsetTop}px) scaleX(${prev.width / width})` }, { transform: 'none' }],
      { duration: 180, easing: 'cubic-bezier(.2, 0, 0, 1)' });
  }
  pill._at = { left, width, top: active.offsetTop };
}
let viewSig = null, viewSlide = 0, viewInstant = false;
const render = (...kids) => {
  const parts = kids.filter((k) => k != null && k !== false && k !== '');
  const sig = parts[0] ? `${parts[0].tagName}.${parts[0].className} ${parts[0].textContent.slice(0, 24)}` : '';
  const slide = viewSlide, instant = viewInstant;
  viewSlide = 0; viewInstant = false;
  if (!instant && viewSig !== null && (slide || sig !== viewSig) && !reducedMotion()) {
    const tf = slide ? [`translateX(${slide > 0 ? 24 : -24}px)`, 'none'] : ['translateY(4px)', 'none'];
    app.animate?.({ opacity: [0, 1], transform: tf }, { duration: slide ? 180 : 140, easing: 'cubic-bezier(.2, 0, 0, 1)' });
  }
  viewSig = sig;
  for (const [cls, tag] of [['has-split', 'split'], ['has-gate', 'gate'], ['has-header', 'HEADER']]) app.classList.toggle(cls, parts.some((k) => (tag === 'HEADER' ? k.tagName === tag : k.classList?.contains(tag))));
  app.replaceChildren(...parts);
};
const field = (label, el) => h('label', {}, label, el);
const title = (text) => h('h1', {}, text);
// A gate (SYSTEM.md): the brand mark, the title, one line under it, then the view's parts. Unlock, sign-in and two-step.
const gate = (heading, lede, ...kids) => h('section', { className: 'gate' }, h('span', { className: 'mark' }, icon('shield', 24)),
  title(heading), lede && h('p', { className: 'lede' }, lede), ...kids);
// Who is signing in: an avatar, a name, one detail line (.who).
const whoRow = (avatarEl, name, detail) => h('div', { className: 'who' }, avatarEl, h('div', { className: 'info' }, h('b', {}, name), h('small', {}, detail)));
// A vault's avatar: its initial on its colour (the same colour as its dot on the items).
const vaultAvatar = (a) => h('span', { className: 'av', style: `background:${COLORS[rank(a.id) % COLORS.length]}` }, (a.label || a.email || '?').trim()[0]?.toUpperCase() || '?');
const newId = () => crypto.randomUUID().slice(0, 8);
const validList = (items) => Array.isArray(items) && items.every((i) => i && typeof i.id === 'string' && Array.isArray(i.uris)
  && i.uris.every((u) => typeof u === 'string') && (!i.passkeys || Array.isArray(i.passkeys)));
const keyBytes = (encoded) => {
  try {
    const key = typeof encoded === 'string' ? bw.unb64(encoded) : null;
    return key?.length === 64 ? key : null;
  } catch { return null; }
};
const validAccount = (a) => {
  if (!a || !/^[\w-]{1,64}$/.test(a.id) || typeof a.server !== 'string' || typeof a.email !== 'string') return false;
  try { return /^https?:$/i.test(new URL(a.server).protocol); } catch { return false; }
};
const normalizedAccounts = (list) => {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((a) => validAccount(a) && !seen.has(a.id) && seen.add(a.id));
};
// Keep object identity for buttons/forms while adopting a current storage snapshot.
const adoptAccounts = (next) => {
  const old = new Map(accounts.map((a) => [a.id, a]));
  accounts = normalizedAccounts(next).map((raw) => {
    const a = old.get(raw.id);
    if (!a) return raw;
    // A storage snapshot is authoritative. Remove fields omitted by it so a
    // stale persisted key cannot survive a lock or removal in another window.
    for (const key of Object.keys(a)) if (!Object.prototype.hasOwnProperty.call(raw, key)) delete a[key];
    return Object.assign(a, raw);
  });
  if (st) st.accounts = accounts;
  return accounts;
};
const acct = (id) => accounts.find((a) => a.id === id);
const unlocked = () => accounts.filter((a) => keys[a.id]);
const locked = () => accounts.filter((a) => !keys[a.id]);
const rank = (id) => accounts.findIndex((a) => a.id === id);

// Account changes are patches against the latest storage value. No popup writes
// its old complete array back after another popup has changed it.
const updateAccounts = (mutate) => mutateAccounts(local, async (current) => normalizedAccounts(await mutate(normalizedAccounts(current))))
  .then((next) => adoptAccounts(next));
const patchAccountsUnlocked = async (id, patch) => {
  const current = normalizedAccounts((await local.get('accounts')).accounts);
  const next = current.map((a) => a.id === id ? { ...a, ...patch } : a);
  await local.set({ accounts: next });
  adoptAccounts(next);
  return acct(id);
};
const update = (a, patch) => updateAccounts((list) => list.map((x) => x.id === a.id ? { ...x, ...patch } : x));
const sess = (a, locked = false) => ({
  server: a.server,
  tokens: a.tokens,
  onTokens: (tokens) => locked ? patchAccountsUnlocked(a.id, { tokens }) : update(a, { tokens }),
});
const accountTask = (a, fn) => withStateLock(async () => {
  const latest = normalizedAccounts((await local.get('accounts')).accounts);
  if (!latest.some((x) => x.id === a.id)) return;
  adoptAccounts(latest);
  const current = acct(a.id);
  const cached = await session.get(`${a.id}:key`);
  if (!keys[a.id] || bw.b64(keys[a.id]) !== cached[`${a.id}:key`]) return;
  return fn(current);
});
// One color per vault, by its place in the vault order.
const COLORS = ['#4f9dff', '#f0a03c', '#3fbf7f', '#c678dd', '#e5605a'];
const vaultTag = (id) => h('span', { className: 'vault', title: 'Vault' }, h('i', { style: `background: ${COLORS[rank(id) % COLORS.length]}` }), h('span', {}, acct(id)?.label));
// used: { 'account:cipher': time of last fill or passkey sign-in }, kept on this computer only, like Bitwarden's last used.
const markUsed = (i) => {
  if (mode === 'pk' && !pk) return Promise.resolve();
  st.used = { ...(st.used && typeof st.used === 'object' ? st.used : {}), [`${i.a}:${i.id}`]: Date.now() };
  return chrome.runtime.sendMessage({ bwliteUsed: { a: i.a, id: i.id } }).catch(() => {});
};
const byName = (a, b) => collator.compare(a.name, b.name) || collator.compare(a.username, b.username);


// Disables the button while fn runs and shows any error under the form. busy: the button's label while it runs.
async function run(btn, err, fn, busy) {
  const label = btn.textContent;
  btn.disabled = true;
  if (busy) btn.textContent = busy;
  err.textContent = '';
  try {
    await fn();
  } catch (e) {
    err.textContent = e?.message || String(e);
  } finally {
    btn.disabled = false;
    if (busy) btn.textContent = label;
  }
}

let updateReady = null; // a newer version in the folder, waiting to load (session updateReady, set by background.js)
let updated = null; // the version a reload just loaded (local wardUpdated, left by Update now or background.js): said this open
let asked0 = false; // start() asked for Touch ID (or chose not to) for this window
// A page with no hash and no tab of its own is the toolbar popup, whatever theme.js could tell before the first paint
// (Vivaldi can miss it there). Without the mark the popup lays out as a window: its list gets no height and shows empty.
async function markToolbar() {
  if (mode || toolbar) return;
  let current;
  try { current = await chrome.tabs.getCurrent(); } catch { return; }
  if (current) return;
  toolbar = true;
  document.documentElement.classList.add('popup');
}
async function start() {
  let s;
  await markToolbar();
  [st, s, [tab]] = await Promise.all([
    local.get(['accounts', 'used', 'deviceId', 'neverLock', 'autoLock', 'touchUnlock', 'touchAskOnOpen', 'touchPopup', 'pinUnlock', 'passwordAt', 'offerLogins', 'offerForms', 'passkeyMenu', 'defaultMatch', 'neverSave',
      'menuLogins', 'menuForms', 'blockedSites', 'badgeCount', 'contextMenu', 'copyTotp', 'clearClipboard', 'pasteNext', 'cardApps', 'fillTotpNext', 'signInAfterFill', 'noSignInSites', 'generator', 'wardUpdated', 'server', 'email', 'kdf', 'protectedKey', 'tokens', 'persistKey']),
    session.get(null), chrome.tabs.query({ active: true, currentWindow: true })]);
  pinRec = s.pinUnlock?.v === 1 ? { ...s.pinUnlock, persist: false } : (st.pinUnlock?.v === 1 ? { ...st.pinUnlock, persist: true } : null);
  bw.setDefaultMatch(st.defaultMatch);
  if (typeof s.updateReady === 'string' && s.updateReady !== chrome.runtime.getManifest().version) updateReady = s.updateReady;
  // Update now (within 2 min) or the quiet reload left a marker: this open says the update landed, then it is gone.
  const u = st.wardUpdated;
  if (u && (!mode || mode === 'popout')) {
    local.remove('wardUpdated');
    if (u.to === chrome.runtime.getManifest().version && (u.auto || Date.now() - u.at < 120e3)) updated = u.to;
  }
  if (mode === 'pk') {
    if (!(pk = s[`pk:${modeKey}`])) return window.close();
    if (!['create', 'get'].includes(pk.kind) || typeof pk.id !== 'string' || !Number.isInteger(pk.tabId)
      || typeof pk.origin !== 'string' || !pk.options || typeof pk.options !== 'object') {
      session.remove(`pk:${modeKey}`);
      return window.close();
    }
    tab = { id: pk.tabId, url: pk.origin };
    addEventListener('pagehide', () => answer(CANCEL)); // closing the window cancels
    pkTimer = setTimeout(() => answer(TIMEOUT), pk.expires - Date.now()); // a missing expires times out at once
  }
  if (mode === 'save') {
    if (!(sv = s[`save:${modeKey}`])) return closeSave();
    saveCancelled = false;
    let offer;
    try { offer = new URL(sv.origin); } catch { return closeSave(); }
    const formOffer = sv.kind === 'form' && offer.protocol === 'https:' && (sv.card || sv.identity)
      && (!sv.card || typeof sv.card === 'object') && (!sv.identity || typeof sv.identity === 'object');
    if ((!['add', 'update'].includes(sv.kind) && !formOffer) || !/^https?:$/i.test(offer.protocol) || offer.origin !== sv.origin
      || !Number.isFinite(sv.expires) || sv.expires <= Date.now() || (!formOffer && typeof sv.password !== 'string')
      || (sv.kind === 'update' && (!/^[\w-]{1,64}$/.test(sv.a) || typeof sv.id !== 'string'))) return closeSave();
    // The background authenticated the originating tab and origin before it
    // opened this extension window. Do not rely on whichever tab happens to
    // be active now, and never allow a web page to frame this view.
    if (!Number.isInteger(sv.tabId) || window !== top) return closeSave();
    tab = { id: sv.tabId, url: sv.origin };
  } else if (window !== top) return; // a web page framing the full popup gets nothing
  if (mode === 'item' || mode === 'qr') { // one use: a reload or a copied address opens nothing
    popped = s[`${mode}:${modeKey}`];
    await session.remove(`${mode}:${modeKey}`);
    if (typeof popped?.a !== 'string' || !/^[\w-]{1,64}$/.test(popped.a) || typeof popped.id !== 'string') return window.close();
    if (mode === 'qr') {
      if (!Number.isInteger(popped.tabId) || !Number.isInteger(popped.windowId) || typeof popped.url !== 'string') return window.close();
      tab = { id: popped.tabId, url: popped.url, windowId: popped.windowId };
    }
  }
  let popCtx = null;
  if (mode === 'popout') {
    popCtx = s[`popout:${modeKey}`] || null;
    await session.remove(`popout:${modeKey}`);
    document.title = 'Ward';
    trackPopoutBounds();
  }
  const ut = (unlockMode || mode === 'touch') && s.unlockTab;
  if (ut && Number.isInteger(ut.id) && /^https?:\/\//i.test(ut.url || '') && Date.now() - ut.at < (toolbar ? 5e3 : 120e3)) {
    if (!toolbar && !/^https?:\/\//i.test(tab?.url || '')) tab = { id: ut.id, url: ut.url, windowId: ut.windowId };
    if (ut.page && tab?.id === ut.id) unlockFor = ut;
  }
  if (toolbar && ut) session.remove('unlockTab'); // this popup's only: the next one, from the toolbar icon, stays open
  pageUrl = popCtx ? (/^https?:\/\//i.test(popCtx.url) ? popCtx.url : null) : (/^https?:\/\//i.test(tab?.url) ? tab.url : null);
  host = pageUrl && new URL(pageUrl).hostname;
  pageWindow = pageUrl ? (popCtx ? popCtx.windowId : tab?.windowId) ?? null : null;
  pageTab = popCtx ? popCtx.tabId ?? null : tab?.id ?? null;
  st.cardApps = bw.cardApps(st.cardApps);
  onApp = popCtx ? !!popCtx.onApp : (unlockMode && !!pageUrl && st.cardApps.includes(new URL(pageUrl).origin));
  matchUrl = popCtx?.matchUrl || pageUrl;
  siteHost = popCtx?.siteHost || host;
  if (popCtx?.signin) signin = popCtx.signin;
  // The card: the focused one, else the newest; the top frame's own origin must still be a trusted one.
  asked = unlockMode && onApp && chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, func: () => {
    const all = document.querySelectorAll('[data-ward-site]');
    return [(document.activeElement?.closest?.('[data-ward-site]') || all[all.length - 1])?.dataset.wardSite, self.origin];
  } }).then(([r]) => {
    const [site, origin] = r?.result || [];
    if (!bw.siteUrl(site) || !st.cardApps.includes(origin)) return;
    signin = { origins: st.cardApps, site: site.toLowerCase() };
    matchUrl = bw.siteUrl(site), siteHost = signin.site;
  }, () => {});
  if (!st.accounts && st.protectedKey) s = await migrate();
  const rawAccounts = st.accounts;
  accounts = normalizedAccounts(rawAccounts);
  // Persisted keys are restored under the same state lock as lock/removal.
  // Re-read each account before publishing a key so a suspended decrypt cannot
  // resurrect an account that another popup just removed.
  await withStateLock(async () => {
    const latest = normalizedAccounts((await local.get('accounts')).accounts);
    adoptAccounts(latest);
    const currentSession = await session.get(accounts.map((a) => `${a.id}:key`)); // keys only; the lists came with s
    for (const a of accounts) {
      const sessionKey = keyBytes(currentSession[`${a.id}:key`]);
      const persisted = keyBytes(a.persistKey);
      const key = sessionKey || persisted;
      if (!key) continue;
      keys[a.id] = key;
      if (!sessionKey) await session.set({ [`${a.id}:key`]: bw.b64(key) });
    }
    if (!Array.isArray(rawAccounts) || accounts.length !== rawAccounts.length) {
      const clean = normalizedAccounts(accounts);
      await local.set({ accounts: clean });
      adoptAccounts(clean);
    }
  });
  if (mode === 'touch' && modeKey !== 'password') return touchView(modeKey); // touch=password is the gate's password form
  if (mode === 'item') return itemWindow();
  if (mode === 'qr') return qrWindow();
  if (!mode && s.twostep) return twoStepView(s.twostep); // a login waiting for its second step
  // The save offer is a tiny extension-owned window. It must never fall
  // through to the full login/unlock/vault views when its account closed.
  if (mode === 'save' && (!accounts.length || !unlocked().length)) return closeSave();
  if (!accounts.length) return loginView();
  if (!unlocked().length) {
    unlockView();
    // Ward asks for Touch ID at once when it opens on a locked vault and the master password isn't due: the toolbar popup
    // in a touch window, a window Ward opened for a page (the menu's locked row, a passkey request) in the gate itself.
    // Once per open: a re-render after a lock keeps the gate, as does touch=password. The button stays for a retry.
    const ask = !asked0 && (toolbar || mode !== 'touch') && st.touchAskOnOpen !== false && !touch.passwordDue(st.passwordAt);
    asked0 = true;
    if (ask) document.querySelector('button.touch')?.click();
    return;
  }
  if (unlockMode && s.unlockTab) session.remove('unlockTab');
  const problems = await loadVaults(s);
  await loadEquiv();
  await asked;
  const last = s.lastSearch;
  if (draftable() && last && last.host === host && Date.now() - last.at < LAST_SEARCH_TTL && typeof last.query === 'string' && (!last.kind || KINDS.some(([k]) => k === last.kind))) {
    ({ query, kind } = last);
    selectedKey = typeof last.selectedKey === 'string' ? last.selectedKey : null;
    kindPicked = restored = true; // the checkout rule below must not undo the kind he left
  }
  // Restore an in-progress Add/Edit form across popup close/reopen or into a popped-out mini window.
  const draft = draftable() && s['draft:popup'];
  if (draft && draft.view === 'edit' && [1, 2, 3, 4, 5].includes(draft.type) && Date.now() - draft.at < DRAFT_TTL) {
    if (draft.item && typeof draft.item.a === 'string' && typeof draft.item.id === 'string') {
      try {
        if (!keys[draft.item.a]) throw 0;
        const full = await loadItem(draft.item);
        if (full.reprompt || full.raw?.reprompt) throw 0;
        draft.type === 1 ? editView(full, vaultView, draft) : otherEditView(full, draft.type, null, vaultView, draft);
        if (problems) status(problems);
        if (draftable()) refreshStale();
        return;
      } catch { clearDraft(); }
    } else {
      draft.type === 1 ? editView(null, vaultView, draft) : otherEditView(null, draft.type, null, vaultView, draft);
      if (problems) status(problems);
      if (draftable()) refreshStale();
      return;
    }
  }
  vaultView();
  globalThis.performance?.mark('ward:list'); // scripts/perf.mjs reads it: the list is in the DOM
  if (problems) status(problems);
  if (draftable()) refreshStale();
  if (draftable() && queued.size) replayQueued();
  if (popCtx?.then === 'import') tool('importView');
}

// 0.1/0.2 stored one account in flat keys. Move it into the accounts list; its cached vault is re-synced.
async function migrate() {
  return withStateLock(async () => {
    const latest = await local.get(['accounts', 'server', 'email', 'kdf', 'protectedKey', 'tokens', 'persistKey', 'deviceId', 'neverLock']);
    if (Array.isArray(latest.accounts)) return session.get(null);
    const a = { id: newId(), server: latest.server, email: latest.email, label: latest.email, kdf: latest.kdf,
      protectedKey: latest.protectedKey, tokens: latest.tokens };
    if (latest.neverLock && latest.persistKey) a.persistKey = latest.persistKey;
    st = { deviceId: latest.deviceId, neverLock: latest.neverLock, accounts: [a] };
    await local.clear();
    await local.set(st);
    await session.clear();
    return {};
  });
}

// "Never lock" (like Bitwarden's Never timeout) also keeps the key in local storage so it survives a browser restart.
async function setKey(a, key) {
  await withStateLock(async () => {
    const latest = normalizedAccounts((await local.get('accounts')).accounts);
    if (!latest.some((x) => x.id === a.id)) return;
    adoptAccounts(latest);
    const current = acct(a.id);
    const k = bw.b64(key);
    const { neverLock } = await local.get('neverLock');
    const next = latest.map((x) => {
      if (x.id !== a.id) return x;
      const copy = { ...x };
      if (neverLock) copy.persistKey = k;
      else delete copy.persistKey;
      return copy;
    });
    keys[a.id] = key;
    await local.set({ accounts: next });
    adoptAccounts(next);
    await session.set({ [`${current.id}:key`]: k });
  });
}

async function setList(a, items, persist = true) {
  if (acct(a.id) !== a || !keys[a.id]) return;
  if (!validList(items)) throw new Error('Vault cache is invalid');
  lists[a.id] = items;
  const list = JSON.stringify(items);
  await Promise.all([
    session.set({ [`${a.id}:list`]: list }),
    persist && local.set({ [`${a.id}:index4`]: await bw.encrypt(list, keys[a.id]) }),
  ]);
}

function merge() {
  const parts = unlocked().map((a) => Array.isArray(lists[a.id]) ? lists[a.id] : []);
  const all = parts.length === 1 ? parts[0] : parts.flat().sort(byName);
  vault = all.filter((i) => !i.archivedDate); // every list, match and prompt reads this
  archived = all.filter((i) => i.archivedDate); // only the Archived chip
}

// Loads every unlocked account that isn't loaded yet; one failing account doesn't block the others.
async function loadVaults(s = {}) {
  const todo = unlocked().filter((a) => !lists[a.id]);
  const res = await Promise.allSettled(todo.map((a) => accountTask(a, () => loadAccount(a, s)).then((r) => r === 'sync' && syncAccount(a))));
  merge();
  return failures(todo, res);
}

async function loadAccount(a, s) {
  if (acct(a.id) !== a || !keys[a.id]) return;
  const cachedKey = s[`${a.id}:key`];
  if (s[`${a.id}:list`] && keyBytes(cachedKey) && bw.b64(keys[a.id]) === cachedKey) {
    try {
      const cached = JSON.parse(s[`${a.id}:list`]);
      if (validList(cached)) return (lists[a.id] = cached);
    } catch {}
    await session.remove(`${a.id}:list`);
  } else if (s[`${a.id}:list`]) {
    await session.remove([`${a.id}:list`, `${a.id}:key`]);
  }
  const { [`${a.id}:index4`]: index } = await local.get(`${a.id}:index4`);
  if (!index) {
    await local.remove([`${a.id}:index`, `${a.id}:index2`, `${a.id}:index3`]);
    return 'sync'; // loadVaults syncs it after the lock is released
  }
  try {
    const cached = JSON.parse(td.decode(await bw.decrypt(index, keys[a.id])));
    if (!validList(cached)) throw new Error('cached list is invalid');
    await setList(a, cached, false);
  } catch {
    await local.remove([`${a.id}:index`, `${a.id}:index2`, `${a.id}:index3`, `${a.id}:index4`]);
    return 'sync'; // loadVaults syncs it after the lock is released
  }
}

const loadEquiv = async () => {
  const stored = await local.get(accounts.flatMap((a) => [`${a.id}:eq`, `${a.id}:queue`]));
  queued.clear();
  for (const a of accounts) if (stored[`${a.id}:queue`]) queued.add(a.id);
  equiv = new Map(accounts.map((a) => [a.id, bw.equivalents(stored[`${a.id}:eq`])]));
  return equiv;
};

const failures = (todo, res) =>
  res.map((r, i) => r.status === 'rejected' && `${todo[i].label}: ${r.reason?.message || String(r.reason)}`).filter(Boolean).join('\n');

// Sync button / Ctrl+S, refreshStale() on open, and an account with no local data yet. Unchanged items aren't decrypted again.
// The download runs outside the state lock so background.js (autofill, badge) isn't blocked while it waits on the network.
const syncAccount = async (a) => {
  if (acct(a.id) !== a || !keys[a.id]) return;
  const sync = await bw.api(sess(a), '/sync');
  return accountTask(a, () => syncAccountNow(a, sync));
};
async function syncAccountNow(a, sync) {
  const p = `${a.id}:`;
  if (acct(a.id) !== a || !keys[a.id]) return;
  const prev = new Map((Array.isArray(lists[a.id]) ? lists[a.id] : []).map((i) => [i.id, i]));
  const items = (await bw.decryptVault(sync, keys[a.id], prev)).map((i) => ({ ...strip(i), a: a.id }));
  if (acct(a.id) !== a || !keys[a.id]) return;
  await storeSync(local, p.slice(0, -1), sync); // shared with background sync (sync.js)
  await setList(a, items);
  await patchAccountsUnlocked(a.id, { lastSync: Date.now() });
  await loadEquiv();
}

// Opening or unlocking the popup syncs vaults last synced over 5 minutes ago, in the background, so a change made in another
// client (a new TOTP secret, a changed password) shows up without pressing sync.
async function refreshStale() {
  const stale = unlocked().filter((a) => Date.now() - (a.lastSync || 0) > 5 * 60e3);
  if (!stale.length) return;
  const res = await Promise.allSettled(stale.map(syncAccount));
  merge();
  const q = document.getElementById('search');
  if (!q) return; // an edit form or another view is open; it picks up the new data when it returns to the list
  const focused = document.activeElement === q, at = q.selectionStart;
  vaultView();
  const fresh = document.getElementById('search');
  if (focused) (fresh.focus(), fresh.setSelectionRange?.(at, at));
  const problems = failures(stale, res);
  if (problems) status(problems);
}

async function syncAll() {
  const todo = unlocked();
  const res = await Promise.allSettled(todo.map(syncAccount));
  merge();
  vaultView();
  const problems = failures(todo, res);
  if (queued.size) await replayQueued();
  if (problems) throw new Error(problems);
}

function loginView(message = '') {
  if (mode === 'save') return closeSave();
  const server = h('input', { value: accounts.at(-1)?.server || 'https://vault.bitwarden.com', required: true });
  const email = h('input', { type: 'email', required: true });
  const pw = h('input', { type: 'password', required: true });
  const label = h('input', { placeholder: 'Defaults to the email' });
  const btn = h('button', { className: 'primary block' }, 'Log in');
  const err = h('p', { className: 'err' }, message);
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      run(btn, err, async () => {
        const srv = server.value.trim().replace(/\/+$/, ''), mail = email.value.trim();
        // Ward: tokens, the password hash and the KDF choice must not cross the network in clear text.
        let su;
        try { su = new URL(srv); } catch { throw new Error('Enter the server address, e.g. https://vault.example.com'); }
        if (su.protocol !== 'https:' && !(su.protocol === 'http:' && /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/i.test(su.hostname)))
          throw new Error('Use an https:// server address (plain http is only allowed for localhost).');
        // the same vault again (after a master password or KDF change elsewhere) is logged in again in place
        const old = findAccount(srv, mail);
        if (!st.deviceId) await local.set({ deviceId: (st.deviceId = crypto.randomUUID()) }); // one id per install avoids new-device emails
        const keys = await bw.loginKeys(srv, mail, pw.value, old?.kdf);
        await attempt({ server: srv, email: mail, label: label.value.trim() || mail, keys }, null, old?.twoFactorToken);
      }, 'Logging in…');
    },
  },
    field('Server', server), field('Email', email), field('Master password', pw), field('Label', label), btn, err);
  render(gate(accounts.length ? 'Add vault' : 'Sign in to Ward',
    accounts.length ? 'Sign in to another Vaultwarden or Bitwarden account.' : 'Connect your Vaultwarden or Bitwarden account.',
    form, accounts.length && h('footer', {}, h('button', { className: 'link', onclick: accountsView }, 'Cancel'))));
  focusOnOpen(email);
}

let waitingKey = false; // the security key window is open for this popup's login
const findAccount = (server, email) => accounts.find((a) => a.server === server && a.email.toLowerCase() === email.toLowerCase());

// One login attempt with keys from bw.loginKeys. A two-step or new-device request is kept in session storage
// (`twostep`: memory only, trusted contexts only, cleared by locking) and shown, so the popup can close while you
// read an email or touch a key. Success adds the vault (or refreshes it in place) and opens it.
async function attempt(p, code, remember) {
  const old = findAccount(p.server, p.email);
  let r;
  try {
    r = await bw.loginWith(p.server, p.email, p.keys, st.deviceId, code, remember);
  } catch (e) {
    if (!e.need) throw e;
    const providers = e.providers || p.providers || [];
    const pick = [p.provider, old?.twoFactorProvider].find((id) => providers.some((x) => x.id === id));
    const next = { server: p.server, email: p.email, label: p.label, kdf: p.keys.kdf, hash: p.keys.hash, key: bw.b64(p.keys.key),
      need: e.need, providers, provider: e.need === '2fa' ? pick ?? providers[0].id : null, expires: Date.now() + 10 * 60e3 };
    await session.set({ twostep: next });
    return twoStepView(next);
  }
  await session.remove('twostep');
  const fields = { kdf: r.kdf, protectedKey: r.protectedKey, tokens: r.tokens, ...(r.twoFactorToken && { twoFactorToken: r.twoFactorToken }),
    ...(code?.kind === '2fa' && { twoFactorProvider: code.provider }) };
  const a = old || { id: newId(), server: p.server, email: p.email, label: p.label, ...fields };
  await (old ? update(old, fields) : updateAccounts((list) => [...list, a]));
  await setKey(a, r.userKey);
  await local.set({ passwordAt: (st.passwordAt = Date.now()) });
  await syncAccount(a);
  merge();
  vaultView();
}

const validTwoStep = (p) => p && typeof p.server === 'string' && typeof p.email === 'string' && typeof p.hash === 'string'
  && keyBytes(p.key) && Array.isArray(p.providers) && (p.need === 'device' || p.providers.some((x) => x?.id === p.provider))
  && p.expires > Date.now();

// Ward: the second step of a login (security key, YubiKey, authenticator app, email) or a new-device code.
function twoStepView(p) {
  if (!validTwoStep(p)) return session.remove('twostep').then(() => loginView('That login timed out. Log in again.'));
  const keys = { kdf: p.kdf, hash: p.hash, key: keyBytes(p.key) };
  const where = new URL(p.server).host;
  const data = p.providers.find((x) => x.id === p.provider)?.data;
  const save = (patch) => session.set({ twostep: (p = { ...p, ...patch }) });
  const code = h('input', { autocomplete: 'one-time-code', inputmode: p.provider === 3 ? 'text' : 'numeric', required: true });
  const btn = h('button', { className: 'primary block' }, 'Continue');
  const err = h('p', { className: 'err' }, p.keyError || '');
  const cancel = h('button', { type: 'button', className: 'link', onclick: () => session.remove('twostep').then(() => loginView()) }, 'Cancel');
  const finish = (value) => run(btn, err, () => attempt({ ...p, keys },
    p.need === 'device' ? { kind: 'device', value } : { kind: '2fa', provider: p.provider, value }), 'Checking…');
  const others = p.need === '2fa' ? p.providers.filter((x) => x.id !== p.provider) : [];
  const switcher = others.length > 0 && h('p', { className: 'muted switch' }, 'Or use',
    ...others.map((x) => h('button', { type: 'button', className: 'link', onclick: () => save({ provider: x.id, keyError: null, emailSent: false }).then(() => twoStepView(p)) },
      bw.TWO_STEP[x.id])));
  const who = whoRow(siteAvatar(p.email), p.email, where);
  const sendCode = () => bw.sendEmailCode(p.server, p.email, keys, st.deviceId)
    .catch((e) => { throw e instanceof TypeError ? new Error('Could not reach the server to send the code.') : e; });
  if (p.provider === 7 && p.need === '2fa') {
    const go = h('button', { className: 'primary block', onclick: () => {
      go.disabled = true;
      err.textContent = '';
      waitingKey = true;
      save({ keyError: null }).then(() => chrome.runtime.sendMessage({ wardTwoStepKey: true })).catch(() => {});
    } }, 'Use security key');
    render(gate('Two-step login', null, who,
      h('p', { className: 'muted' }, `A small window from ${where} opens for your security key or passkey; Ward finishes the login after it.`),
      go, err, switcher, h('footer', {}, cancel)));
    if (p.assertion) { // back from the key window: finish with its answer (once)
      const token = p.assertion;
      go.disabled = true;
      save({ assertion: null }).then(() => run(go, err, () => attempt({ ...p, keys }, { kind: '2fa', provider: 7, value: token }), 'Checking…'));
    }
    return;
  }
  const say = p.need === 'device' ? 'Ward is new to this vault. Enter the code the server just emailed you to approve it.'
    : p.provider === 1 ? `Enter the code sent to ${data?.Email || 'your email'}.`
      : p.provider === 3 ? 'Insert your YubiKey and touch it.' : 'Enter the 6-digit code from your authenticator app.';
  const resend = p.provider === 1 && p.need === '2fa' && h('button', { type: 'button', className: 'link', onclick: () =>
    run(resend, err, () => sendCode().then(() => (err.textContent = 'Sent again.'))) }, 'Send the code again');
  render(gate('Two-step login', null, who,
    h('form', { onsubmit: (e) => (e.preventDefault(), finish(code.value.trim())) }, h('p', {}, say), field('Code', code), btn, err),
    switcher, h('footer', {}, cancel, resend)));
  code.focus();
  if (p.provider === 1 && p.need === '2fa' && !p.emailSent) { // the server only emails the code when asked
    save({ emailSent: true }).then(sendCode).catch((e) => (err.textContent = e.message));
  }
}

// The unlock screen (SYSTEM.md "Gate"): who is locked, then the way in. With Touch ID set up it is the primary action and
// the master password the secondary route, under "or use master password". Enter submits the password, which opens every
// locked vault it fits (one password can open several). A wrong password keeps the field, marks it and selects it.
// The banner over the list: a pulled version waiting for a quiet moment to load (background.js reloadIfUpdated) with
// Update now, or the version a reload just loaded (also over the unlock gate, since the reload locked the vaults).
function updateBanner(gated) {
  if (updated) return h('p', { className: 'update done', role: 'status' }, `Updated to Ward ${updated}.${gated ? ' Unlock to continue.' : ''}`);
  if (gated || !updateReady) return null;
  const btn = h('button', { className: 'link', title: 'Reloads Ward with the new version; open vaults lock', onclick: () => updateNow(btn) }, 'Update now');
  return h('p', { className: 'update' }, `Ward ${updateReady} is ready.`, btn);
}
// The reload closes every Ward page at once: the button says so first, and a marker tells the next open (and
// background.js, which opens Ward again where the click was) that the update landed.
async function updateNow(btn) {
  btn.disabled = true;
  btn.textContent = 'Updating…';
  await local.set({ wardUpdated: { to: updateReady, at: Date.now(), from: mode === 'popout' ? 'popout' : 'popup' } }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  chrome.runtime.reload();
}

function unlockView(opts = {}) {
  if (mode === 'save') return closeSave();
  touchAbort?.abort(); // this gate's button is a new one: never two prompts
  const todo = locked();
  const touchIds = Object.keys(st.touchUnlock?.wrapped || {});
  const touchOn = todo.some((a) => touchIds.includes(a.id));
  const pinIds = Object.keys(pinRec?.wrapped || {});
  const pinCovers = todo.some((a) => pinIds.includes(a.id));
  const pinDue = !!(pinRec?.persist && pinCovers && pin.passwordDue(st.passwordAt));
  const pinOn = pinCovers && !pinDue;
  const usePassword = !pinOn || !!opts.password;
  const entered = async () => {
    touchAbort?.abort();
    session.remove('unlockTab');
    const problems = await loadVaults();
    if (!problems && await backToPage()) return;
    await loadEquiv();
    await asked;
    vaultView();
    if (problems) status(problems);
    refreshStale();
  };
  const pw = h('input', { type: 'password', required: true });
  const btn = h('button', { className: touchOn ? 'block' : 'primary block' }, 'Unlock');
  const err = h('p', { className: 'err' }, usePassword ? (opts.notice || '') : '');
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      run(btn, err, async () => {
        const opened = await Promise.all(todo.map((a) =>
          bw.unlock(pw.value, a.email, a.kdf, a.protectedKey).then((k) => setKey(a, k)).then(() => true, (e) => e)));
        if (!opened.includes(true)) throw new Error([...new Set(opened.map((e) => e?.message || String(e)))].join('\n'));
        await local.set({ passwordAt: (st.passwordAt = Date.now()) }); // Touch ID and local PIN's every-14-days password check
        await pin.resetPinFails(local, session);
        await entered();
      }, 'Unlocking…').then(() => {
        if (!err.textContent) return;
        pw.setAttribute('aria-invalid', 'true');
        pw.select();
      });
    },
    oninput: () => pw.removeAttribute('aria-invalid'),
  }, field('Master password', pw), err, btn);
  const pinInput = h('input', { type: 'password', autocomplete: 'off', required: true });
  const pinBtn = h('button', { className: touchOn ? 'block' : 'primary block' }, 'Unlock');
  const pinErr = h('p', { className: 'err' }, !usePassword ? (opts.notice || '') : '');
  const pinForm = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      run(pinBtn, pinErr, async () => {
        try {
          await pinKeys(pinInput.value);
        } catch (ex) {
          if (ex?.needPassword) return unlockView({ password: true, notice: ex.message });
          if (ex?.wrongPin) {
            const res = await withStateLock(() => pin.recordPinFail(local, session, !!pinRec?.persist));
            if (res.wiped) {
              pinRec = null;
              st.pinUnlock = undefined;
              return unlockView({ password: true, notice: 'Too many wrong PINs. PIN unlock has been turned off — enter your master password.' });
            }
            throw new Error(`Wrong PIN. ${res.remaining} ${res.remaining === 1 ? 'attempt' : 'attempts'} left.`);
          }
          throw ex;
        }
        await pin.resetPinFails(local, session);
        await entered();
      }, 'Unlocking…').then(() => {
        if (!pinErr.textContent) return;
        pinInput.setAttribute('aria-invalid', 'true');
        pinInput.select();
      });
    },
    oninput: () => pinInput.removeAttribute('aria-invalid'),
  }, field('PIN', pinInput), pinErr, pinBtn);
  // The prompt runs right here, then Ward carries on (the passkey, the page, the list); the toolbar popup moves it to a
  // window only where the prompt closes the popup (touchHere). A dismissed prompt reads "Cancelled"; the form is under it.
  const terr = h('p', { className: 'err' });
  const touchBtn = touchOn && h('button', {
    className: 'primary block touch',
    onclick: () => run(touchBtn, terr, async () => {
      terr.className = 'err';
      try {
        if (toolbar) { if (!await touchHere(terr)) return; } else await touchKeys();
      } catch (e) {
        if (e?.name === 'AbortError') return; // withdrawn: the password or PIN opened Ward, or another view asks now
        terr.className = 'err';
        if (e?.name !== 'NotAllowedError') throw e;
        terr.className = 'muted';
        throw new Error('Cancelled');
      }
      await entered();
    }, 'Waiting for Touch ID…'),
  }, 'Unlock with Touch ID');
  viewInstant = true;
  render(updateBanner(true), gate('Ward is locked', 'Unlock to fill your logins.',
    todo.length > 1 && h('h2', {}, usePassword ? 'Locked vaults · one password for all' : 'Locked vaults'),
    todo.map((a) => whoRow(vaultAvatar(a), a.label, a.email)),
    touchBtn, touchBtn && terr, touchBtn && h('p', { className: 'or' }, usePassword ? 'or use master password' : 'or unlock with PIN'),
    pinDue && usePassword && h('p', { className: 'muted' }, `Enter your master password: it is needed every ${pin.PASSWORD_EVERY_DAYS} days.`),
    usePassword ? form : pinForm,
    h('footer', {},
      pinOn && h('button', { className: 'link', onclick: () => unlockView({ password: !usePassword }) }, usePassword ? 'Use PIN' : 'Use master password'),
      h('button', { className: 'link', onclick: accountsView }, 'Vaults'),
      unlocked().length > 0 && h('button', { className: 'link', onclick: vaultView }, 'Skip'))));
  focusOnOpen(usePassword ? pw : pinInput);
}

function accountsView() {
  if (mode === 'save') return closeSave();
  const rows = accounts.map((a, i) => {
    const label = h('input', { value: a.label, title: 'Label shown on this vault\'s items', onchange: () => update(a, { label: label.value.trim() || a.email }) });
    const remove = h('button', {
      className: 'danger', title: 'Log out and remove this vault from Ward',
      onclick: () => (remove.textContent.startsWith('Sure?') ? removeAccount(a) : (remove.textContent = queued.has(a.id) ? 'Sure? Unsent changes are lost' : 'Sure?')),
    }, 'Remove');
    return h('div', { className: 'row' }, vaultAvatar(a),
      h('div', { className: 'info' }, label, h('small', { title: `${a.email} · ${a.server}${keys[a.id] ? '' : ' · locked'}` }, `${a.email} · ${new URL(a.server).host}${keys[a.id] ? '' : ' · locked'}`)),
      h('div', { className: 'actions' },
        h('button', { className: 'quiet', title: 'Higher autofill priority', ariaLabel: 'Higher autofill priority', disabled: i === 0, onclick: () => move(i, -1) }, icon('up')),
        h('button', { className: 'quiet', title: 'Lower autofill priority', ariaLabel: 'Lower autofill priority', disabled: i === accounts.length - 1, onclick: () => move(i, 1) }, icon('down')),
        remove));
  });
  render(title('Vaults'),
    h('p', { className: 'muted' }, 'Order is the autofill priority: the first vault with a login for the site fills, unless you last used another one there.'),
    h('div', { className: 'list' }, rows),
    h('div', { className: 'inline' },
      h('button', { className: 'primary', onclick: loginView }, 'Add vault'),
      h('button', { onclick: () => (unlocked().length ? vaultView() : unlockView()) }, 'Done')));
}

async function move(i, d) {
  const id = accounts[i]?.id;
  if (!id) return;
  await updateAccounts((list) => {
    const from = list.findIndex((a) => a.id === id), target = from + d;
    if (from < 0 || target < 0 || target >= list.length) return list;
    const next = [...list];
    [next[from], next[target]] = [next[target], next[from]];
    return next;
  });
  accountsView();
}

async function removeAccount(a) {
  const p = `${a.id}:`;
  await withStateLock(async () => {
    // Publish the removal before deleting session data so another popup cannot
    // reopen this account from its persisted key during the cleanup window.
    const latest = normalizedAccounts((await local.get('accounts')).accounts);
    if (!latest.some((x) => x.id === a.id)) return;
    const next = latest.filter((x) => x.id !== a.id);
    await local.set({ accounts: next });
    adoptAccounts(next);
    delete keys[a.id];
    delete lists[a.id];
    const stored = await local.get(`${p}ids`);
    const ids = Array.isArray(stored[`${p}ids`]) ? stored[`${p}ids`] : [];
    try {
      await local.remove([`${p}index`, `${p}index2`, `${p}index3`, `${p}index4`, `${p}eq`, `${p}ids`, `${p}profile`, `${p}folders`, `${p}collections`, ...ids.map((id) => `${p}c:${id}`)]);
      if (queued.delete(a.id)) await (await import('./offline-queue.js')).clearQueue(local, a.id);
    } finally {
      await session.remove([`${p}key`, `${p}list`]);
    }
    const { touchUnlock } = await local.get('touchUnlock');
    if (touchUnlock?.wrapped?.[a.id]) {
      const wrapped = { ...touchUnlock.wrapped };
      delete wrapped[a.id];
      if (Object.keys(wrapped).length) await local.set({ touchUnlock: (st.touchUnlock = { ...touchUnlock, wrapped }) });
      else await local.remove('touchUnlock'), (st.touchUnlock = undefined);
    }
    pinRec = next.length ? await pin.prunePinAccount(local, session, a.id) : (await pin.clearPin(local, session), null);
    st.pinUnlock = pinRec?.persist ? pinRec : undefined;
    const { used = {} } = await local.get('used');
    await local.set({ used: Object.fromEntries(Object.entries(used || {}).filter(([k]) => !k.startsWith(`${a.id}:`))) });
  });
  merge();
  if (accounts.length) accountsView();
  else loginView();
}

async function lockAll() {
  await withStateLock(async () => {
    const stored = await local.get('accounts');
    const latest = normalizedAccounts(stored.accounts);
    // A single global lock avoids deadlocks between two windows locking the
    // same accounts in different orders.
    adoptAccounts(latest);
    keys = Object.create(null);
    lists = Object.create(null);
    vault = archived = [];
    const next = latest.map((a) => { const copy = { ...a }; delete copy.persistKey; return copy; });
    await local.set({ accounts: next }); // first, so background cannot reopen a persisted key in between
    adoptAccounts(next);
    await clearSessionForLock(session);
  });
  unlockView();
}

async function fullItem(a, raw) {
  if (!a || !keys[a.id] || !raw || typeof raw !== 'object') throw new Error('Login is no longer available; sync and try again');
  const { [`${a.id}:profile`]: profile } = await local.get(`${a.id}:profile`);
  if (!profile || typeof profile !== 'object' || typeof profile.privateKey !== 'string') throw new Error('Vault data is missing; sync and try again');
  const [item] = await bw.decryptVault({ profile, ciphers: [raw] }, keys[a.id], null, true);
  if (!item) throw new Error('Could not decrypt this login; sync and try again');
  return { ...item, a: a.id };
}

async function latestList(a) {
  const s = await session.get([`${a.id}:key`, `${a.id}:list`]);
  if (s[`${a.id}:key`] === bw.b64(keys[a.id]) && typeof s[`${a.id}:list`] === 'string') {
    try {
      const cached = JSON.parse(s[`${a.id}:list`]);
      if (validList(cached)) return cached;
    } catch {}
  }
  return Array.isArray(lists[a.id]) ? lists[a.id] : [];
}

// The list only holds what it shows; the details and editing need the raw cipher and its key.
async function loadItem(i) {
  const k = `${i.a}:c:${i.id}`;
  const item = await fullItem(acct(i.a), (await local.get(k))[k]);
  if (!queued.has(i.a)) return item;
  const { overlay } = await import('./offline-queue.js'); // show and edit it as it will be
  return overlay(local, i.a, keys[i.a], item).catch(() => item);
}
// opts: { fill } from the vault list when the item can be filled on this page.
const openItem = async (i, opts, confirmed) => (i.reprompt && !confirmed
  ? repromptView(i, () => openItem(i, opts, true).catch((e) => status(e.message))) : itemView(await loadItem(i), opts));

const answered = new Set(); // 'account:cipher' of re-prompt items whose re-prompt was answered in this popup
async function verify(id, password) {
  const a = acct(id), k = a && keys[id] && await bw.unlock(password, a.email, a.kdf, a.protectedKey);
  if (!k || !keys[id] || bw.b64(k) !== bw.b64(keys[id])) throw new Error('Wrong master password');
}
// Bitwarden's master password re-prompt: the password must open this vault's key again, then back restores the view and next runs.
function repromptView(i, next, back = vaultView) {
  const a = acct(i.a);
  const pw = h('input', { type: 'password', required: true });
  const btn = h('button', { className: 'primary' }, 'Continue');
  const err = h('p', { className: 'err' });
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      run(btn, err, async () => {
        await verify(i.a, pw.value);
        answered.add(`${i.a}:${i.id}`); // the detail pane shows its secrets (masked) from now on, in this popup only
        if (back === vaultView) vaultView();
        await next();
      });
    },
  }, field(`Master password for ${i.name || 'this login'}`, pw), h('div', { className: 'inline' }, btn, h('button', { type: 'button', onclick: back }, 'Cancel')), err);
  render(title('Ward'), form);
  pw.focus();
}

// Applies a saved cipher from the server's reply locally, no full sync needed.
async function storeCipher(a, raw) {
  if (acct(a.id) !== a || !keys[a.id] || !raw?.id) return;
  const p = `${a.id}:`;
  const stored = await local.get(`${p}ids`);
  const ids = Array.isArray(stored[`${p}ids`]) ? stored[`${p}ids`] : [];
  await local.set({ [`${p}c:${raw.id}`]: raw, [`${p}ids`]: ids.includes(raw.id) ? ids : [...ids, raw.id] });
  const base = await latestList(a);
  await setList(a, [...base.filter((i) => i.id !== raw.id), strip(await fullItem(a, raw))].sort(byName));
  merge();
}

async function deleteItem(item) {
  const a = acct(item.a);
  if (!a || !keys[a.id]) return;
  const later = await sendOrQueue(a, { op: 'delete', item }, () => bw.deleteCipher(sess(a), item.id)); // outside the lock, like syncAccount
  await accountTask(a, async () => {
    if (acct(a.id) !== a || !keys[a.id]) return;
    if (!later) { // a queued delete keeps the stored cipher: sending it needs it
      const p = `${a.id}:`;
      const stored = await local.get(`${p}ids`);
      const ids = Array.isArray(stored[`${p}ids`]) ? stored[`${p}ids`] : [];
      await local.remove(`${p}c:${item.id}`);
      await local.set({ [`${p}ids`]: ids.filter((id) => id !== item.id) });
    }
    await setList(a, (await latestList(a)).filter((i) => i.id !== item.id));
    await clearDraft();
    merge();
    vaultView();
  });
  if (later) replayQueued();
}

// Changes made offline (offline-queue.js, loaded only then). Only the popup and its window queue: a page's save offer or
// a passkey is never put off. A vault with changes waiting queues the next one too, so they land in order.
const offline = (e) => (e instanceof TypeError && /fetch|network/i.test(e.message)) || e?.name === 'TimeoutError';
// Runs send(); returns false with its result in change.raw, or true once the change is queued instead.
async function sendOrQueue(a, change, send) {
  if (!draftable() || !queued.has(a.id)) {
    try { return (change.raw = await send()), false; } catch (e) { if (!draftable() || !offline(e)) throw e; }
  }
  const { enqueue } = await import('./offline-queue.js');
  await enqueue(local, a.id, keys[a.id], change);
  queued.add(a.id);
  return true;
}
// The list shows a queued edit at once. Its revision is marked, so the next sync reads the server's copy again.
async function listQueued(a, id, patch) {
  await setList(a, (await latestList(a)).map((i) => (i.id === id ? { ...i, ...patch, rev: 'queued' } : i)).sort(byName));
  merge();
}

async function pendingInfo() {
  let n = 0, attention = 0;
  if (queued.size) {
    const { pending } = await import('./offline-queue.js');
    for (const a of unlocked().filter((x) => queued.has(x.id))) {
      try {
        const list = await pending(local, a.id, keys[a.id]);
        n += list.length;
        attention += list.filter((e) => e.conflict || e.error).length;
        if (!list.length) queued.delete(a.id);
      } catch { attention++; }
    }
  }
  waiting = n || attention ? { n, attention } : null;
  const bar = document.getElementById('pending');
  if (bar) paintPending(bar);
}
function paintPending(bar) {
  bar.hidden = !waiting;
  if (!waiting) return bar.replaceChildren();
  const { n, attention } = waiting;
  bar.replaceChildren(h('span', {}, attention ? `${attention} offline change${attention === 1 ? ' needs' : 's need'} your answer.` : `${n} change${n === 1 ? '' : 's'} waiting to be sent.`),
    h('button', { type: 'button', className: 'link', onclick: () => tool('queueView') }, 'Review'));
}
let replaying = null;
const replayQueued = () => (replaying ||= (async () => {
  let done = 0;
  for (const a of unlocked()) {
    if (!queued.has(a.id) || navigator.onLine === false) continue;
    try {
      const q = await import('./offline-queue.js');
      const r = await q.replay(local, a.id, keys[a.id], sess(a));
      done += r.done;
      if (r.done) await syncAccount(a);
      if (!r.left) queued.delete(a.id);
    } catch (e) { console.warn('Offline changes not sent', e); }
  }
  merge();
  await pendingInfo();
  if (done && document.getElementById('search')) redrawList();
})().finally(() => (replaying = null)));
function redrawList() {
  const q = document.getElementById('search'), focused = document.activeElement === q, at = q?.selectionStart;
  vaultView();
  const fresh = document.getElementById('search');
  if (focused) (fresh.focus(), fresh.setSelectionRange?.(at, at));
}
globalThis.addEventListener?.('online', () => queued.size && draftable() && replayQueued());

// Archive or unarchive, then back to the list; the server's reply updates this item alone.
async function setArchived(item, on) {
  const a = acct(item.a);
  if (!a || !keys[a.id]) return;
  const change = { op: on ? 'archive' : 'unarchive', item };
  const later = await sendOrQueue(a, change, () => (on ? bw.archiveCipher : bw.unarchiveCipher)(sess(a), item.id)); // outside the lock, like syncAccount
  await accountTask(a, async () => {
    if (later) await listQueued(a, item.id, { archivedDate: on ? new Date().toISOString() : undefined });
    else await storeCipher(a, change.raw);
    vaultView();
    status(on ? `Archived ${item.name || 'item'}.` : `Unarchived ${item.name || 'item'}.`, true,
      ['Undo', () => setArchived(item, !on).catch((e) => status(e.message))]);
  });
  if (later) replayQueued();
}
const archiveButton = (item, ask = (fn) => fn()) => {
  const on = !item.archivedDate;
  const b = h('button', { type: 'button', className: 'link archive', title: on ? 'Keep it out of the list, search and autofill' : 'Put it back in the list and autofill',
    onclick: () => ask(() => run(b, document.getElementById('status'), () => setArchived(item, on), on ? 'Archiving…' : 'Unarchiving…')) }, on ? 'Archive' : 'Unarchive');
  return b;
};

// Favorite, Move, Clone, Attach and Archive under an item's details; the files block (attachments.js) sits above them.
function itemActions(item, ask = (fn) => fn(), files) {
  const link = (label, title, fn) => {
    const b = h('button', { type: 'button', className: 'link', title, onclick: () => ask(() => run(b, document.getElementById('status'), fn)) }, label);
    return b;
  };
  return h('div', { className: 'inline wrap under' },
    link(item.fav ? 'Unfavorite' : 'Favorite', item.fav ? 'Take it out of Favorites' : 'Keep it at the top of the list', () => toggleFavorite(item)),
    link('Move…', 'Folder and collections', () => tool('moveView', item)),
    item.viewPassword !== false && link('Clone', 'Make a copy in your vault', () => tool('cloneItem', item)),
    files && !item.raw?.attachments?.length && link('Attach…', 'Attach a file', () => showFiles(files, item)),
    archiveButton(item, ask));
}
async function toggleFavorite(item) {
  const a = acct(item.a);
  const raw = await bw.api(sess(a), `/ciphers/${item.id}/partial`, 'PUT', { folderId: item.folder || null, favorite: !item.fav });
  await accountTask(a, () => storeCipher(a, raw));
  if (splitView()) return vaultView();
  itemView(await loadItem(item));
}
async function showFiles(box, item) {
  const { attachmentsSection } = await import('./attachments.js');
  const full = item.raw ? item : await loadItem(item), a = acct(full.a);
  if (!a || !keys[a.id] || !box.isConnected) return;
  const key = `${full.a}:${full.id}`;
  box.replaceChildren(attachmentsSection({ h, session: sess(a), item: full,
    guard: (fn) => (full.reprompt && !answered.has(key) ? repromptView(full, fn) : fn()),
    // the toolbar popup closes under a file dialog on some systems: choose the file in a window
    pick: toolbar ? () => popOutApp().catch((e) => status(e.message)) : null,
    onChange: async () => {
      await syncAccount(a);
      merge();
      if (splitView()) vaultView();
      else itemView(await loadItem(full));
    } }));
}

async function saveItem(a, item, value, authorize = async () => true) {
  let saved = false;
  if (acct(a.id) !== a || !keys[a.id]) return saved;
  if (item && (!item.raw || item.raw.edit === false)) throw new Error(item?.raw?.edit === false ? 'This login is read-only' : 'Login is no longer available; sync and try again');
  // Keep the revision captured when the edit form opened. Reloading a newer
  // raw cipher here would turn a concurrent edit into an overwrite instead
  // of letting the server's lastKnownRevisionDate reject it.
  if (!await authorize()) return saved;
  const change = { op: item ? 'update' : 'create', item, v: value };
  let later;
  try {
    later = await sendOrQueue(a, change, () => bw.saveCipher(sess(a), keys[a.id], item, value)); // outside the lock, like syncAccount
  } catch (e) {
    if (/\(409\)/.test(e?.message || '')) throw new Error('Login changed elsewhere; sync and try again');
    throw e;
  }
  if (later) {
    if (item) await accountTask(a, async () => listQueued(a, item.id, { ...strip(await loadItem({ a: a.id, id: item.id })), a: a.id, d: undefined, dv: undefined }));
    replayQueued();
    return true;
  }
  const raw = change.raw;
  await accountTask(a, async () => {
    if (!await authorize()) return;
    const sessionKey = await session.get(`${a.id}:key`);
    if (acct(a.id) === a && keys[a.id] && sessionKey[`${a.id}:key`] === bw.b64(keys[a.id])) {
      await storeCipher(a, raw);
      saved = true;
    }
  });
  return saved;
}

// action: [label, fn], a link beside the message (it stays until the view changes); a message with none fades after 2.5 s.
function status(msg, ok, action) {
  const el = document.getElementById('status');
  if (!el) return;
  el.replaceChildren(msg); // also drops an earlier action link
  el.classList.toggle('ok', !!ok);
  if (action) el.append(' ', h('button', { type: 'button', className: 'link', onclick: action[1] }, action[0]));
  else if (ok) setTimeout(() => el.textContent === msg && (el.textContent = ''), 2500);
}
// Copies a login's username, then asks background.js to put its password on the clipboard at the next paste in a tab of
// this site (Settings > Copying). It says whether it will (not for a re-prompt item, a hidden password, a page that isn't
// https or the setting off). A login that doesn't match this page also offers to add the page to its URLs, so Ward fills it
// here next time.
async function copyUser(btn, item) {
  await copy(btn, item.username, false);
  status(''); // an offer for another login no longer applies
  const r = st.pasteNext === false ? null : await chrome.runtime.sendMessage({ wardPasteArm: `${item.a}:${item.id}`, url: pageUrl }).catch(() => null);
  const msg = r?.armed ? 'Password next: paste to copy it.' : '';
  if (!/^https:\/\//i.test(pageUrl || '') || onApp || item.reprompt || bw.forSite([item], pageUrl, (i) => equiv.get(i.a), rank, st.used).length) return msg && status(msg, true); // never the app's own address
  const origin = new URL(pageUrl).origin;
  status(msg, true, [`Add ${host} to this login`, () => addSite(item, origin).then(() => status(`Added ${host} to ${item.name}.`, true), (e) => status(e.message))]);
}
// The page's origin as one more URL of a login (the edit form's save path, nothing else changes).
async function addSite(item, origin) {
  const full = await loadItem(item), a = acct(item.a);
  if (full.uris.includes(origin)) return;
  if (!await saveItem(a, full, { ...full, uris: [...full.uris, origin] })) throw new Error('Vault locked or removed before the save finished');
}

// Copies and confirms on the button itself (✓ for a moment). secret: Ward clears the clipboard 30 s later
// (Settings > Clear copied secrets), through the service worker, since this popup closes long before that.
async function copy(btn, text, secret = true) {
  await navigator.clipboard.writeText(text);
  if (secret && st.clearClipboard !== false) chrome.runtime.sendMessage({ wardClipboardClear: true }).catch(() => {});
  if (!btn) return;
  const kids = [...btn.childNodes];
  btn.classList.add('done');
  btn.replaceChildren(icon('check'));
  setTimeout(() => (btn.classList.remove('done'), btn.replaceChildren(...kids)), 1100);
}

async function fill(item, confirmed) {
  const key = keys[item.a];
  if (!key) return status('Vault locked; unlock it before filling');
  if (item.reprompt && !confirmed) return repromptView(item, () => fill(item, true));
  if (typeOf(item) === 3 || typeOf(item) === 4) return fillForm(item, key);
  let code = null;
  if (item.totp && st.copyTotp !== false) code = (await bw.totp(item.totp).catch(() => null))?.code; // Settings > Copying
  const guard = async () => {
    const current = await session.get(`${item.a}:key`);
    return keys[item.a] === key && current[`${item.a}:key`] === bw.b64(key);
  };
  const no = bw.blockedSites(st.noSignInSites); // never a re-prompt login; checked per frame too
  const submit = st.signInAfterFill !== false && !item.reprompt && !bw.siteBlocked(no, pageUrl || '') && ((u) => !bw.siteBlocked(no, u));
  const ok = await fillTab(tab.id, item, equiv.get(item.a), code, guard, signin, st.fillTotpNext !== false, submit).catch((e) => status(e.message));
  if (!ok) return ok === false && status('No login form for this login on the page');
  if (!await guard()) return status('Vault locked before filling finished');
  await markUsed(item); // before the clipboard, which can throw and leave the fill unrecorded
  if (code) await copy(null, code); // the one-time code, ready to paste on the next step
  window.close();
}

// Ward: a card or identity into the page's checkout/address form (see autofill.js fillFormTab and formfill.js).
async function fillForm(item, key) {
  const guard = async () => {
    const current = await session.get(`${item.a}:key`);
    return keys[item.a] === key && current[`${item.a}:key`] === bw.b64(key);
  };
  let n;
  try { n = await fillFormTab(tab.id, item, guard); } catch (e) { return status(e.message); }
  if (!n) return status(`No ${typeOf(item) === 3 ? 'card' : 'address or contact'} fields found on this page`);
  if (!await guard()) return status('Vault locked before filling finished');
  await markUsed(item);
  window.close();
}

// --- icons (24-unit outline paths, drawn with SVG DOM, no markup strings) ------------------------------------
const ICONS = {
  search: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14M20 20l-4-4',
  user: 'M12 4a4 4 0 1 0 0 8a4 4 0 0 0 0-8M4 20a8 8 0 0 1 16 0',
  key: 'M8 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8M12 12h9M18 12v3M21 12v2',
  card: 'M3 6h18v12H3zM3 10h18M7 15h3',
  hash: 'M9 4 7 20M17 4l-2 16M4 9h16M3 15h16',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  open: 'M9 6l6 6-6 6',
  back: 'M19 12H5M11 6l-6 6 6 6',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6',
  launch: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6', // pop out into a mini window of its own
  globe: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18M3 12h18M12 3c2.4 2.5 3.6 5.5 3.6 9s-1.2 6.5-3.6 9M12 3c-2.4 2.5-3.6 5.5-3.6 9s1.2 6.5 3.6 9',
  check: 'M5 12l5 5 9-10',
  plus: 'M12 5v14M5 12h14',
  x: 'M6 6l12 12M18 6 6 18',
  sync: 'M20 11a8 8 0 0 0-14-5l-2 2M4 4v4h4M4 13a8 8 0 0 0 14 5l2-2M20 20v-4h-4',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  shield: 'M12 3l7 2.8V11c0 4.6-2.9 8-7 10-4.1-2-7-5.4-7-10V5.8zM9.6 11.4h4.8v3.6H9.6zM10.6 11.4V10a1.4 1.4 0 0 1 2.8 0v1.4', // Ward's mark (the gate)
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  gear: 'M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1',
  person: 'M12 5a3 3 0 1 0 0 6a3 3 0 0 0 0-6M6 19a6 6 0 0 1 12 0',
  note: 'M6 3h9l4 4v14H6zM9 12h7M9 16h5',
  passkey: 'M9 4a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7M3 20a6 6 0 0 1 9.5-4.9M17.5 11a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5M17.5 16v5M17.5 19h2', // as in the in-page menu
  redo: 'M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5', // generate another
  send: 'M22 2 9 15M22 2l-7 20-6-7-7-6Z',
  star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.6l6.2-.9z',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  stack: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  dice: 'M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M8.5 8.5h0M15.5 8.5h0M12 12h0M8.5 15.5h0M15.5 15.5h0',
};
function icon(name, size = 16) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}
const PALETTE = ['#2f6fec', '#e2553f', '#16a34a', '#9333ea', '#ea8a0c', '#0891b2', '#db2777', '#4b5563'];
const hue = (s) => PALETTE[[...String(s || '?')].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];
// big: the detail pane's 40px avatar (.av.big), its icon at that size
function avatar(i, big) {
  const t = typeOf(i), className = big ? 'av big' : 'av';
  if (t === 1) return h('span', { className, style: `background:${hue(i.name)}` }, (i.name || '?').trim()[0]?.toUpperCase() || '?');
  return h('span', { className, style: `background:${t === 3 ? '#374151' : t === 4 ? '#0891b2' : '#6b7280'}` }, icon(t === 3 ? 'card' : t === 4 ? 'person' : t === 5 ? 'key' : 'note', big ? 22 : 16));
}

// Windows background.js opens for a page (passkey, save offers) share one layout, built from the popup's own parts:
// the brand bar (so it is clearly Ward, not the page), a title that names the site, choices as list rows, then one
// action row (primary first, the way out last). The window fills its width and fits its height to the content.
const siteAvatar = (name) => h('span', { className: 'av', style: `background:${hue(name)}` }, (name || '?').trim()[0]?.toUpperCase() || '?');
const promptHead = (heading) => [h('div', { className: 'bar' }, h('span', { className: 'brand' }, 'Ward')), title(heading)];
const promptActions = (...kids) => h('div', { className: 'inline wrap' }, ...kids);
const choice = (i, name, sub, ...btns) => h('div', { className: 'item choice' }, i ? avatar(i) : siteAvatar(name),
  h('div', { className: 'info' }, h('b', { title: name }, name), sub && h('small', {}, sub)), h('div', { className: 'actions' }, ...btns));

// The one-time code button: a pie that empties as the code's time runs out (red for the last 5 s); a click copies the
// current code. The digits stay off screen (screen shares, shoulders); Fill and the copy put them on the clipboard.
function codeButton(i) {
  const ring = h('span', { className: 'ring' });
  const b = h('button', { className: 'totp', title: `Copy one-time code · ${i.name}` }, ring);
  b.addEventListener('click', (e) => (e.stopPropagation(), guarded(i, async () => copy(b, (await bw.totp(i.totp)).code))));
  b._tick = () => bw.totp(i.totp).then((t) => {
    ring.style.setProperty('--p', String(Math.round((t.remaining / (t.period || 30)) * 100)));
    ring.classList.toggle('low', t.remaining <= 5);
  }, () => (ring.classList.add('bad'), (b.title = `The one-time code secret for ${i.name} is not valid`)));
  b._tick();
  return b;
}
setInterval(() => document.querySelectorAll('.totp').forEach((b) => !b.classList.contains('done') && b._tick?.()), 1000);

// Layout (option E): search, type chips, then quiet rows. The selected row (this site's best match when the popup
// opens; any row you click) keeps its one-click actions visible; other rows show them on hover. Actions sit in fixed
// slots (user, password, code) so they never shift, then Fill for what can be filled here. Clicking a row only
// selects it; Fill, Enter or a double-click fills. Feedback appears on the button itself.
let selectedKey = null;
// The last search is kept in memory for a minute, so copying a username, pasting it into the page and reopening Ward
// finds the search again (only for the same site; a fresh open shows this site's logins as usual).
const LAST_SEARCH_TTL = 5 * 60e3;
const DRAFT_TTL = 30 * 60e3;
const draftable = () => !mode || mode === 'popout';
const saveDraft = (d) => (draftable() ? session.set({ 'draft:popup': { ...d, at: Date.now() } }).catch(() => {}) : Promise.resolve());
const clearDraft = () => (draftable() ? session.remove('draft:popup').catch(() => {}) : Promise.resolve());
const remember = () => session.set({ lastSearch: { query, kind, selectedKey, host, at: Date.now() } }).catch(() => {});
// Opens Ward in a standalone mini window (#popout=) so you can flip between the page and Ward without losing state.
// Remembers the window's moved/resized bounds in localStorage (chrome.storage writes rebuild the SW vault cache).
async function popOutApp(defaultW = 680, defaultH = 580, before = null, then = null) {
  if (before) await before();
  await remember();
  const key = crypto.randomUUID();
  let at = null;
  try { at = JSON.parse(localStorage.wardPopout || 'null'); } catch {}
  if (![at?.left, at?.top, at?.width].every(Number.isFinite)) at = null;
  const w = at ? Math.min(Math.max(at.width, 380), 1040) : defaultW;
  const ht = at && Number.isFinite(at.height) ? Math.min(Math.max(at.height, 420), 900) : defaultH;
  await session.set({ [`popout:${key}`]: { url: pageUrl, host, matchUrl, siteHost, onApp, signin, windowId: pageWindow, tabId: pageTab, then } });
  await openWindow(`popout=${key}`, w, ht, at && { left: at.left, top: at.top });
}
async function trackPopoutBounds() {
  const me = await chrome.windows.getCurrent().catch(() => null);
  // remembered once moved or resized by hand, so an untouched window keeps opening under the toolbar icon
  if (me) chrome.windows.onBoundsChanged?.addListener((w) => w.id === me.id
    && (w.left !== me.left || w.top !== me.top || w.width !== me.width || w.height !== me.height)
    && (localStorage.wardPopout = JSON.stringify({ left: w.left, top: w.top, width: w.width, height: w.height })));
}
let restored = false;
const searchText = new WeakMap(); // item -> its search text, built on first search
async function sendView(note) {
  const head = app.firstChild, a = note ? acct(note.a) : unlocked()[0];
  try {
    const { openSend } = await import('./send.js');
    const full = note && await loadItem(note);
    if (a && keys[a.id] && head === app.firstChild)
      openSend({ h, title, field, render, copy, vaultView, unlocked, keys, sess, accountTask }, a, full);
  } catch { status('Could not open Send.'); }
}

// The screens behind "More" (vault-tools.js), imported only when one opens.
const vaultUi = () => ({ h, title, field, render, run, status, icon, avatar, local, keys, sess, acct, unlocked, accountTask, syncAccount, merge,
  storeCipher, loadItem, itemView, openItem, vaultView, answered, verify, queued, replayQueued, vault: () => vault, archived: () => archived,
  setScope: (next) => ((scope = next), (kind = 0), (query = ''), (selectedKey = null), vaultView()),
  newItem: (t) => ((kind = t), editView(null)), toolbar: () => toolbar, popOut: (then) => popOutApp(680, 580, null, then).catch((e) => status(e.message)) });
const tool = (name, ...args) => import('./vault-tools.js').then((m) => m[name](vaultUi(), ...args)).catch((e) => status(e.message));

function vaultView() {
  if (mode === 'item' || mode === 'qr') return window.close(); // these windows have no list: Back, a delete or a failed load close them
  if (mode === 'save' && !sv) return closeSave();
  if (pk) return passkeyView();
  if (sv) return saveView();
  const multi = accounts.length > 1;
  const formPage = /^https:\/\//i.test(pageUrl || ''); // cards and identities fill only on https pages
  const keyOf = (i) => `${i.a}:${i.id}`;
  let rows = [], here = [];
  const q = h('input', {
    id: 'search', type: 'search', placeholder: 'Search Ward', value: query, autocomplete: 'off',
    oninput: () => ((query = q.value), (selectedKey = null), (typing = true), draw(), (typing = false), remember()),
    onkeydown: (e) => {
      const at = rows.findIndex((r) => r.key === selectedKey);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (e.key === 'ArrowDown' && at === rows.length - 1) drawMore();
        const next = rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) (select(next.key, true), remember());
      } else if (e.key === 'Enter' && rows[at]) primary(rows[at].item);
    },
  });
  const kinds = h('nav', { className: 'kinds' });
  const list = h('div', { className: 'list' });
  const canFill = unlockMode && !!pageUrl;
  const fillable = (i) => canFill && !i.archivedDate && (typeOf(i) === 1 ? here.includes(i) : (typeOf(i) === 3 || typeOf(i) === 4) && formPage);
  const open = (i) => openItem(i, fillable(i) ? { fill: () => fill(i, true) } : {}).catch((e) => status(e.message));
  const primary = (i) => (fillable(i) ? fill(i) : open(i));
  const act = (name, title, fn, className = '') => {
    const b = h('button', { title, className }, icon(name));
    b.addEventListener('click', (e) => (e.stopPropagation(), fn(b)));
    return b;
  };
  const slot = () => h('span', { className: 'slot' });
  const sub = (i) => {
    const t = typeOf(i), c = i.card || {}, d = i.identity || {};
    if (t === 5) return [i.sshKey?.publicKey?.split(' ')[0], i.sshKey?.keyFingerprint].filter(Boolean).join(' · ') || 'SSH key';
    return t === 1 ? i.username || '(no username)'
      : t === 3 ? [`${c.brand || 'Card'} •••• ${(c.number || '').replace(/\D/g, '').slice(-4) || '????'}`, c.expMonth || c.expYear ? `${String(c.expMonth || '?').padStart(2, '0')}/${String(c.expYear || '??').slice(-2)}` : ''].filter(Boolean).join(' · ')
      : t === 4 ? [[d.firstName, d.lastName].filter(Boolean).join(' '), d.city || d.email].filter(Boolean).join(' · ')
      : 'Secure note';
  };
  const actions = (i) => {
    const t = typeOf(i), c = i.card || {}, d = i.identity || {}, out = [];
    const secret = (name, title, value) => act(name, `${title} · ${i.name}`, (b) => guarded(i, () => copy(b, value())));
    if (t === 1) {
      out.push(i.username ? act('user', `Copy username · ${i.name}`, (b) => copyUser(b, i)) : slot());
      out.push(i.password && i.viewPassword !== false ? secret('key', 'Copy password', () => i.password) : slot());
      if (i.totp) out.push(codeButton(i));
    } else if (t === 3) {
      out.push(c.number ? secret('card', 'Copy card number', () => c.number.replace(/\s+/g, '')) : slot());
      out.push(c.code ? secret('hash', 'Copy security code', () => c.code) : slot());
    } else if (t === 4) {
      if (d.email) out.push(act('mail', `Copy email · ${i.name}`, (b) => copy(b, d.email, false)));
    } else if (t === 5) {
      if (i.sshKey?.publicKey) out.push(act('copy', `Copy public key · ${i.name}`, (b) => copy(b, i.sshKey.publicKey, false)));
    } else if (i.note) {
      out.push(act('copy', `Copy note · ${i.name}`, (b) => guarded(i, () => loadItem(i).then((f) => copy(b, f.notes || '')).catch((e) => status(e.message)))));
    }
    out.push(act('open', `Open · ${i.name}`, () => open(i)));
    if (fillable(i)) {
      const f = h('button', { className: 'fill', title: `Fill · ${i.name}` }, 'Fill');
      f.addEventListener('click', (e) => (e.stopPropagation(), fill(i)));
      out.push(f);
    }
    return h('div', { className: 'acts' }, ...out);
  };
  const itemRow = (i) => {
    const detail = sub(i);
    const el = h('div', { className: 'item', ondblclick: () => primary(i) },
      avatar(i),
      h('div', { className: 'info' },
        h('b', { title: i.name || '(no name)' }, i.name || '(no name)', multi && h('span', { className: 'vaultdot', title: acct(i.a)?.label, style: `background:${COLORS[rank(i.a) % COLORS.length]}` })),
        h('small', { title: detail }, detail, i.reprompt ? ' · 🔒' : '')));
    el.addEventListener('click', () => (select(keyOf(i)), remember()));
    el.addEventListener('pointerenter', () => withActions(el, i));
    el.dataset.key = keyOf(i);
    return el;
  };
  // A row's buttons are hidden unless it is hovered or selected, so they are built then (the first hover, or
  // selection) rather than for every row drawn: a keystroke in the search builds a few elements, not hundreds.
  const withActions = (el, i) => el.acts || el.append((el.acts = actions(i)));
  const select = (key, scroll) => {
    selectedKey = key;
    for (const r of rows) {
      r.el.classList.toggle('sel', r.key === key);
      if (r.key === key) withActions(r.el, r.item);
    }
    if (scroll) rows.find((r) => r.key === key)?.el.scrollIntoView({ block: 'nearest' });
    if (!detail) return;
    // while typing, the pane follows once the typing pauses: a keystroke redraws the list, not the details too
    clearTimeout(paneTimer);
    const item = rows.find((r) => r.key === key)?.item;
    if (typing && detail.firstChild) paneTimer = setTimeout(() => showDetail(item, true), 150);
    else showDetail(item, typing);
  };
  // The split view's detail pane: the selected item from the list's own entry, built when the selection changes (not
  // per keystroke while it stays). No decrypt: notes load when shown; a re-prompt item's secrets wait for its re-prompt.
  let detail = null, shownItem, paneTimer, typing = false;
  const showDetail = (i, fromTyping = false) => {
    if (i === shownItem && detail.firstChild) return;
    const had = !!detail.firstChild;
    shownItem = i;
    if (!i) return detail.replaceChildren(h('p', { className: 'empty' }, rows.length ? 'Select an item to see its details.' : ''));
    const k = keyOf(i), locked = !!i.reprompt && !answered.has(k), name = i.name || '(no name)';
    const ask = (fn) => (locked ? repromptView(i, fn) : fn());
    const edit = () => ask(() => loadItem(i).then((f) => (f.raw?.edit === false ? itemView(f, fillable(i) ? { fill: () => fill(i, true) } : {}) : editView(f)), (e) => status(e.message)));
    const fillBtn = fillable(i) && h('button', { className: 'primary', title: `Fill · ${name}`, onclick: () => fill(i) }, 'Fill');
    const editBtn = h('button', { title: `Edit · ${name}`, onclick: edit }, 'Edit');
    // Drawn at once from the list's entry, then again from the full item (custom fields, the notes, password history):
    // the pane holds every field, and scrolls when they don't fit.
    const card = (item) => {
      const facts = detailRows(item, { locked });
      return facts.length ? h('div', { className: 'details card' }, ...facts) : h('p', { className: 'empty' }, 'Nothing saved in this item yet.');
    };
    let facts = card(i);
    const files = h('div', { className: 'files' });
    const edited = i.rev && new Date(i.rev);
    detail.replaceChildren(...[
      h('div', { className: 'bar dhead' }, avatar(i, true), h('h1', {}, name), h('span', { className: 'hacts' }, fillBtn, typeOf(i) === 2 && h('button', { onclick: () => ask(() => sendView(i)) }, 'Send a copy'), editBtn)), // Fill and Edit up at the right
      multi && h('p', { className: 'muted' }, vaultTag(i.a)),
      facts,
      edited && !isNaN(edited) && h('p', { className: 'muted edited' }, `Last edited ${shortDate(edited)}`),
      files, itemActions(i, ask, files)].filter(Boolean));
    detail.scrollTop = 0;
    if (had && !fromTyping) fadeEl(detail, 140);
    if (!locked) loadItem(i).then((full) => {
      if (shownItem !== i || !facts.isConnected) return;
      const next = card({ ...full, reprompt: i.reprompt });
      facts.replaceWith(next);
      facts = next;
      if (full.raw.attachments?.length) showFiles(files, { ...full, reprompt: i.reprompt }).catch((e) => status(e.message));
    }, () => {});
  };
  // Worked out once per view, not per keystroke: this site's logins, recent items, and each item's search text.
  here = matchUrl ? bw.forSite(vault, matchUrl, (i) => equiv.get(i.a), rank, st.used) : [];
  const hereSet = new Set(here);
  const byKey = new Map(vault.map((i) => [keyOf(i), i]));
  const recentAll = Object.entries(st.used || {}).sort((a, b) => b[1] - a[1]).map(([k]) => byKey.get(k)).filter(Boolean);
  const textOf = (i) => {
    let t = searchText.get(i);
    if (t === undefined) searchText.set(i, (t = [i.name, i.username, ...(i.uris || []), i.card?.brand, i.card?.cardholderName, (i.card?.number || '').slice(-4),
      i.identity?.firstName, i.identity?.lastName, i.identity?.email, i.identity?.city, i.identity?.company].filter(Boolean).join(' ').toLowerCase()));
    return t;
  };
  // Rows are drawn in chunks: the first CHUNK at once (the popup shows about ten), the rest when the list scrolls
  // near its end or the arrow keys walk past the last drawn row. Typing never builds hundreds of rows.
  const CHUNK = 30;
  let queue = [], qi = 0, sentinel = null; // rows still to draw, and how far drawMore got
  const more = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && drawMore(), { root: list, rootMargin: '200px' })
    : { observe() {}, disconnect() {} };
  const drawMore = () => {
    if (qi >= queue.length) return false;
    const out = [];
    for (let n = 0; qi < queue.length && n < CHUNK;) {
      const next = queue[qi++];
      if (next.head) { out.push(next.head); continue; }
      const el = itemRow(next.item);
      rows.push({ key: keyOf(next.item), item: next.item, el });
      out.push(el);
      n++;
    }
    sentinel?.remove();
    sentinel = null;
    if (qi < queue.length) {
      sentinel = h('div', { className: 'more' });
      out.push(sentinel);
    }
    list.append(...out);
    if (sentinel) more.observe(sentinel);
    return true;
  };
  // short names, so they fit the side column; SSH only once there is a key
  const hasSsh = vault.some((i) => i.type === 5);
  if (kind === 5 && !hasSsh) kind = 0;
  const kindChoices = [[0, 'All'], ...KINDS.filter(([t]) => t !== 5 || hasSsh).map(([t, label]) => [t, t === 4 ? 'IDs' : t === 5 ? 'SSH' : label])];
  const kindBtns = kindChoices.map(([t, label]) =>
    h('button', { className: t === kind ? 'on' : '', onclick: () => { if (kind === t) return; kind = t; kindPicked = true; selectedKey = null; syncKinds(true); draw(); remember(); q.focus(); } }, label));
  kinds.append(...kindBtns, h('button', { className: 'morebtn', title: 'Favorites, folders, Trash, Archive and tools', onclick: () => tool('browseView') }, 'More'));
  const inScope = (i) => !scope || scope.t === 'archived' || (scope.t === 'fav' ? !!i.fav : i.a === scope.a && (scope.t === 'folder' ? i.folder === scope.id : !!i.cols?.includes(scope.id)));
  const scopeLine = scope && h('div', { className: 'scope' }, h('span', { title: scope.name }, scope.name),
    h('button', { type: 'button', className: 'quiet', title: 'Show everything', ariaLabel: 'Show everything', onclick: () => ((scope = null), (selectedKey = null), vaultView()) }, icon('x', 13)));
  const syncKinds = (anim) => {
    let on = kindBtns[0];
    kindBtns.forEach((b, idx) => { const isOn = kindChoices[idx][0] === kind; b.classList.toggle('on', isOn); if (isOn) on = b; });
    glidePill(kinds, on, anim);
  };
  const draw = () => {
    const s = q.value.trim().toLowerCase();
    const pool = scope ? (scope.t === 'archived' ? archived : vault).filter(inScope) : vault;
    const ofKind = kind ? pool.filter((i) => typeOf(i) === kind) : pool;
    const groups = [];
    if (s) {
      const hits = ofKind.filter((i) => textOf(i).includes(s));
      groups.push([`${hits.length} match${hits.length === 1 ? '' : 'es'}`, [...hits.filter((i) => hereSet.has(i)), ...hits.filter((i) => !hereSet.has(i))]]);
    } else if (scope) groups.push([`${scope.name} · ${ofKind.length}`, ofKind]);
    else {
      const site = (!kind || kind === 1) ? here : [];
      if (site.length) groups.push([`For ${siteHost}`, site]);
      if (!kind) {
        const favs = vault.filter((i) => i.fav && !hereSet.has(i));
        if (favs.length) groups.push(['Favorites', favs]);
        const recent = recentAll.filter((i) => !hereSet.has(i) && !i.fav).slice(0, 5), shown = new Set([...site, ...favs, ...recent]);
        if (recent.length) groups.push(['Recent', recent]);
        groups.push([`All items · ${vault.length}`, ofKind.filter((i) => !shown.has(i))]);
      } else groups.push([KINDS.find(([t]) => t === kind)[1], ofKind.filter((i) => !hereSet.has(i))]);
    }
    rows = [];
    queue = [];
    qi = 0;
    more.disconnect();
    sentinel = null;
    for (const [label, items] of groups) {
      if (!items.length) continue;
      const head = h('div', { className: 'group' }, h('span', {}, label));
      if ((kind === 3 || kind === 4) && formPage && label === KINDS.find(([t]) => t === kind)?.[1])
        head.append(h('button', { className: 'link', title: `New ${kindName(kind)} from the form on this page`, onclick: () => fromPage(kind).catch((e) => status(e.message)) }, 'from page'));
      queue.push({ head });
      for (const item of items) queue.push({ item });
    }
    list.replaceChildren();
    drawMore();
    if (!rows.length) list.append(h('p', { className: 'empty' }, s ? 'Nothing matches.'
      : scope?.t === 'archived' ? 'Nothing archived.' : scope ? 'Nothing here.' : kind ? `No ${KINDS.find(([t]) => t === kind)[1].toLowerCase()} yet.` : 'No items yet. Press + to add one.'));
    const keep = rows.find((r) => r.key === selectedKey);
    // this site's best login when it is listed, else (searching, or the split view, which always shows an item) the first row
    const site = !scope && here.length && (!kind || kind === 1) && rows.find((r) => r.key === keyOf(here[0]))?.key;
    select(keep ? selectedKey : site || ((s || detail) && rows[0] ? rows[0].key : null));
  };
  const last = Math.min(...unlocked().map((a) => a.lastSync || 0));
  const ago = last ? Math.round((Date.now() - last) / 60e3) : null;
  const barBtn = (name, title, onclick, id) => h('button', { title, onclick, id }, icon(name, 17));
  const syncBtn = barBtn('sync', `Sync now (Ctrl+S)${ago == null ? '' : ` · last synced ${ago < 1 ? 'just now' : ago < 120 ? `${ago} min ago` : `${Math.round(ago / 60)} h ago`}`}`,
    () => (syncBtn.classList.add('spinning'), run(syncBtn, document.getElementById('status'), syncAll).finally(() => syncBtn.classList.remove('spinning'))), 'sync');
  const stillLocked = locked().length;
  const split = splitView();
  const pane = split && h('div', { className: 'pane' }, (detail = h('div', { className: 'detail' })));
  // the generator: in the split view a panel over the detail pane (the list stays), else a view of its own
  const genBtn = barBtn('dice', 'Generator', () => (split ? genPanel(pane, genBtn) : generatorView()));
  const btns = [barBtn('send', 'Send', () => sendView()), barBtn('plus', 'New item', () => editView(null)), genBtn, syncBtn, barBtn('lock', 'Lock all vaults', lockAll),
    barBtn('gear', 'Settings', settingsView), toolbar && barBtn('launch', 'Open in a new window', () => popOutApp().catch((e) => status(e.message)))].filter(Boolean);
  const search = h('header', {}, icon('search'), q), statusLine = h('p', { id: 'status', className: 'err' });
  const update = updateBanner();
  const pendingBar = h('div', { className: 'update', id: 'pending' });
  paintPending(pendingBar);
  const foot = (stillLocked > 0 || multi) && h('footer', {},
    h('span', {}, stillLocked > 0 && h('button', { className: 'link', onclick: unlockView }, `${stillLocked} locked`)),
    h('button', { className: 'link', onclick: accountsView }, `Vaults (${accounts.length})`));
  if (split) render(h('div', { className: 'bar top' }, h('span', { className: 'brand' }, 'Ward'), search, ...btns), update, pendingBar,
    h('div', { className: 'split' }, h('div', { className: 'side' }, kinds, scopeLine, list, statusLine, foot), pane));
  else render(h('div', { className: 'bar' }, h('span', { className: 'brand' }, 'Ward'), ...btns), update, pendingBar, search, kinds, scopeLine, list, statusLine, foot);
  // A checkout-looking page with no logins opens on Cards.
  if (!kindPicked && formPage && /checkout|payment|billing|\/pay\b|\/cart|\/order/i.test(new URL(pageUrl).pathname)
    && !here.length && vault.some((i) => typeOf(i) === 3)) kind = 3;
  kindPicked = true;
  syncKinds(false);
  draw();
  focusOnOpen(q);
  if (restored) (restored = false, query && q.select()); // typing replaces the restored search
}

// The popup opens on its first field (the search, the master password, a login's email). Chrome and Vivaldi can build the
// popup before its window has focus, and then a focus() call is dropped: try again once the window gets focus, unless
// something else was focused by then.
function focusOnOpen(el) {
  el.focus();
  if (document.hasFocus?.() !== false) return;
  addEventListener('focus', () => {
    const a = document.activeElement;
    if (el.isConnected && (!a || a === document.body || a === el)) el.focus();
  }, { once: true });
}

// Ward: Settings. Autofill (the in-page menu, badge, right-click menu, blocked sites), saving offers (logins; cards and
// addresses), sites never offered, locking, Touch ID. Kept in this browser (chrome.storage.local), not in the vault.
function settingsView() {
  if (mode === 'save') return closeSave();
  const toggle = (key, label, title) => {
    const box = h('input', { type: 'checkbox', checked: st[key] !== false, onchange: () => local.set({ [key]: (st[key] = box.checked) }) });
    return h('label', { className: 'check', title }, box, label);
  };
  // A list of host names with a remove button each: sites never offered for saving, blocked sites.
  const siteList = (key, removeTitle) => {
    const list = h('div', { className: 'list' });
    const draw = () => {
      const hosts = Array.isArray(st[key]) ? st[key] : [];
      list.replaceChildren(...(hosts.length ? hosts.map((site) => h('div', { className: 'row' }, h('div', { className: 'info' }, h('span', {}, site)),
        h('div', { className: 'actions' }, h('button', { className: 'quiet', title: removeTitle(site), onclick: async () => {
          st[key] = hosts.filter((x) => x !== site);
          await local.set({ [key]: st[key] });
          draw();
        } }, 'remove')))) : [h('p', { className: 'muted' }, 'None.')]));
    };
    draw();
    return Object.assign(list, { draw });
  };
  const neverList = siteList('neverSave', (site) => `Offer to save on ${site} again`);
  const blockedList = siteList('blockedSites', (site) => `Show Ward's menu and save offers on ${site} again`);
  const noSignInList = siteList('noSignInSites', (site) => `Sign in automatically after filling on ${site} again`);
  // Sign-in cards: apps whose cards may name the site they are for (bw.cardApps). Typed in here only, never offered for the page.
  const appList = siteList('cardApps', (o) => `Stop matching sign-in cards on ${o} to the site they name`);
  const appInput = h('input', { placeholder: 'App address, e.g. app.example.com', ariaLabel: 'App address' }), appErr = h('p', { className: 'err' });
  const appAdd = h('form', { className: 'inline', onsubmit: async (e) => {
    e.preventDefault();
    let o = '';
    const typed = appInput.value.trim();
    try { o = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`).origin; } catch {} // a bare host name means https
    if (!bw.cardApps([o]).length) return (appErr.textContent = 'Use the app\'s https:// address (a host name works too)');
    appErr.textContent = appInput.value = '';
    await local.set({ cardApps: (st.cardApps = [...new Set(st.cardApps.concat(o))]) });
    appList.draw();
  } }, appInput, h('button', {}, 'Add'));
  // Block the page the popup was opened on, unless it already is (an entry covers its subdomains)
  const blockable = !!host && bw.blockedSites([host]).length > 0 && !bw.siteBlocked(bw.blockedSites(st.blockedSites), pageUrl);
  const blockHere = blockable && h('button', {
    className: 'link', title: `No in-page menu, save offers or passkey prompts on ${host}`,
    onclick: async () => {
      st.blockedSites = [...new Set(bw.blockedSites(st.blockedSites).concat(host))];
      await local.set({ blockedSites: st.blockedSites });
      blockedList.draw();
      blockHere.remove();
    },
  }, `Block ${host}`);
  // the per-site off switch for signing in after a fill, for the page the popup was opened on
  const noSignInHere = !!host && bw.blockedSites([host]).length > 0 && !bw.siteBlocked(bw.blockedSites(st.noSignInSites), pageUrl) && h('button', {
    className: 'link', title: `Fill only on ${host}; you press its sign-in button yourself`,
    onclick: async () => {
      st.noSignInSites = [...new Set(bw.blockedSites(st.noSignInSites).concat(host))];
      await local.set({ noSignInSites: st.noSignInSites });
      noSignInList.draw();
      noSignInHere.remove();
    },
  }, `Don't sign in automatically on ${host}`);
  const neverLock = h('input', {
    type: 'checkbox', checked: !!st.neverLock,
    onchange: async () => {
      await withStateLock(async () => {
        const latest = normalizedAccounts((await local.get('accounts')).accounts);
        const next = latest.map((a) => {
          const copy = { ...a }, key = keys[a.id];
          if (neverLock.checked && key) copy.persistKey = bw.b64(key);
          else delete copy.persistKey;
          return copy;
        });
        await local.set({ neverLock: (st.neverLock = neverLock.checked), accounts: next });
        adoptAccounts(next);
      });
    },
  });
  const lockLabel = (m) => (m === 0 ? 'Lock when the browser quits' : `Lock after ${m < 60 ? `${m} min` : `${m / 60} h`} idle or screen lock`);
  const autoLock = h('select', {
    title: 'Auto-lock: locks every vault after this much time without keyboard or mouse input, and when the computer locks or sleeps. Never lock overrides it.',
    disabled: !!st.neverLock,
    onchange: () => local.set({ autoLock: (st.autoLock = Number(autoLock.value)) }),
  }, AUTO_LOCK_CHOICES.map((m) => h('option', { value: String(m), selected: m === autoLockMinutes(st.autoLock) }, lockLabel(m))));
  neverLock.addEventListener('change', () => (autoLock.disabled = neverLock.checked));
  // Matching: the match detection for URLs without their own (as Bitwarden's "Default URI match detection").
  const matchLabel = { 0: 'Base domain: any subdomain of the site', 1: 'Host: the exact subdomain and port', 2: 'Starts with the saved URL', 3: 'Exact URL' };
  const defaultMatch = h('select', {
    title: 'Default match detection, for URLs that have none of their own',
    onchange: () => local.set({ defaultMatch: (st.defaultMatch = bw.setDefaultMatch(Number(defaultMatch.value))) }),
  }, bw.DEFAULT_MATCHES.map((m) => h('option', { value: String(m), selected: m === bw.getDefaultMatch() }, matchLabel[m])));
  // Appearance: follow the system unless chosen here (theme.js applies it before first paint).
  const root = document.documentElement;
  let themeNow = 'system';
  try { themeNow = localStorage.theme || 'system'; } catch {}
  const theme = h('select', {
    onchange: () => {
      const v = theme.value;
      try { v === 'system' ? localStorage.removeItem('theme') : (localStorage.theme = v); } catch {}
      const light = v === 'light' || (v === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
      if (light) root.dataset.theme = 'light'; else delete root.dataset.theme;
    },
  }, [['system', 'Match the system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => h('option', { value: v, selected: v === themeNow }, l)));
  // Account: log out of each vault (removes it and its local data from Ward).
  const accountRows = accounts.map((a) => {
    const out = h('button', {
      className: 'danger', title: 'Removes this vault, its tokens and its cached data from Ward',
      onclick: () => (out.textContent === 'Sure?' ? removeAccount(a).then(() => accounts.length && settingsView()) : (out.textContent = 'Sure?')),
    }, 'Log out');
    return h('div', { className: 'row' }, vaultAvatar(a), h('div', { className: 'info' }, h('b', {}, a.label), h('small', {}, `${a.email} · ${new URL(a.server).host}`)), out);
  });
  const pinCovered = Object.keys(pinRec?.wrapped || {}).map((id) => acct(id)?.label).filter(Boolean);
  let pinPersist = !!pinRec?.persist;
  const pinHint = h('p', { className: 'muted', hidden: !pinPersist },
    `Your wrapped vault key is stored on disk — use a longer PIN. Your master password is still needed every ${pin.PASSWORD_EVERY_DAYS} days.`);
  const pinRestart = h('input', {
    type: 'checkbox', checked: !pinPersist,
    onchange: () => {
      pinPersist = !pinRestart.checked;
      pinHint.hidden = !pinPersist;
      if (pinRec) pinSetupView({ persist: pinPersist, changing: true });
    },
  });
  const pinRemove = h('button', {
    onclick: async () => {
      if (pinRemove.textContent !== 'Sure?') return (pinRemove.textContent = 'Sure?');
      await withStateLock(() => pin.clearPin(local, session));
      pinRec = null;
      st.pinUnlock = undefined;
      settingsView();
    },
  }, 'Remove PIN');
  render(title('Settings'),
    h('h2', {}, 'Account'), ...accountRows,
    h('p', { className: 'muted' }, 'Logging out removes the vault and its saved tokens from this browser. To end every session on the server too, use "Deauthorize sessions" in the web vault.'),
    h('h2', {}, 'Autofill'),
    toggle('menuLogins', 'Show Ward\'s menu on sign-in fields', 'Off: no menu under username and password fields. The toolbar icon still shows the logins for the site; fill from it, the shortcut or the right-click menu.'),
    toggle('menuForms', 'Show Ward\'s menu on card and address fields', 'Off: no menu under checkout and address fields. Fill cards and addresses from the toolbar icon or the right-click menu.'),
    toggle('badgeCount', 'Show the number of logins on the toolbar icon', 'How many saved logins match the page, on Ward\'s icon'),
    toggle('contextMenu', 'Show Ward in the right-click menu', 'Fill and copy from the right-click menu in a field'),
    toggle('fillTotpNext', 'Fill the one-time code on the next page', 'After Ward fills a login with a TOTP secret, the site\'s two-step page (same tab, same site, within 2 minutes) gets the current code in its code field. Not on blocked sites.'),
    toggle('signInAfterFill', 'Sign in automatically after filling', 'After you fill a login from Ward (its menu, the toolbar icon, the shortcut or the right-click menu), Ward presses the form\'s sign-in button; on a two-step page, the username step\'s Next. Never on page load, never for a login that asks for the master password, never on a sign-up form or one with other required fields still empty.'),
    h('p', { className: 'muted' }, 'Fill only, no automatic sign-in, on these sites:'),
    noSignInList, noSignInHere,
    h('p', { className: 'muted' }, 'Blocked sites: no in-page menu, save offers or passkey prompts. The toolbar icon still fills.'),
    blockedList, blockHere,
    h('p', { className: 'muted', title: 'Such an app marks a sign-in form with the site it is for (data-ward-site). On any other page that mark is ignored, so a page can\'t claim to be your bank.' },
      'Sign-in cards: on these apps, a sign-in card fills with the logins for the site it names.'),
    appList, appAdd, appErr,
    h('h2', {}, 'Saving'),
    toggle('offerLogins', 'Offer to save new and changed logins', 'After you sign in with a password Ward does not have yet'),
    toggle('offerForms', 'Offer to save cards and addresses', 'After you submit a checkout or address form with a card or address you typed. Off: Ward does not watch what you type into card or address fields (filling them from its menu still works).'),
    h('p', { className: 'muted' }, 'Never offered on these sites:'), neverList,
    h('h2', {}, 'Passkeys'),
    toggle('passkeyMenu', 'Passkey sign-in in Ward\'s menu under sign-in fields', 'When a site offers passkey sign-in on its username field, Ward\'s menu there lists your passkeys for it first, and the browser\'s own list stays out of the way ("Use device or security key" opens it). Off: the browser shows its list, on top of Ward\'s menu.'),
    h('h2', {}, 'Copying'),
    toggle('copyTotp', 'Copy the one-time code when filling a login', 'For logins with a TOTP secret: the current code goes on the clipboard, ready to paste at the next step'),
    toggle('pasteNext', 'After pasting a username, copy the password next', 'After you copy a login\'s username from Ward, the first paste into a field in a tab of the site you copied it on (any frame, so a secure form in an iframe counts) puts its password on the clipboard, then its one-time code if the setting above is on. A paste in another tab or site, in a chat or mail box, or outside this browser\'s web pages is not seen and changes nothing. Logins that ask for the master password are skipped.'),
    toggle('clearClipboard', 'Clear copied passwords and codes after 30 s', 'Usernames and emails are left alone. The clipboard is emptied even if you copied something else since.'),
    h('h2', {}, 'Locking'),
    h('label', { className: 'check', title: 'Keeps the vault keys on this computer so the vaults stay open after a browser restart. Anyone with access to this browser profile can then open them.' }, neverLock, 'Never lock'),
    autoLock,
    h('button', { title: 'Touch ID unlock (experimental)', onclick: touchSettingsView }, 'Touch ID…'),
    h('h2', {}, 'Unlock with PIN'),
    h('p', { className: 'muted' }, pinRec
      ? `On for ${pinCovered.join(', ') || 'no vaults'} (${pinRec.persist ? 'kept across browser restarts' : 'this browser session only'}).`
      : 'Unlock Ward with a PIN instead of typing your master password.'),
    h('label', { className: 'check', title: 'On: your PIN is kept in memory only and cleared when the browser quits. Off: your wrapped vault key is stored on disk with Argon2id.' },
      pinRestart, 'Require master password on browser restart'),
    pinHint,
    !unlocked().length && h('p', { className: 'muted' }, 'Unlock a vault first to set up a PIN.'),
    h('div', { className: 'inline' },
      h('button', { disabled: !unlocked().length, onclick: () => pinSetupView({ persist: pinPersist, changing: !!pinRec }) }, pinRec ? 'Change PIN' : 'Set up PIN'),
      pinRec && pinRemove),
    h('h2', {}, 'Matching'), defaultMatch,
    h('p', { className: 'muted' }, 'For URLs without their own match detection. Set one login\'s URLs in its edit form.'),
    h('h2', {}, 'Appearance'), theme,
    h('div', { className: 'inline' }, h('button', { className: 'primary', onclick: vaultView }, 'Done')));
}

// The edit form's URLs: one row per URL with its match detection (null: the default from Settings > Matching).
function uriEditor(list, onChange) {
  const rows = h('div', { className: 'urls' });
  const add = (u = '', m = null) => {
    const input = h('input', { value: u, placeholder: 'example.com', ariaLabel: 'URL' });
    const match = h('select', { title: 'Match detection: when this URL counts as the page you are on', ariaLabel: 'Match detection' },
      [null, ...bw.MATCH_TYPES.keys()].map((v) => h('option', { value: v ?? '', selected: v === m },
        v === null ? `Default (${bw.MATCH_TYPES[bw.getDefaultMatch()]})` : bw.MATCH_TYPES[v])));
    const row = h('div', { className: 'inline' }, input, match,
      h('button', { type: 'button', className: 'quiet', title: 'Remove this URL', onclick: () => (row.remove(), onChange?.()) }, icon('x')));
    row.read = () => [input.value.trim(), match.value === '' ? null : Number(match.value)];
    rows.append(row);
    return input;
  };
  for (const [u, m] of list) add(u, m);
  if (!list.length) add();
  const el = h('div', { className: 'field' }, h('span', {}, 'URLs'), rows,
    h('button', { type: 'button', className: 'link', onclick: () => (add().focus(), onChange?.()) }, icon('plus', 13), 'Add URL'));
  const raw = () => [...rows.children].map((r) => r.read());
  const read = () => {
    const got = raw().filter(([u]) => u);
    return { uris: got.map(([u]) => u), match: got.map(([, m]) => m) };
  };
  return { el, read, raw };
}

// The edit form's Gen: a password or passphrase with the generator's saved options.
const genPassword = () => {
  const o = gen.normalize(st.generator);
  return gen.generate({ ...o, type: o.type === 'passphrase' ? 'passphrase' : 'password' });
};

// The generated value in .genout: digits and symbols coloured (.d, .s), so a password reads at a glance. Usernames plain.
const paintValue = (v, plain) => {
  if (plain) return [v];
  const out = [];
  let run = '', cls = '';
  for (const ch of v) {
    const c = /[0-9]/.test(ch) ? 'd' : /[\p{L}\s]/u.test(ch) ? '' : 's';
    if (c !== cls && run) (out.push(cls ? h('span', { className: cls }, run) : run), (run = ''));
    cls = c;
    run += ch;
  }
  if (run) out.push(cls ? h('span', { className: cls }, run) : run);
  return out;
};
// How strong, from the bits of randomness: the meter's fill and colour (.meter, .weak / .fair).
const meterOf = (bits) => [Math.min(100, Math.round(bits)), bits < 60 ? 'weak' : bits < 90 ? 'fair' : ''];

// The generator panel's Fill: the visible password fields of the page's own top frame (where a sign-up or a new password
// goes: in a form with several, not the current password), filled with value; without a value it only counts them.
// Filled values count as typed (inpage.js's save offer on submit); executeScript's default world is that content-script world.
// Runs in the page; origin: the page the popup was opened on, so a tab that navigated meanwhile gets nothing.
function passwordFields(origin, value) {
  if (self.origin !== origin) return 0;
  const shadowOf = (el) => el?.shadowRoot || (globalThis.HTMLElement && el instanceof HTMLElement && el.tagName.includes('-')
    ? chrome?.dom?.openOrClosedShadowRoot?.(el) || null : null);
  const deepClosest = (el, sel) => { for (let c = el, n = 0; c && n++ < 16; c = c.getRootNode?.()?.host) { const h = c.closest?.(sel); if (h) return h; } return null; };
  const deepPws = (root, out = [], d = 0) => {
    if (d > 12) return out;
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLInputElement && el.type === 'password') out.push(el);
      const s = shadowOf(el);
      if (s) deepPws(s, out, d + 1);
    }
    return out;
  };
  let active = document.activeElement, s, n = 0;
  while (n++ < 16 && (s = shadowOf(active))?.activeElement && s.activeElement !== active) active = s.activeElement;
  const shown = (i) => !i.disabled && !i.readOnly && i.getClientRects().length > 0 && getComputedStyle(i).visibility !== 'hidden';
  const all = deepPws(document).filter(shown);
  const formOf = (i) => i.form || deepClosest(i, 'form');
  const form = deepClosest(active, 'form');
  let mine = form && all.some((i) => formOf(i) === form) ? all.filter((i) => formOf(i) === form) : all.filter((i) => formOf(i) === formOf(all[0]));
  if (mine.length > 1) mine = mine.filter((i) => i.autocomplete !== 'current-password');
  if (mine.length === 3) mine = mine.slice(1); // current, new, confirm
  if (value == null) return mine.length;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  for (const el of mine) {
    el.focus();
    set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    globalThis.bwliteTyped?.set(el, value); // this world is inpage.js's: counts as typed, so a submit gets the save offer
  }
  return mine.length;
}
const pagePasswordFields = async (value) => {
  if (!tab?.id || onApp || !/^https:\/\//i.test(pageUrl || '')) return 0;
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, args: [new URL(pageUrl).origin, value ?? null], func: passwordFields })
    .catch(() => []);
  return r?.result || 0;
};

// The split view's generator: a panel that slides over the detail pane (the list stays beside it). × or Escape closes it.
function genPanel(pane, opener) {
  const open = pane.querySelector('.genpanel.open');
  if (open) return open.close(); // the Generator button again closes it
  const el = h('div', { className: 'genpanel', role: 'dialog', ariaLabel: 'Password generator' });
  const close = el.close = () => {
    el.classList.remove('open');
    setTimeout(() => el.remove(), 200);
    opener?.focus();
  };
  el.addEventListener('keydown', (e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), close()));
  pane.append(el);
  generatorView({ panel: el, back: close });
  requestAnimationFrame(() => el.classList.add('open'));
}

// Ward: the generator (password, passphrase, username). Options persist in local storage (`generator`).
// use(value): opened from a form, a Use button hands the value back there; back: where Cancel/Done goes.
// panel: draw into this element (the split view's generator panel, genPanel) instead of the whole popup; back closes it.
function generatorView({ type, use, back = vaultView, panel } = {}) {
  if (mode === 'save') return closeSave();
  let o = gen.normalize({ ...st.generator, ...(type && { type }) });
  if (!o.email) o.email = unlocked()[0]?.email || accounts[0]?.email || '';
  let value = '', canFill = false, acts = null, copyBtn = null;
  const out = h('div', { className: 'genout', title: 'Generated value' });
  const meter = h('div', { className: 'meter', ariaHidden: 'true' }, h('i'));
  const hint = h('p', { className: 'muted' });
  const err = h('p', { className: 'err' });
  const roll = () => {
    err.textContent = '';
    try { value = gen.generate(o); } catch (e) { value = ''; err.textContent = e.message; }
    out.replaceChildren(...(value ? paintValue(value, o.type === 'username') : [' ']));
    const b = gen.bits(o), [p, level] = meterOf(b);
    meter.hidden = !b || !value;
    meter.className = `meter ${level}`.trim();
    meter.style.setProperty('--p', String(p));
    hint.textContent = b ? `About ${b} bits of randomness` : 'For sign-ups; not a secret';
  };
  const set = (patch, redraw) => {
    o = gen.normalize({ ...o, ...patch });
    local.set({ generator: (st.generator = { ...o }) });
    redraw ? draw() : roll();
  };
  const num = (key, label) => {
    const el = h('input', { type: 'number', min: gen.LIMITS[key][0], max: gen.LIMITS[key][1], value: o[key],
      onchange: () => (set({ [key]: el.value }), (el.value = o[key])) });
    return field(label, el);
  };
  const text = (key, label, placeholder) => {
    const el = h('input', { value: o[key], placeholder, oninput: () => set({ [key]: el.value }) });
    return field(label, el);
  };
  const check = (key, label) => {
    const box = h('input', { type: 'checkbox', checked: o[key], onchange: () => set({ [key]: box.checked }, true) });
    return h('label', { className: 'check' }, box, label);
  };
  const userType = () => h('select', { onchange: (e) => set({ userType: e.target.value }, true) },
    [['word', 'Random word'], ['plus', 'Email with a +tag'], ['catchall', 'Catch-all email']]
      .map(([v, l]) => h('option', { value: v, selected: o.userType === v }, l)));
  const options = () => (o.type === 'password'
    ? [num('length', 'Length'), h('div', { className: 'checks' }, check('upper', 'A–Z'), check('lower', 'a–z'), check('digits', '0–9'),
      check('symbols', '!@#$%^&*-_'), check('avoidAmbiguous', 'Avoid look-alikes (I l O 0 1 o)'))]
    : o.type === 'passphrase'
      ? [num('words', 'Words'), text('separator', 'Separator'), h('div', { className: 'checks' }, check('capitalize', 'Capitalize'), check('number', 'Add a number'))]
      : [field('Kind', userType()),
        o.userType === 'plus' ? text('email', 'Your email', 'you@example.com')
          : o.userType === 'catchall' ? text('domain', 'Your catch-all domain', 'example.com')
            : h('div', { className: 'checks' }, check('capitalize', 'Capitalize'), check('userNumber', 'Add 4 digits'))]);
  // the panel's Fill: the value into the page's password fields (not a username); the panel stays open, so Copy still works
  const fillBtn = () => {
    const b = h('button', { type: 'button', className: 'primary', title: `Fill the password fields on ${host}`, onclick: () => value && run(b, err, async () => {
      if (!await pagePasswordFields(value)) throw new Error('No password field to fill on this page');
      await copy(null, value, true).catch(() => {}); // kept on the clipboard (cleared like any copied password) in case the page eats the fill
      setTimeout(() => (b.replaceChildren(icon('check')), setTimeout(() => (b.textContent = 'Fill'), 1100))); // after run() puts the label back
    }) }, 'Fill');
    return b;
  };
  const genTabs = [['password', 'Password'], ['passphrase', 'Passphrase'], ['username', 'Username']];
  const tabs = h('nav', { className: 'kinds' }, ...genTabs.map(([t, l]) =>
    h('button', { type: 'button', className: o.type === t ? 'on' : '', onclick: () => o.type !== t && set({ type: t }, true) }, l)));
  const syncTabs = (anim) => {
    let on = tabs.querySelector('button');
    [...tabs.querySelectorAll('button')].forEach((b, idx) => { const isOn = genTabs[idx][0] === o.type; b.classList.toggle('on', isOn); if (isOn) on = b; });
    glidePill(tabs, on, anim);
  };
  let tabsDrawn = false;
  const draw = () => {
    const fills = panel && canFill && o.type !== 'username';
    copyBtn = h('button', { type: 'button', className: use || fills ? '' : 'primary', onclick: () => value && copy(copyBtn, value, o.type !== 'username') }, 'Copy');
    out.classList.toggle('words', o.type !== 'password'); // passphrases wrap at the separators, passwords anywhere
    if (panel) {
      acts = h('div', { className: 'inline' }, copyBtn,
        h('button', { type: 'button', className: 'quiet', title: 'Generate another', ariaLabel: 'Generate another', onclick: roll }, icon('redo')), fills && fillBtn());
      panel.replaceChildren(h('div', { className: 'bar' }, title('Password generator'),
        h('button', { type: 'button', title: 'Close', ariaLabel: 'Close the generator', onclick: back }, icon('x', 17))),
      acts, out, meter, hint, tabs, h('form', { onsubmit: (e) => e.preventDefault() }, ...options(), err));
    } else {
      render(title('Generator'), tabs, out, meter, hint, h('form', { onsubmit: (e) => e.preventDefault() }, ...options(),
        h('div', { className: 'inline' },
          use && h('button', { type: 'button', className: 'primary', onclick: () => value && use(value) }, 'Use'),
          copyBtn, h('button', { type: 'button', title: 'Generate another', onclick: roll }, 'New'),
          h('button', { type: 'button', onclick: back }, use ? 'Cancel' : 'Done')), err));
    }
    syncTabs(tabsDrawn);
    tabsDrawn = true;
    roll();
  };
  draw();
  if (!panel) return;
  copyBtn.focus();
  // Fill shows once the page turns out to have a password field to fill (asked once, as the panel opens)
  pagePasswordFields().then((n) => {
    if (!n || !panel.isConnected) return;
    canFill = true;
    if (o.type === 'username') return;
    copyBtn.className = '';
    acts.append(fillBtn());
  });
}

// Bitwarden's linked custom fields point at one of the item's own fields (LinkedIdType).
const LINKED = { 100: 'Username', 101: 'Password', 300: 'Cardholder name', 301: 'Expiry month', 302: 'Expiry year', 303: 'Security code',
  304: 'Brand', 305: 'Number', 400: 'Title', 401: 'Middle name', 402: 'Address', 403: 'Address line 2', 404: 'Address line 3', 405: 'City',
  406: 'State / province', 407: 'Postal code', 408: 'Country', 409: 'Company', 410: 'Email', 411: 'Phone', 412: 'Social security number',
  413: 'Username', 414: 'Passport number', 415: 'Licence number', 416: 'First name', 417: 'Last name', 418: 'Full name' };
const linkedTo = (id) => `Linked to ${LINKED[id] || 'another field'}`;
// Choices for a new link, by item type: the login's username and password, or the card's or identity's fields.
const linkChoices = (t) => Object.keys(LINKED).map(Number).filter((id) => Math.floor(id / 100) === t && id !== 418);

// The edit forms' custom fields (text, hidden, checkbox, linked): per field a name, its kind and a remove icon on one
// row, the value under it. orgHidden: hidden values an organization keeps out of view stay as stored. t: item type.
function fieldsEditor(list, orgHidden, t, onChange) {
  const rows = h('div', { className: 'urls' });
  const KIND = [[0, 'Text'], [1, 'Hidden'], [2, 'Checkbox'], ...(linkChoices(t).length ? [[3, 'Linked']] : [])];
  const add = (f = { type: 0, name: '', value: '' }, n = null) => {
    const keepIdx = f.keep ?? n;
    const kept = keepIdx != null && f.type === 1 && orgHidden;
    const name = h('input', { value: f.name || '', placeholder: 'Field name', ariaLabel: 'Field name', autocomplete: 'off' });
    const kindSel = h('select', { ariaLabel: 'Field kind', title: 'Kind of field', disabled: kept },
      KIND.map(([v, l]) => h('option', { value: v, selected: v === (f.type ?? 0) }, l)));
    const valueRow = h('div', { className: 'inline' });
    let read = () => ({});
    const draw = (type, value) => {
      if (type === 3) {
        const target = h('select', { ariaLabel: 'Linked to', title: 'The field this one fills with' },
          linkChoices(t).map((id) => h('option', { value: id, selected: id === f.linkedId }, LINKED[id])));
        if (f.linkedId != null && !linkChoices(t).includes(f.linkedId)) target.append(h('option', { value: f.linkedId, selected: true }, linkedTo(f.linkedId)));
        valueRow.replaceChildren(h('span', { className: 'muted' }, 'Linked to'), target);
        read = () => ({ linkedId: Number(target.value) });
      } else if (type === 2) {
        const box = h('input', { type: 'checkbox', checked: value === 'true' || value === true });
        valueRow.replaceChildren(h('label', { className: 'check' }, box, 'On'));
        read = () => ({ value: String(box.checked) });
      } else {
        const input = h('input', { type: type === 1 ? 'password' : 'text', value: kept ? '' : value || '', ariaLabel: 'Field value', autocomplete: 'off',
          placeholder: kept ? 'Hidden by your organization' : 'Value', disabled: kept });
        valueRow.replaceChildren(input, ...(type === 1 && !kept ? [h('button', { type: 'button', onclick: () => (input.type = input.type === 'password' ? 'text' : 'password') }, 'Show')] : []));
        read = () => (kept ? { keep: keepIdx } : { value: input.value });
      }
    };
    draw(f.type ?? 0, f.value);
    kindSel.onchange = () => {
      const now = read(), next = Number(kindSel.value);
      draw(next, next === 2 ? (now.value === 'true' || (now.value && now.value !== 'false') ? 'true' : 'false') : now.value === 'false' && f.type === 2 ? '' : now.value);
      onChange?.();
    };
    const entry = h('div', { className: 'cfield' },
      h('div', { className: 'inline' }, name, kindSel, h('button', { type: 'button', className: 'quiet', title: 'Remove this field', onclick: () => (entry.remove(), onChange?.()) }, icon('x'))),
      valueRow);
    entry.read = () => ({ type: Number(kindSel.value), name: name.value, ...read() });
    rows.append(entry);
    return name;
  };
  (list || []).forEach((f, n) => add(f, n));
  const el = h('div', { className: 'field' }, h('span', {}, 'Custom fields'), rows,
    h('button', { type: 'button', className: 'link', onclick: () => (add().focus(), onChange?.()) }, icon('plus', 13), 'Add field'));
  const raw = () => [...rows.children].map((r) => r.read());
  // a new entry left empty is dropped
  const read = () => raw().filter((f) => f.type === 3 || f.keep != null || f.name.trim() || (f.type !== 2 && f.value));
  return { el, read, raw };
}

// An item's detail rows (`.kv`): caption over the value in full, its actions at the right. For the details view
// (a decrypted item: notes and custom fields too) and the split view's detail pane (the list's entry, no decrypt:
// notes load on their first show or copy). locked: a re-prompt item whose re-prompt isn't answered yet; its secrets
// stay masked and their eye and copy ask for the master password first (repromptView redraws the pane after).
// win: in the item's own window (a website opens beside it instead of closing the popup).
function detailRows(item, { win = false, locked = false } = {}) {
  const t = typeOf(item), c = item.card || {}, d = item.identity || {}, orgHidden = item.viewPassword === false;
  const rows = [];
  const MASK = '••••••••••';
  const gate = (fn) => (locked ? repromptView(item, fn) : fn());
  const btn = (name, label, fn) => {
    const b = h('button', { type: 'button', title: label, ariaLabel: label }, icon(name));
    b.addEventListener('click', () => fn(b));
    return b;
  };
  // one detail row: caption, the value in full (wrapped), then its actions. load: the value is fetched on first use.
  const row = (label, value, { secret, copyValue, mono, link, user, load } = {}) => {
    if (!load && (value == null || value === '')) return;
    const hide = secret || load;
    const val = h('div', { className: `val${mono || secret ? ' mono' : ''}` }, hide ? MASK : value);
    const text = async () => (load ? (value ??= await load()) : value);
    const acts = [];
    if (hide) {
      let shown = false;
      const show = (b) => (locked ? gate(() => {}) : text().then((v) => {
        shown = !shown;
        val.textContent = shown ? v || ' ' : MASK;
        val.classList.toggle('masked', !shown);
        fadeEl(val, 140);
        b.title = b.ariaLabel = shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`;
      }, (e) => status(e.message)));
      const eye = btn('eye', `Show ${label.toLowerCase()}`, show);
      val.addEventListener('click', () => !shown && show(eye));
      val.classList.add('masked');
      acts.push(eye);
    }
    if (link) acts.push(btn('globe', `Open ${value} in a new tab`, () => chrome.tabs.create({ url: link })
      .then((tb) => (win ? chrome.windows.update(tb.windowId, { focused: true }).catch(() => {}) : window.close()), (e) => status(e.message))));
    acts.push(btn('copy', `Copy ${label.toLowerCase()}`, (b) => Promise.resolve().then(() => (user ? copyUser(b, item)
      : hide ? gate(async () => copy(b, copyValue ?? await text(), !!(secret || load))) : copy(b, copyValue ?? value, false))).catch((e) => status(e.message))));
    rows.push(h('div', { className: 'kv' }, h('div', { className: 'info' }, h('small', {}, label), val), h('div', { className: 'actions' }, ...acts)));
  };
  const note = (label, text) => text && rows.push(h('div', { className: 'kv' }, h('div', { className: 'info' }, h('small', {}, label), h('div', { className: 'val' }, text))));
  if (t === 1) {
    row('Username', item.username, { user: true });
    if (orgHidden && item.password) note('Password', 'Hidden by your organization');
    else row('Password', item.password, { secret: true });
    if (item.totp) {
      // the digits stay masked like a password; the ring button copies the current code, as in the list
      const code = codeButton({ ...item, reprompt: locked });
      let shown = false;
      const val = h('div', { className: 'val mono masked' }, '••• •••');
      const tick = code._tick;
      const paint = () => {
        val.classList.toggle('masked', !shown);
        if (!shown) return (val.textContent = '••• •••');
        bw.totp(item.totp).then((x) => shown && (val.textContent = x.code.replace(/^(\d{3})(\d{3})$/, '$1 $2')), () => {});
      };
      code._tick = () => (tick(), shown && paint());
      const eye = btn('eye', 'Show one-time code', (b) => gate(() => ((shown = !shown), paint(), fadeEl(val, 140), (b.title = b.ariaLabel = `${shown ? 'Hide' : 'Show'} one-time code`))));
      val.addEventListener('click', () => !shown && eye.click());
      rows.push(h('div', { className: 'kv' }, h('div', { className: 'info' }, h('small', {}, 'One-time code'), val), h('div', { className: 'actions' }, eye, code)));
    }
    // a passkey: when it was made (the user name when the date isn't known), with the passkey mark; nothing to copy
    (item.passkeys || []).forEach((p, n) => {
      const made = new Date(p.creationDate || item.raw?.login?.fido2Credentials?.[n]?.creationDate || NaN);
      const who = [p.userName || p.userDisplayName, p.rpId].filter(Boolean).join(' · ');
      rows.push(h('div', { className: 'kv', title: who },
        h('div', { className: 'info' }, h('small', {}, 'Passkey'), h('div', { className: 'val' }, isNaN(made) ? who || 'Saved' : `created ${shortDate(made)}`)),
        h('div', { className: 'actions' }, h('span', { className: 'slot', title: 'Passkey' }, icon('passkey')))));
    });
    item.uris.forEach((u, n) => {
      const href = /^https?:\/\//i.test(u) ? u : /^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(u) ? `https://${u}` : null;
      const m = item.m?.[n];
      row(m != null ? `Website · ${bw.MATCH_TYPES[m].toLowerCase()}` : 'Website', u, { link: href });
    });
    if (!orgHidden) (item.history || []).forEach((p) => {
      const at = new Date(p.at || NaN);
      row(isNaN(at) ? 'Previous password' : `Previous password · until ${shortDate(at)}`, p.password, { secret: true });
    });
  } else if (t === 3) {
    row('Cardholder name', c.cardholderName);
    row('Number', c.number && c.number.replace(/(\d{4})(?=\d)/g, '$1 '), { secret: true, copyValue: c.number });
    row('Brand', c.brand);
    row('Expiry', c.expMonth || c.expYear ? `${String(c.expMonth || '--').padStart(2, '0')} / ${c.expYear || '----'}` : '');
    row('Security code', c.code, { secret: true });
  } else if (t === 4) {
    row('Name', [d.title, d.firstName, d.middleName, d.lastName].filter(Boolean).join(' '));
    row('Company', d.company);
    row('Email', d.email);
    row('Phone', d.phone);
    row('Address', [d.address1, d.address2, d.address3, [d.city, d.state, d.postalCode].filter(Boolean).join(' '), d.country].filter(Boolean).join('\n'));
    row('Username', d.username);
    row('Social security number', d.ssn, { secret: true });
    row('Passport number', d.passportNumber, { secret: true });
    row('Licence number', d.licenseNumber, { secret: locked });
  } else if (t === 5) {
    const k = item.sshKey || {};
    row('Private key', k.privateKey, { secret: true, load: k.privateKey ? undefined : async () => (await loadItem(item)).sshKey.privateKey });
    row('Public key', k.publicKey, { mono: true });
    row('Fingerprint', k.keyFingerprint, { mono: true });
  }
  for (const f of item.fields || []) {
    const label = f.name || '(no name)';
    if (f.type === 3) note(label, linkedTo(f.linkedId));
    else if (f.type === 2) note(label, f.value === 'true' ? 'On' : 'Off');
    else if (f.type === 1 && orgHidden) note(label, 'Hidden by your organization');
    else row(label, f.value, { secret: f.type === 1 || locked });
  }
  if (item.notes) row(t === 2 ? 'Note' : 'Notes', item.notes, { secret: locked });
  else if (item.note) row(t === 2 ? 'Note' : 'Notes', undefined, { load: async () => (await loadItem(item)).notes || '' }); // the list's entry: notes stay encrypted until shown
  return rows;
}
// "Jun 7, 2026": a passkey's creation, an item's last edit
// (by hand: the first Intl formatter loads locale data, ~9 ms, and the detail pane is drawn as the popup opens)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;

// Ward: an item's details. Every value is on screen without the edit form: secrets stay masked until the eye (or a
// click on the dots) shows them, each value has its copy button, and Edit opens the form. opts.fill: Fill this page.
function itemView(item, opts = {}) {
  if (mode === 'save') return closeSave();
  const win = mode === 'item'; // in its own window (#item=): no Fill (the page in front may be another site's)
  const rows = detailRows(item, { win });
  const readOnly = item.raw?.edit === false;
  const self = (fresh) => (fresh ? loadItem(item).then((f) => itemView(f, opts), () => vaultView()) : itemView(item, opts));
  const fillBtn = opts.fill && h('button', { className: 'primary', onclick: opts.fill }, 'Fill');
  const editBtn = !readOnly && h('button', { title: `Edit · ${item.name || '(no name)'}`, onclick: () => editView(item, self) }, 'Edit');
  const name = item.name || '(no name)';
  const hacts = h('span', { className: 'hacts' }, fillBtn, !win && typeOf(item) === 2 && h('button', { onclick: () => sendView(item) }, 'Send a copy'), editBtn); // up at the right of the title
  const head = win ? promptHead(name) : [h('div', { className: 'bar' }, title(name), hacts)];
  if (win) head[0].append(hacts);
  const files = h('div', { className: 'files' });
  if (win) (document.title = `${name} · Ward`), (popped.head = head[0]); // the title names it in the window switcher
  if (!win && !splitView()) viewSlide = 1;
  render(...head,
    (accounts.length > 1 || readOnly) && h('p', { className: 'muted' }, accounts.length > 1 && vaultTag(item.a), readOnly && (accounts.length > 1 ? ' · read-only' : 'Read-only')),
    rows.length ? h('div', { className: 'details' }, ...rows) : h('p', { className: 'empty' }, 'Nothing saved in this item yet.'),
    !win && files,
    !win && itemActions(item, undefined, files),
    h('div', { className: 'inline' }, h('button', { onclick: () => { if (!win && !splitView()) viewSlide = -1; vaultView(); } }, win ? 'Close' : 'Back')),
    h('p', { id: 'status', className: 'err' }));
  if (!win && item.raw?.attachments?.length) showFiles(files, item).catch((e) => status(e.message));
  (fillBtn || editBtn || app.querySelector('button'))?.focus();
}

// Ward: an item's details in a window of their own (#item=), which stays open beside the page while values are copied
// one by one. The popup hands over which item (its re-prompt already answered) in session storage. The window follows
// edits and syncs, and closes when the item is deleted or its vault locks. It opens where the last one was moved to
// (kept in localStorage: chrome.storage writes make the service worker rebuild its vault cache).
async function itemWindow() {
  if (!keys[popped.a]) return window.close();
  try { itemView(await loadItem(popped)); } catch { return window.close(); }
  await fitWindow(620);
  trackPopoutBounds();
}

// Ward: Scan QR code for one-time code in the right-click menu: the login's edit form, scanning the page at once.
async function qrWindow() {
  if (!keys[popped.a]) return window.close();
  try { editView(await loadItem(popped), () => window.close(), null, typeof popped.uri === 'string' ? popped.uri : true); } catch { return window.close(); }
  await fitWindow();
}

// back: where Cancel goes, and (with true) where a save goes; the item's details when the form was opened from there.
// scanNow: read the page's setup QR code into the one-time code field as the form opens (the #qr= window); a string is
// the setup link Ward already found on the page (the save bar's Review save), put in as is.
function editView(item, back = vaultView, draft = null, scanNow = false) {
  if (mode === 'save') return closeSave();
  const t = item ? typeOf(item) : draft?.type || (kind !== ARCHIVED && kind) || 1;
  if (t !== 1) return otherEditView(item, t, null, back, draft);
  let persist = () => {};
  const name = h('input', { value: draft ? draft.name || '' : item ? item.name : host || '', required: true });
  const user = h('input', { value: draft ? draft.username || '' : item?.username || '' });
  const hidden = item?.viewPassword === false; // hidden by an organization policy: left empty, the saved one is kept
  const pass = h('input', { type: 'password', value: draft ? draft.password || '' : hidden ? '' : item?.password || '', placeholder: hidden ? 'Hidden by your organization' : null });
  const totp = h('input', { value: draft ? draft.totp || '' : item?.totp || '', placeholder: 'Secret or otpauth:// URI' });
  // Scan: the two-step setup QR code on the page in front, decoded on this device; the code shows here until Save.
  // Not on a read-only login (nothing it reads could be saved).
  const readOnly = item?.raw.edit === false;
  const scan = pageWindow != null && !readOnly && h('button', { type: 'button', title: `Read the two-step setup QR code on ${host}`,
    onclick: () => run(scan, err, async () => {
      totp.value = await qr.scanTab(pageWindow, { tabId: pageTab, url: pageUrl });
      persist();
      scan.classList.add('done');
      setTimeout(() => scan.classList.remove('done'), 1100);
    }, 'Scanning…') }, 'Scan');
  const uris = uriEditor(draft && Array.isArray(draft.uris) ? draft.uris : item ? item.uris.map((u, n) => [u, item.m?.[n] ?? null]) : signin ? [[matchUrl, null]] : host && !onApp && pageUrl ? [[new URL(pageUrl).origin, null]] : [], () => persist());
  const notes = h('textarea', { rows: 3, value: draft ? draft.notes || '' : item?.notes || '' });
  const custom = fieldsEditor(draft && Array.isArray(draft.fields) ? draft.fields : item?.fields, hidden, 1, () => persist());
  const target = !item && unlocked().length > 1 && h('select', {}, unlocked().map((a) => h('option', { value: a.id, selected: draft?.a === a.id }, a.label)));
  const btn = h('button', { className: 'primary', disabled: readOnly }, readOnly ? 'Read-only' : 'Save');
  const err = h('p', { className: 'err' });
  persist = () => (item?.reprompt || item?.raw?.reprompt ? clearDraft() : saveDraft({
    view: 'edit', type: 1, item: item ? { a: item.a, id: item.id } : null, a: target ? target.value : (item?.a || null),
    name: name.value, username: user.value, password: pass.value, totp: totp.value, uris: uris.raw(), fields: custom.raw(), notes: notes.value,
  }));
  // second click confirms; the item goes to the server's trash
  const del = h('button', {
    type: 'button', className: 'danger', title: 'Move to Trash (restore it from More > Trash)',
    onclick: () => (del.textContent === 'Sure?' ? run(del, err, () => deleteItem(item)) : (del.textContent = 'Sure?')),
  }, 'Delete');
  const form = h('form', {
    oninput: () => persist(),
    onchange: () => persist(),
    onsubmit: (e) => {
      e.preventDefault();
      if (readOnly) return;
      run(btn, err, async () => {
        if (totp.value.trim()) await bw.totp(totp.value.trim()); // reject a bad secret before saving it
        const a = acct(item?.a || (target ? target.value : unlocked()[0].id));
        if (!await saveItem(a, item, {
          name: name.value.trim(), username: user.value, password: hidden && !pass.value ? item.password : pass.value, totp: totp.value.trim(), notes: notes.value,
          ...uris.read(), fields: custom.read(),
        })) throw new Error('Vault locked or removed before the save finished');
        await clearDraft();
        back(true);
      });
    },
  },
    target && field('Vault', target),
    field('Name', name),
    field('Username', h('div', { className: 'inline' }, user,
      h('button', { type: 'button', className: 'quiet', title: 'Generate a username', onclick: () => generatorView({
        type: 'username', back: show, use: (v) => ((user.value = v), persist(), show()) }) }, icon('dice')))),
    field('Password', h('div', { className: 'inline' }, pass,
      h('button', { type: 'button', onclick: () => (pass.type = pass.type === 'password' ? 'text' : 'password') }, 'Show'),
      h('button', { type: 'button', title: 'Generate with your generator settings', onclick: () => ((pass.value = genPassword()), (pass.type = 'text'), persist()) }, 'Gen'),
      h('button', { type: 'button', className: 'quiet', title: 'Generator options', onclick: () => generatorView({
        type: gen.normalize(st.generator).type === 'passphrase' ? 'passphrase' : 'password', back: show,
        use: (v) => ((pass.value = v), (pass.type = 'text'), persist(), show()) }) }, icon('dice')))),
    field('TOTP', scan ? h('div', { className: 'inline' }, totp, scan) : totp), uris.el, custom.el, field('Notes', notes),
    h('div', { className: 'inline' }, btn, h('button', { type: 'button', onclick: () => (clearDraft(), back()) }, 'Cancel'), item && !readOnly && del), err);
  // show() also returns here from the generator with the form as it was
  const heading = h('div', { className: 'bar' }, title(item ? 'Edit login' : 'Add login'),
    toolbar && h('button', { type: 'button', title: 'Open in a new window', ariaLabel: 'Open in a new window',
      onclick: () => popOutApp(420, 580, persist).catch((e) => (err.textContent = e.message)) }, icon('launch', 17)));
  const tag = item && accounts.length > 1 && h('p', { className: 'muted' }, vaultTag(item.a));
  function show() { render(heading, tag, form); }
  show();
  persist();
  if (typeof scanNow === 'string') qr.otpUri(scanNow).then((t) => ((totp.value = t), persist(), btn.focus()), (e) => (err.textContent = e.message));
  else if (scanNow && scan) scan.click();
  else name.focus();
}

// Ward: add/edit a secure note (2), card (3) or identity (4). item: the full decrypted item (openEdit) or null.
function otherEditView(item, t, prefill, back = vaultView, draft = null) {
  let persist = () => {};
  const c = draft?.card || item?.card || prefill?.card || {}, d = draft?.identity || item?.identity || prefill?.identity || {};
  const input = (value, props = {}) => h('input', { value: value || '', ...props });
  const secret = (value, props = {}) => {
    const el = input(value, { type: 'password', autocomplete: 'off', ...props });
    return [el, h('div', { className: 'inline' }, el, h('button', { type: 'button', onclick: () => (el.type = el.type === 'password' ? 'text' : 'password') }, 'Show'))];
  };
  const name = input(draft ? draft.name : item?.name, { required: t === 2 });
  const notes = h('textarea', { rows: t === 2 ? 10 : 3, value: draft ? draft.notes || '' : item?.notes || '' });
  const pair = (...kids) => h('div', { className: 'pair' }, ...kids);
  let fields = [], read, snap;
  if (t === 3) {
    const holder = input(c.cardholderName, { autocomplete: 'off' });
    const [num, numBox] = secret(c.number, { inputMode: 'numeric', placeholder: '1234 5678 9012 3456' });
    const brand = h('select', {}, ['', 'Visa', 'Mastercard', 'Amex', 'Discover', 'Diners Club', 'JCB', 'Maestro', 'UnionPay', 'RuPay', 'Other']
      .map((b) => h('option', { value: b, selected: (c.brand || '') === b }, b || 'Detect from number')));
    const month = h('select', {}, ['', ...Array.from({ length: 12 }, (_, n) => String(n + 1))]
      .map((m) => h('option', { value: m, selected: String(parseInt(c.expMonth, 10) || '') === m }, m ? m.padStart(2, '0') : '--')));
    const year = input(c.expYear, { inputMode: 'numeric', placeholder: 'YYYY', maxLength: 4 });
    const [code, codeBox] = secret(c.code, { inputMode: 'numeric', maxLength: 4 });
    fields = [field('Cardholder name', holder), field('Number', numBox), field('Brand', brand),
      pair(field('Expiry month', month), field('Expiry year', year)), field('Security code', codeBox)];
    snap = () => ({ card: { cardholderName: holder.value, number: num.value, brand: brand.value, expMonth: month.value, expYear: year.value, code: code.value } });
    read = () => {
      const number = num.value.replace(/[\s-]/g, '');
      if (number && !/^\d{12,19}$/.test(number)) throw new Error('The card number should be 12 to 19 digits');
      const y = year.value.trim();
      if (y && !/^\d{2}(\d{2})?$/.test(y)) throw new Error('Expiry year: 4 digits, e.g. 2029');
      return { card: { cardholderName: holder.value.trim(), number, brand: brand.value || bw.cardBrand(number), expMonth: month.value,
        expYear: y.length === 2 ? `20${y}` : y, code: code.value.trim() } };
    };
  } else if (t === 4) {
    const f = Object.fromEntries(bw.IDENTITY_FIELDS.map((k) => [k, input(d[k], { autocomplete: 'off' })]));
    f.email.type = 'email';
    f.phone.type = 'tel';
    const [ssn, ssnBox] = secret(d.ssn);
    f.ssn = ssn;
    fields = [pair(field('Title', f.title), field('First name', f.firstName)), pair(field('Middle name', f.middleName), field('Last name', f.lastName)),
      field('Company', f.company), pair(field('Email', f.email), field('Phone', f.phone)),
      field('Address', f.address1), field('Address line 2', f.address2), field('Address line 3', f.address3),
      pair(field('City', f.city), field('State / province', f.state)), pair(field('Postal code', f.postalCode), field('Country', f.country)),
      field('Username', f.username), field('Social security number', ssnBox),
      pair(field('Passport number', f.passportNumber), field('Licence number', f.licenseNumber))];
    snap = () => ({ identity: Object.fromEntries(bw.IDENTITY_FIELDS.map((k) => [k, f[k].value])) });
    read = () => ({ identity: Object.fromEntries(bw.IDENTITY_FIELDS.map((k) => [k, f[k].value.trim()])) });
  } else if (t === 5) {
    const k = draft?.sshKey || item?.sshKey || {}, stored = item?.sshKey;
    const priv = h('textarea', { rows: 6, value: k.privateKey || '', className: 'secret', spellcheck: false, autocomplete: 'off', placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----' });
    const pub = input(k.publicKey, { readOnly: true }), print = input(k.keyFingerprint, { readOnly: true });
    const keyErr = h('p', { className: 'err' });
    const fill = (next) => ((pub.value = next.publicKey || ''), (print.value = next.keyFingerprint || ''), (keyErr.textContent = ''));
    priv.oninput = () => {
      if (stored && priv.value === stored.privateKey) return fill(stored);
      fill({});
      const text = priv.value;
      if (text.trim()) import('./ssh-key.js').then((m) => m.parseSshKey(text)).then((next) => priv.value === text && (fill(next), persist()), (e) => priv.value === text && (keyErr.textContent = e.message));
    };
    const show = h('button', { type: 'button', onclick: () => priv.classList.toggle('secret') }, 'Show');
    const make = h('button', { type: 'button', onclick: () => run(make, keyErr, async () => {
      const next = await (await import('./ssh-key.js')).generateSshKey(name.value.trim());
      priv.value = next.privateKey;
      fill(next);
      persist();
    }) }, 'Generate Ed25519 key');
    fields = [field('Private key', priv), h('div', { className: 'inline' }, make, show), keyErr, field('Public key', pub), field('Fingerprint', print)];
    snap = () => ({ sshKey: { privateKey: priv.value, publicKey: pub.value, keyFingerprint: print.value } });
    read = () => {
      if (!priv.value.trim() || !pub.value) throw new Error('Generate a key or paste an OpenSSH private key');
      return snap();
    };
  } else (snap = read = () => ({}));
  const custom = fieldsEditor(draft && Array.isArray(draft.fields) ? draft.fields : item?.fields, item?.viewPassword === false, t, () => persist());
  const target = !item && unlocked().length > 1 && h('select', {}, unlocked().map((a) => h('option', { value: a.id, selected: draft?.a === a.id }, a.label)));
  const readOnly = item?.raw?.edit === false;
  const btn = h('button', { className: 'primary', disabled: readOnly }, readOnly ? 'Read-only' : 'Save');
  const err = h('p', { className: 'err' });
  persist = () => (item?.reprompt || item?.raw?.reprompt ? clearDraft() : saveDraft({
    view: 'edit', type: t, item: item ? { a: item.a, id: item.id } : null, a: target ? target.value : (item?.a || null),
    name: name.value, notes: notes.value, ...snap(), fields: custom.raw(),
  }));
  const del = h('button', {
    type: 'button', className: 'danger', title: 'Move to Trash (restore it from More > Trash)',
    onclick: () => (del.textContent === 'Sure?' ? run(del, err, () => deleteItem(item)) : (del.textContent = 'Sure?')),
  }, 'Delete');
  const form = h('form', {
    oninput: () => persist(),
    onchange: () => persist(),
    onsubmit: (e) => {
      e.preventDefault();
      if (readOnly) return;
      run(btn, err, async () => {
        const extra = read();
        const fallback = t === 3 ? [extra.card.brand || 'Card', extra.card.number.slice(-4)].filter(Boolean).join(' ')
          : t === 4 ? [extra.identity.firstName, extra.identity.lastName].filter(Boolean).join(' ') : '';
        const nm = name.value.trim() || fallback;
        if (!nm) throw new Error('Give it a name');
        const a = acct(item?.a || (target ? target.value : unlocked()[0].id));
        if (!await saveItem(a, item, { type: t, name: nm, notes: notes.value, ...extra, fields: custom.read() })) throw new Error('Vault locked or removed before the save finished');
        await clearDraft();
        kind = t;
        back(true);
      });
    },
  },
    target && field('Vault', target), field('Name', name), ...fields, custom.el, field(t === 2 ? 'Note' : 'Notes', notes),
    h('div', { className: 'inline' }, btn, h('button', { type: 'button', onclick: () => (clearDraft(), back()) }, 'Cancel'), item && !readOnly && del), err);
  const noun = { 2: 'secure note', 3: 'card', 4: 'identity', 5: 'SSH key' }[t];
  const heading = h('div', { className: 'bar' }, title(`${item ? 'Edit' : 'Add'} ${noun}`),
    toolbar && h('button', { type: 'button', title: 'Open in a new window', ariaLabel: 'Open in a new window',
      onclick: () => popOutApp(420, 580, persist).catch((e) => (err.textContent = e.message)) }, icon('launch', 17)));
  render(heading, item && accounts.length > 1 && h('p', { className: 'muted' }, vaultTag(item.a)), form);
  persist();
  (t === 2 && item ? notes : name).focus();
}

const CANCEL = { error: { name: 'NotAllowedError', message: 'Cancelled' } };
const TIMEOUT = { error: { name: 'NotAllowedError', message: 'Timed out' } };
let pkTimer;

function closeSave() {
  const active = !!sv;
  saveCancelled = true;
  sv = null;
  if (saveTimer) clearTimeout(saveTimer), saveTimer = null;
  render();
  if (active) {
    session.remove(`save:${modeKey}`);
    window.close();
  } else if (mode === 'save') window.close();
}

// Ward's own windows open at the top right of the browser window, under the toolbar icon (as background.js
// wardWindow), not the screen's corner; or at `at`. Bounds mostly off screen fail: then Chrome places the window.
async function openWindow(hash, width, height, at) {
  const w = await chrome.windows.getCurrent().catch(() => null);
  const o = { url: `popup.html#${hash}`, type: 'popup', width, height, focused: true };
  at ||= w && Number.isFinite(w.left) && w.state !== 'minimized' ? { left: Math.max(w.left, w.left + w.width - width - 16), top: w.top + 72 } : {};
  await chrome.windows.create({ ...o, ...at }).catch(() => chrome.windows.create(o));
  window.close();
}

// --- Touch ID unlock (Ward, experimental) -------------------------------------------------------------------
// Setting it up runs in its own small window, as does unlocking from a toolbar popup that closes under the system prompt.
const openTouch = async (kind) => {
  if (kind === 'unlock' && Number.isInteger(tab?.id) && pageUrl) {
    await session.set({ unlockTab: { id: tab.id, url: pageUrl, windowId: tab.windowId, at: Date.now(), page: unlockFor?.page } });
  }
  return openWindow(`touch=${kind}`, 420, 330);
};

// Unlocked for a page: the window closes and the page's field shows its logins (background.js returnToPage). False when
// there is nothing to go back to: then Ward stays, with the list.
async function backToPage() {
  const page = unlockFor;
  unlockFor = null;
  if (!page || !(await chrome.runtime.sendMessage({ wardReturn: page }).catch(() => null))?.back) return false;
  window.close();
  return true;
}

// Does this key open the vault? The profile's private key and the cached list are both MAC-checked EncStrings.
async function keyFits(a, key) {
  const { [`${a.id}:profile`]: profile, [`${a.id}:index4`]: index } = await local.get([`${a.id}:profile`, `${a.id}:index4`]);
  const probe = typeof profile?.privateKey === 'string' ? profile.privateKey : index;
  if (!probe) return true;
  try { await bw.decrypt(probe, key); return true; } catch { return false; }
}

// Touch ID in the toolbar popup itself. Some browsers close the popup when the system prompt takes the focus (Chromium
// fixed that: crbug.com/378966968; Vivaldi draws its own popups): background.js sees this port drop with a prompt
// pending, asks again in a window and remembers it in `touchPopup` ({ v: this browser version, works }). Resolves false
// when a window took over.
const browserVersion = async () => (await navigator.userAgentData?.getHighEntropyValues(['fullVersionList']).catch(() => null))
  ?.fullVersionList?.map((b) => `${b.brand} ${b.version}`).sort().join() || navigator.userAgent;
async function touchHere(line) {
  const v = await browserVersion(), known = st.touchPopup?.v === v ? st.touchPopup.works : undefined;
  const remember = (works) => known !== works && local.set({ touchPopup: (st.touchPopup = { v, works }) });
  const inWindow = () => openTouch('unlock').then(() => false);
  if (known === false) return inWindow();
  const port = chrome.runtime.connect({ name: 'ward-touch' }), at = performance.now();
  const over = () => { try { port.postMessage({ done: true }); } catch {} }; // a suspended worker
  const onKey = (e) => e.key === 'Escape' && over(); // Esc: the user's doing
  document.addEventListener('keydown', onKey, true);
  port.postMessage({ v, works: known === true, tab: pageUrl && { id: tab.id, url: pageUrl, windowId: tab.windowId, page: unlockFor?.page } });
  let moved = false; // no prompt to be seen (the browser hid it): the user can move it to a window
  const hint = setTimeout(() => {
    line.className = 'muted';
    line.replaceChildren('No Touch ID prompt? ', h('button', { type: 'button', className: 'link', onclick: () => ((moved = true), touchAbort?.abort()) }, 'Ask in a window'));
  }, 4000);
  try {
    await touchKeys();
    remember(true);
    return true;
  } catch (e) {
    if (moved) return remember(false), inWindow();
    const ms = performance.now() - at, denied = e?.name === 'NotAllowedError', unfocused = denied && /focus/i.test(e.message);
    // nobody dismisses a prompt that fast: it never showed (Vivaldi opens the popup without focus, VB-130354)
    if (unfocused || (denied && ms < 300)) {
      if (ms > 1000) remember(false); // the fingerprint was read, then refused
      over();
      return inWindow();
    }
    if (denied && ms > 1000 && ms < 55e3) remember(true); // dismissed, not timed out (60 s): the popup outlived it
    throw e;
  } finally {
    clearTimeout(hint);
    document.removeEventListener('keydown', onKey, true);
    over();
    port.disconnect();
  }
}

// One prompt at a time across every Ward window; a page that closes lets go by itself.
let touchAbort = null;
const oneTouch = (fn) => (navigator.locks?.request ? navigator.locks.request('ward-touch', { signal: AbortSignal.timeout(1000) }, fn)
  .catch((e) => { throw e?.name === 'TimeoutError' ? new Error('Touch ID is already waiting in another Ward window.') : e; }) : fn());

// One Touch ID prompt opens every locked vault it covers; returns how many.
async function touchKeys(say = () => {}) {
  if (!st.touchUnlock) throw new Error('Touch ID is not set up');
  let opened = 0;
  touchAbort?.abort();
  const mine = touchAbort = new AbortController(), { passwordAt } = await local.get('passwordAt');
  const got = await oneTouch(() => touch.unlockKeys(st.touchUnlock, say, passwordAt, mine.signal)).finally(() => touchAbort === mine && (touchAbort = null));
  for (const [id, key] of got) {
    const a = acct(id);
    if (!a || keys[id]) continue;
    if (!(await keyFits(a, key))) { say(`the key for ${a.label} no longer fits (master key rotated?)`); continue; }
    await setKey(a, key);
    opened++;
  }
  if (!opened && !unlocked().length) throw new Error('No vault opened. Set up Touch ID again after unlocking with your password.');
  return opened;
}

async function pinKeys(typedPin) {
  if (!pinRec) throw new Error('PIN unlock is not set up.');
  let opened = 0;
  const pwAt = (await local.get('passwordAt')).passwordAt;
  for (const [id, key] of await pin.unlockKeys(pinRec, typedPin, pwAt)) {
    const a = acct(id);
    if (!a || keys[id]) continue;
    if (!(await keyFits(a, key))) continue;
    await setKey(a, key);
    opened++;
  }
  if (!opened && !unlocked().length) throw new Error('PIN worked, but no vault key could be opened. Unlock with your master password and set up PIN again.');
  return opened;
}

function pinSetupView({ persist = false, changing = false } = {}) {
  const open = unlocked();
  const p1 = h('input', { type: 'password', autocomplete: 'off', required: true });
  const p2 = h('input', { type: 'password', autocomplete: 'off', required: true });
  const hint = h('p', { className: 'muted', hidden: !persist },
    `Your wrapped vault key is stored on disk — use a longer PIN. Your master password is still needed every ${pin.PASSWORD_EVERY_DAYS} days.`);
  const restartBox = h('input', {
    type: 'checkbox', checked: !persist,
    onchange: () => (hint.hidden = restartBox.checked),
  });
  const err = h('p', { className: 'err' });
  const saveBtn = h('button', { className: 'primary', disabled: !open.length }, 'Save PIN');
  const form = h('form', {
    onsubmit: (e) => {
      e.preventDefault();
      run(saveBtn, err, async () => {
        if (!p1.value) throw new Error('Enter a PIN.');
        if (p1.value !== p2.value) throw new Error('PINs do not match.');
        const nowOpen = unlocked();
        if (!nowOpen.length) throw new Error('Unlock a vault first.');
        const rec = await pin.createRecord(p1.value, nowOpen.map((a) => [a.id, keys[a.id]]), { persist: !restartBox.checked });
        await withStateLock(() => pin.savePin(local, session, rec));
        pinRec = rec;
        st.pinUnlock = rec.persist ? rec : undefined;
        settingsView();
      }, 'Saving…');
    },
  },
  field('PIN', p1),
  field('Confirm PIN', p2),
  h('label', { className: 'check', title: 'On: your PIN is kept in memory only and cleared when the browser quits. Off: your wrapped vault key is stored on disk with Argon2id.' },
    restartBox, 'Require master password on browser restart'),
  hint,
  err,
  h('div', { className: 'inline' }, saveBtn, h('button', { type: 'button', onclick: settingsView }, 'Cancel')));
  render(title(changing ? 'Change PIN' : 'Set up PIN'),
    h('p', { className: 'muted' }, open.length
      ? 'Choose any PIN to unlock the vaults that are open now. After 5 wrong attempts, PIN unlock turns off and Ward asks for your master password.'
      : 'Unlock a vault first to set up a PIN.'),
    form);
  if (open.length) focusOnOpen(p1);
}

function touchSettingsView() {
  const rec = st.touchUnlock;
  const covered = Object.keys(rec?.wrapped || {}).map((id) => acct(id)?.label).filter(Boolean);
  const err = h('p', { className: 'err' });
  const remove = h('button', {
    onclick: async () => {
      if (remove.textContent !== 'Sure?') return (remove.textContent = 'Sure?');
      await local.remove('touchUnlock');
      st.touchUnlock = undefined;
      touchSettingsView();
    },
  }, 'Turn off');
  const askBox = h('input', { type: 'checkbox', checked: st.touchAskOnOpen !== false, onchange: () => local.set({ touchAskOnOpen: (st.touchAskOnOpen = askBox.checked) }) });
  render(title('Touch ID'),
    h('p', { className: 'muted' }, rec
      ? `On since ${new Date(rec.createdAt).toLocaleDateString()} for ${covered.join(', ') || 'no vaults'}. Your master password is still needed every ${touch.PASSWORD_EVERY_DAYS} days.`
      : 'Unlock with Touch ID instead of typing your master password. Experimental: it needs the browser to support the WebAuthn PRF extension for extensions. Setting it up covers the vaults that are open now.'),
    rec && h('label', { className: 'check', title: 'Off: Ward shows the unlock screen and waits for you to choose Unlock with Touch ID. The master password is always there.' },
      askBox, 'Ask for Touch ID when Ward opens'),
    h('div', { className: 'inline' },
      h('button', { className: 'primary', disabled: !unlocked().length, onclick: () => openTouch('enroll') }, rec ? 'Set up again' : 'Set up Touch ID'),
      rec && remove,
      h('button', { onclick: settingsView }, 'Back')),
    err);
}

async function touchView(kind) {
  const lines = [];
  const log = h('pre', { className: 'touchlog' });
  const say = (t) => { lines.push(t); log.textContent = lines.join('\n'); };
  const err = h('p', { className: 'err' });
  let caps = null;
  const report = () => JSON.stringify({ ward: chrome.runtime.getManifest().version, kind, caps, steps: lines, error: err.textContent }, null, 2);
  const copy = h('button', { className: 'link', hidden: true, onclick: () => navigator.clipboard.writeText(report()).then(() => (copy.textContent = 'Copied')) }, 'Copy report');
  const retry = h('button', { className: 'primary', hidden: true, onclick: () => go() }, 'Try again');
  // touch=password, not no hash: with no hash this window would ask for Touch ID again as it opens
  // Unlock offers it from the first render, so the system prompt can be skipped; enroll never does.
  const usePassword = h('button', { hidden: kind !== 'unlock', onclick: () => (location.hash = 'touch=password', location.reload()) }, 'Use password');
  render(title(kind === 'enroll' ? 'Set up Touch ID' : 'Unlock with Touch ID'), log, err,
    h('div', { className: 'inline' }, retry, usePassword, copy, h('button', { className: 'link end', onclick: () => window.close() }, 'Close')));
  const go = async () => {
    retry.hidden = copy.hidden = true;
    err.textContent = '';
    err.className = 'err';
    try {
      caps = await touch.capabilities();
      say(`platform authenticator: ${caps.platformAuthenticator}; PRF capability: ${caps.clientCapabilities?.['extension:prf'] ?? 'not reported'}`);
      if (kind === 'enroll') {
        const rec = await touch.enroll(null, unlocked().map((a) => [a.id, keys[a.id]]), say);
        await local.set({ touchUnlock: (st.touchUnlock = rec) });
        say('Touch ID unlock is on.');
        copy.hidden = false;
        setTimeout(() => window.close(), 2500);
        return;
      }
      say(`unlocked ${await touchKeys(say)} vault(s)`);
      await session.remove('unlockTab');
      if (await backToPage()) return;
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      if (Number.isInteger(w?.id) && (await chrome.runtime.sendMessage({ wardReopenPopup: w.id }).catch(() => null))?.opened) return window.close();
      location.hash = 'touch=password'; // open now: the list
      location.reload();
    } catch (e) {
      // Closing the system sheet (or letting it time out) rejects with NotAllowedError too: a choice, not a fault.
      const cancelled = e?.name === 'NotAllowedError';
      if (cancelled) {
        err.textContent = 'Cancelled';
        err.className = 'muted';
        say('cancelled');
      } else {
        err.textContent = e?.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e?.message || String(e);
        say(`failed: ${err.textContent}`);
      }
      // Cancelled or needs the password: Use password is the next step; otherwise Try again stays the primary.
      const password = kind === 'unlock' && (cancelled || e?.needPassword);
      usePassword.className = password ? 'primary' : '';
      retry.className = password ? '' : 'primary';
      retry.hidden = !!e?.needPassword; // the same error again until the password is typed
      copy.hidden = cancelled;
    }
  };
  go();
}

// A lock/removal in another popup revokes this window's in-memory keys and any hand-off UI.
chrome.storage.onChanged.addListener((changes, area) => {
  // the item window shows its item as saved now: an edit or sync elsewhere redraws it (not while its edit form is open)
  const c = popped && area === 'local' && changes[`${popped.a}:c:${popped.id}`];
  if (c) return c.newValue ? c.newValue.revisionDate !== c.oldValue?.revisionDate && app.firstChild === popped.head
    && loadItem(popped).then((i) => itemView(i), () => window.close()) : window.close();
  if (area === 'local' && Object.prototype.hasOwnProperty.call(changes, 'pinUnlock')) {
    if (st) st.pinUnlock = changes.pinUnlock.newValue;
    if (!pinRec || pinRec.persist) pinRec = changes.pinUnlock.newValue?.v === 1 ? { ...changes.pinUnlock.newValue, persist: true } : null;
  }
  if (area !== 'session') return;
  const has = (key) => Object.prototype.hasOwnProperty.call(changes, key);
  if (has('pinUnlock')) {
    pinRec = changes.pinUnlock.newValue?.v === 1 ? { ...changes.pinUnlock.newValue, persist: false }
      : (st?.pinUnlock?.v === 1 ? { ...st.pinUnlock, persist: true } : null);
  }
  // the security key window answered while this popup stayed open: finish (or show why not) right here
  const ts = has('twostep') && changes.twostep.newValue;
  if (waitingKey && ts && (ts.assertion || ts.keyError)) return (waitingKey = false, twoStepView(ts));
  if (mode === 'save' && has(`save:${modeKey}`) && changes[`save:${modeKey}`].newValue === undefined) return closeSave();
  if (mode === 'pk' && has(`pk:${modeKey}`) && changes[`pk:${modeKey}`].newValue === undefined) return answer(CANCEL);
  const removed = [...new Set(Object.entries(changes).filter(([k, v]) => /:key$/.test(k) && v.newValue === undefined)
    .map(([k]) => k.slice(0, k.lastIndexOf(':'))))];
  if (!removed.length) return;
  for (const id of removed) { delete keys[id]; delete lists[id]; }
  if (mode === 'item' || mode === 'qr') { if (!keys[popped?.a]) window.close(); return; } // its vault locked
  merge();
  if (pk) answer(CANCEL);
  else if (mode === 'save') closeSave();
  else if (mode === 'touch' && modeKey !== 'password') return;
  else if (st && accounts.length) unlocked().length ? vaultView() : unlockView();
});

// Sends the page its answer, once, and closes the window.
async function answer(res) {
  if (!pk) return;
  const { id, tabId, documentId } = pk;
  pk = null;
  clearTimeout(pkTimer);
  // Cancel and timeout go out before any await: on pagehide (window closed) the document is gone after the first one.
  if (!res.error) {
    const handoff = await session.get(`pk:${modeKey}`).catch(() => ({}));
    if (handoff[`pk:${modeKey}`]?.id !== id) return window.close();
    // the page's own passkey UI needs its window focused
    if (res.fallback) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    }
  }
  // Firefox before 153 rejects a documentId option, even an undefined one; bridge.js runs only in the top frame.
  chrome.tabs.sendMessage(tabId, { bwliteRes: id, ...res }, documentId ? { documentId } : { frameId: 0 }).catch(() => {});
  session.remove(`pk:${modeKey}`);
  window.close();
}

// Chrome sizes the window before the page renders: grow or shrink it to the view. The change is measured in the page
// (content minus viewport height), so a title bar or toolbar the browser adds (macOS, Vivaldi) can't hide the buttons.
async function fitWindow(max = screen.availHeight) {
  try {
    const w = await chrome.windows.getCurrent();
    const height = Math.min(w.height + document.body.scrollHeight - innerHeight, max, screen.availHeight - w.top);
    if (Math.abs(height - w.height) > 1) await chrome.windows.update(w.id, { height });
  } catch {}
}
// A page's windows stay fitted: a view that changes after it shows (an error line, a list filling in) refits.
if (['save', 'pk', 'touch', 'qr'].includes(mode)) new ResizeObserver(() => app.firstChild && fitWindow()).observe(document.body);

// ponytail: user verification is the unlocked vault plus this click; there is no extra master password prompt.
function passkeyView() {
  const { kind, rpId, origin, options: o } = pk;
  const err = h('p', { className: 'err' });
  const multi = unlocked().length > 1;
  const action = (text, primary, fn) => {
    const b = h('button', { type: 'button', className: primary ? 'primary' : '', onclick: () => run(b, err, fn) }, text);
    return b;
  };
  const authorized = async (a) => {
    const id = typeof a === 'string' ? a : a?.id || a?.a;
    const current = await session.get(`${id}:key`);
    return !!id && !!keys[id] && current[`${id}:key`] === bw.b64(keys[id]);
  };
  const ids = (list) => new Set((Array.isArray(list) ? list : [])
    .filter((c) => c && typeof c.id === 'string' && (c.type ?? 'public-key') === 'public-key').map((c) => c.id));
  const mine = vault.flatMap((i) => (i.passkeys || []).filter((p) => typeof p.rpId === 'string' && p.rpId.toLowerCase() === rpId).map((p) => {
    try { return { i, p, id: bw.b64u(bw.credIdBytes(p.credentialId)) }; } catch { return null; }
  }).filter(Boolean));
  const cancel = h('button', { type: 'button', onclick: () => answer(CANCEL) }, 'Cancel');
  const device = h('button', { type: 'button', className: 'link end', title: 'Hand this request to the browser: a phone, security key or the computer\'s own passkeys',
    onclick: () => answer({ fallback: true }) }, 'Use device or security key');
  const show = (heading, text, rows, primary) =>
    (render(...promptHead(heading), h('p', { className: 'muted' }, text, ' ',
      locked().length && h('button', { className: 'link', onclick: unlockView }, `${locked().length} locked`)),
    rows.length && h('div', { className: 'list' }, rows), promptActions(primary, cancel, device), err));

  const confirm = (i, fn) => {
    if (!i?.reprompt || answered.has(`${i.a}:${i.id}`)) return fn();
    repromptView(i, async () => { if (!pk) return; await fn(); }, () => pk && passkeyView());
  };
  if (kind === 'get') {
    const allow = ids(o.allowCredentials);
    // a non-empty allow list stays a restriction even when all its entries are of an unknown type
    const rows = mine.filter((m) => !o.allowCredentials?.length || allow.has(m.id)).map(({ i, p }) =>
      choice(i, p.userName || i.username || '(no username)', `${i.name}${multi ? ` · ${acct(i.a)?.label}` : ''}`,
        action('Sign in', true, () => confirm(i, async () => {
          if (!pk) return;
          const result = await bw.passkeyGet(p, o, origin);
          if (!await authorized(i.a)) return answer(CANCEL);
          await markUsed(i);
          answer({ result });
        }))));
    return show(`Sign in to ${rpId}`, rows.length ? 'With a passkey from Ward:' : `Ward has no passkey for ${rpId}.`, rows);
  }

  const exclude = ids(o.excludeCredentials);
  // no auto-answer: the user may still want to add a security key next to it
  const has = (p) => { try { return exclude.has(bw.b64u(bw.credIdBytes(p.credentialId))); } catch { return false; } };
  if (mine.some((m) => exclude.has(m.id)) || archived.some((i) => (i.passkeys || []).some(has))) return show(`Save a passkey for ${rpId}`, 'This site\'s passkey is already in Ward.', []);
  const save = async (a, item) => {
    if (!a || !await authorized(a)) return answer(CANCEL);
    const { passkey, result } = await bw.passkeyCreate(o, origin, rpId);
    if (!await authorized(a)) return answer(CANCEL);
    const v = item ? { ...item, passkey }
      : { name: o.rp.name || rpId, username: o.user.name || '', password: '', totp: '', notes: '', uris: [origin], passkey };
    if (!pk) return; // timed out or cancelled meanwhile: never store a passkey the site won't receive
    if (!await saveItem(a, item, v)) return answer(CANCEL);
    if (!await authorized(a)) return answer(CANCEL);
    answer({ result });
  };
  // existing logins for the site that have no passkey yet
  const rows = vault.filter((i) => bw.matches(i, pageUrl, equiv.get(i.a)) && !i.passkeys).map((i) =>
    choice(i, i.username || '(no username)', `${i.name}${multi ? ` · ${acct(i.a)?.label}` : ''}`,
      action('Save here', false, () => confirm(i, async () => { if (!pk) return; await save(acct(i.a), await loadItem(i)); }))));
  const target = multi && h('select', { title: 'Vault' }, unlocked().map((a) => h('option', { value: a.id }, a.label)));
  const create = action('Save as new login', true, () => save(target ? acct(target.value) : unlocked()[0]));
  show(`Save a passkey for ${rpId}`, `For ${o.user.name || 'this account'}${rows.length ? ', in a new login or one you have:' : '.'}`, rows, [create, target]);
}

// The "save this login?" bar. sv: { kind: 'add' | 'update', username, password, origin, a?, id? } from background.js.
function saveView() {
  if (mode !== 'save' || !sv) return closeSave();
  if (sv.kind === 'form') return formSaveView();
  const { kind, username, password, origin } = sv;
  const expires = sv.expires;
  const err = h('p', { className: 'err' });
  const close = closeSave;
  const valid = () => sv && sv.expires === expires && Number.isFinite(expires) && expires > Date.now();
  saveTimer = setTimeout(() => sv?.expires === expires && close(), Math.max(0, expires - Date.now()));
  // sv.vault: the one open when the login was typed. Not open any more: name the one it goes into.
  const to = unlocked().find((a) => a.id === sv.vault) || unlocked()[0];
  const target = kind === 'add' && (unlocked().length > 1 || (sv.vault && sv.vault !== to.id))
    && h('select', { title: 'Vault' }, unlocked().map((a) => h('option', { value: a.id, selected: a.id === to.id }, a.label)));
  const save = h('button', {
    className: 'primary',
    onclick: () => run(save, err, async () => {
      if (saveCancelled || !valid()) return close();
      const a = acct(sv.a || (target ? target.value : to.id));
      if (!a || !keys[a.id]) return close();
      const item = kind === 'update' ? await loadItem(sv) : null;
      if (!valid()) return close();
      const saved = await saveItem(a, item, item ? { ...item, password }
        : { name: new URL(origin).hostname, username, password, totp: '', notes: '', uris: [origin] }, valid);
      if (!saved) return close();
      close();
    }),
  }, kind === 'add' ? 'Save' : 'Update');
  const host = new URL(origin).hostname;
  const existing = kind === 'update' && vault.find((i) => i.a === sv.a && i.id === sv.id);
  const never = kind === 'add' && h('button', {
    className: 'link end',
    title: `Never offer to save logins for ${host}`,
    onclick: async () => {
      if (!valid()) return close();
      const { neverSave = [] } = await local.get('neverSave');
      const hostname = new URL(origin).hostname;
      await local.set({ neverSave: [...new Set((Array.isArray(neverSave) ? neverSave : []).concat(hostname))] });
      close();
    },
  }, 'Never for this site');
  render(
    ...promptHead(kind === 'add' ? `Save this login for ${host}?` : `Update the password for ${host}?`),
    h('div', { className: 'list' }, existing ? choice(existing, existing.name || host, username || existing.username || '(no username)')
      : choice(null, host, username || '(no username)')),
    promptActions(save, target, h('button', { onclick: close }, 'Not now'), never), err);
}

// Ward: a card and/or address the user typed into a checkout or address form. Each is a checkbox; the security code
// is only saved when ticked. Nothing reaches the vault without Save here.
function formSaveView() {
  const { card, identity, origin } = sv;
  const expires = sv.expires;
  const err = h('p', { className: 'err' });
  const valid = () => sv && sv.expires === expires && expires > Date.now();
  saveTimer = setTimeout(() => sv?.expires === expires && closeSave(), Math.max(0, expires - Date.now()));
  const check = (checked, text, title) => { const el = h('input', { type: 'checkbox', checked }); return [el, h('label', { className: 'check', title }, el, text)]; };
  const last4 = (card?.number || '').slice(-4);
  const exp = card && (card.expMonth || card.expYear) ? ` · ${String(card.expMonth || '?').padStart(2, '0')}/${String(card.expYear || '??').slice(-2)}` : '';
  const [cardBox, cardRow] = card ? check(true, `Card: ${card.brand || 'Card'} •••• ${last4}${exp}${card.cardholderName ? ` · ${card.cardholderName}` : ''}`) : [];
  const [codeBox, codeRow] = card?.code ? check(false, 'Also save the security code', 'Most people leave it out; sites ask for it each time') : [];
  const who = identity && [identity.firstName, identity.lastName].filter(Boolean).join(' ');
  const [idBox, idRow] = identity ? check(true, `Address: ${[who, identity.address1, identity.city || identity.postalCode].filter(Boolean).join(', ')}`) : [];
  const target = unlocked().length > 1 && h('select', { title: 'Vault' }, unlocked().map((a) => h('option', { value: a.id }, a.label)));
  const save = h('button', {
    className: 'primary',
    onclick: () => run(save, err, async () => {
      if (saveCancelled || !valid()) return closeSave();
      const a = acct(target ? target.value : unlocked()[0].id);
      if (!a || !keys[a.id]) return closeSave();
      if (card && cardBox.checked) {
        const c = { ...card, code: codeBox?.checked ? card.code : '' };
        if (!await saveItem(a, null, { type: 3, name: `${c.brand || 'Card'} ${last4}`, notes: '', card: c }, valid)) return closeSave();
      }
      if (identity && idBox.checked) {
        if (!await saveItem(a, null, { type: 4, name: who || identity.address1, notes: '', identity }, valid)) return closeSave();
      }
      closeSave();
    }),
  }, 'Save');
  const never = h('button', {
    className: 'link end',
    title: `Never offer to save anything for ${new URL(origin).hostname}`,
    onclick: async () => {
      if (!valid()) return closeSave();
      const { neverSave = [] } = await local.get('neverSave');
      await local.set({ neverSave: [...new Set((Array.isArray(neverSave) ? neverSave : []).concat(new URL(origin).hostname))] });
      closeSave();
    },
  }, 'Never for this site');
  render(
    ...promptHead(`Save from ${new URL(origin).hostname}?`),
    h('div', { className: 'checks' }, cardRow, codeRow, idRow),
    promptActions(save, target, h('button', { onclick: closeSave }, 'Not now'), never), err);
}

// Ward: "from page" on the Cards/Identities tab: read the card or address form on this page (values as they are,
// you review them before saving) into a new item.
async function fromPage(t) {
  const want = t === 3 ? 'card' : 'identity';
  const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => location.href });
  const top = frames.find((r) => r.frameId === 0)?.result;
  const out = {};
  for (const f of frames.filter((r) => formFrameAllowed(want, top, r.result))) {
    const target = f.documentId ? { tabId: tab.id, documentIds: [f.documentId] } : { tabId: tab.id, frameIds: [f.frameId] };
    try {
      await chrome.scripting.executeScript({ target, files: ['formfill.js'] });
      const [r] = await chrome.scripting.executeScript({ target, args: [want], func: (w) => globalThis.wardReadForm?.(w) || {} });
      for (const [k, v] of Object.entries(r?.result || {})) if (typeof v === 'string' && v && !out[k]) out[k] = v.slice(0, 200);
    } catch {}
  }
  if (!Object.keys(out).length) return status(`No ${want === 'card' ? 'card' : 'address'} details found in this page's form`);
  otherEditView(null, t, want === 'card' ? { card: { ...out, brand: bw.cardBrand(out.number) } } : { identity: out });
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    document.getElementById('sync')?.click();
  }
});

start().catch((e) => mode === 'save' ? closeSave() : render(h('p', { className: 'err' }, e?.message || String(e))));
