// Service worker: passkey requests, the toolbar badge, the autofill shortcut, the in-page menu (logins, and cards and
// addresses on checkout and address forms), the right-click menu and the "save this login?" offer. It reads the
// vaults the popup has opened (session storage); writing stays in the extension-owned save confirmation and passkey
// windows, except a new login saved from the page's save bar (saveNow).
import * as bw from './bw.js';
import { fillTab, fillHere, fillFormTab, formFrameAllowed, PAYMENT_PATTERNS, armOtp, watchOtp, OTP_NEXT_MS } from './autofill.js';
import { withStateLock, lockEverything, shouldAutoLock, autoLockMinutes } from './coord.js';
import { syncOpenVault, liveHub, freshTokens, SYNC_EVERY_MIN } from './sync.js';
import { securityKeyPrompt } from './twostep.js';

const local = chrome.storage.local, session = chrome.storage.session, td = new TextDecoder();
const http = (url) => /^https?:\/\//i.test(url || '');
const https = (url) => /^https:\/\//i.test(url || '');
const accountId = (id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
const requestId = (id) => typeof id === 'string' && id.length > 0 && id.length < 200;

// --- vault state, cached until anything in storage changes -------------------

let state, building, stateVersion = 0, usedWrite = Promise.resolve();
// One build shared by every caller: a storage change has every tab's badge ask at once.
async function vault() {
  return state || (building ??= build().finally(() => (building = null)));
}
async function build() {
  const version = stateVersion;
  const stored = await local.get(['accounts', 'used', 'neverSave', 'offerLogins', 'offerForms', 'passkeyMenu', 'defaultMatch',
    'menuLogins', 'menuForms', 'blockedSites', 'badgeCount', 'contextMenu', 'copyTotp', 'pasteNext', 'cardApps', 'fillTotpNext', 'signInAfterFill', 'noSignInSites']);
  const seen = new Set();
  const accounts = Array.isArray(stored.accounts) ? stored.accounts.filter((a) => accountId(a?.id) && !seen.has(a.id) && seen.add(a.id)) : [];
  const used = stored.used && typeof stored.used === 'object' ? stored.used : {};
  const neverSave = Array.isArray(stored.neverSave) ? stored.neverSave.filter((h) => typeof h === 'string') : [];
  const s = await session.get(accounts.flatMap((a) => [`${a.id}:key`, `${a.id}:list`]));
  const validSessionKey = (key) => {
    try { return typeof key === 'string' && bw.unb64(key).length === 64; } catch { return false; }
  };
  const items = [], shelf = []; // shelf: archived items, never offered or filled; only save offers look there
  let open = 0;
  for (const a of accounts) {
    let list = s[`${a.id}:list`];
    if (list && !validSessionKey(s[`${a.id}:key`])) {
      // A list without its key is a stale half of a lock/removal. Never expose it.
      await session.remove([`${a.id}:list`, `${a.id}:key`]).catch(() => {});
      list = null;
    }
    try {
      let parsed;
      // No list yet: open the encrypted cache as the popup would, with this session's key (unlocked, but the popup that
      // writes the list hasn't: Touch ID unlocks in its own window) or, after a browser restart, Never lock's key.
      if (!list && (validSessionKey(s[`${a.id}:key`]) || a.persistKey)) {
        list = await withStateLock(async () => {
          // A popup can lock or remove this account while decrypt is suspended.
          // Re-read the account and the key under the same lock and publish only while that key still authorizes it.
          const latest = (await local.get('accounts')).accounts?.find((x) => x?.id === a.id);
          if (!latest || stateVersion !== version) return null;
          const current = await session.get([`${a.id}:key`, `${a.id}:list`]);
          if (validSessionKey(current[`${a.id}:key`]) && current[`${a.id}:list`]) return current[`${a.id}:list`];
          const useSession = validSessionKey(current[`${a.id}:key`]);
          if (!useSession && (!latest.persistKey || latest.persistKey !== a.persistKey)) return null;
          const keyB64 = useSession ? current[`${a.id}:key`] : latest.persistKey;
          const { [`${a.id}:index4`]: index } = await local.get(`${a.id}:index4`);
          if (!index) return null;
          const key = bw.unb64(keyB64);
          if (key.length !== 64) throw new Error('bad vault key');
          let text;
          try {
            text = td.decode(await bw.decrypt(index, key));
            parsed = JSON.parse(text);
            if (!Array.isArray(parsed)) throw new Error('cached list is not an array');
          } catch (e) {
            if (useSession) return (parsed = undefined), null; // the cache doesn't fit this key: the popup syncs; keep the key
            throw e;
          }
          const currentLatest = (await local.get('accounts')).accounts?.find((x) => x?.id === a.id);
          const keyNow = (await session.get(`${a.id}:key`))[`${a.id}:key`];
          if (!currentLatest || stateVersion !== version
            || (useSession ? keyNow !== keyB64 : currentLatest.persistKey !== latest.persistKey)) return null;
          await session.set({ [`${a.id}:list`]: text, [`${a.id}:key`]: keyB64 });
          return text;
        });
      }
      if (list) {
        parsed ||= JSON.parse(list);
        if (!Array.isArray(parsed)) throw new Error('cached list is not an array');
        open++;
        for (const i of parsed) if (i && Array.isArray(i.uris) && i.uris.every((u) => typeof u === 'string')
          && (!i.passkeys || Array.isArray(i.passkeys))) (i.archivedDate ? shelf : items).push({ ...i, a: a.id });
      }
    } catch (e) {
      console.warn('Skipping corrupt cached vault', a.id, e);
      await session.remove([`${a.id}:list`, `${a.id}:key`]).catch(() => {});
    }
  }
  // Recheck the session snapshot while holding the same lock as popup lock and
  // removal. A key/list can be revoked after the first read but before this
  // state is published; in that case discard the build and retry.
  const stable = await withStateLock(async () => {
    if (version !== stateVersion) return false;
    const rawLatest = (await local.get('accounts')).accounts;
    const seenLatest = new Set();
    const latestAccounts = Array.isArray(rawLatest) ? rawLatest.filter((a) => accountId(a?.id) && !seenLatest.has(a.id) && seenLatest.add(a.id)) : [];
    if (!Array.isArray(latestAccounts) || latestAccounts.length !== accounts.length
      || accounts.some((a, i) => latestAccounts[i]?.id !== a.id || latestAccounts[i]?.persistKey !== a.persistKey)) return false;
    const current = await session.get(accounts.flatMap((a) => [`${a.id}:key`, `${a.id}:list`]));
    return accounts.every((a) => current[`${a.id}:key`] === s[`${a.id}:key`] && current[`${a.id}:list`] === s[`${a.id}:list`]);
  });
  if (!stable) return build();
  const eq = await local.get(accounts.map((a) => `${a.id}:eq`));
  const rank = (id) => accounts.findIndex((a) => a.id === id);
  if (version !== stateVersion) return build();
  const equiv = new Map(accounts.map((a) => [a.id, bw.equivalents(eq[`${a.id}:eq`])]))
  // Ward settings: both save offers are on unless turned off in the popup's Settings
  const offerLogins = stored.offerLogins !== false, offerForms = stored.offerForms !== false;
  const passkeyMenu = stored.passkeyMenu !== false; // passkey autofill in the menu under sign-in fields
  // Settings > Autofill (all on unless turned off): the menu under sign-in fields and under card and address fields,
  // the login count on the toolbar icon, the right-click menu, the one-time code copied on fill; blocked sites.
  const menuLogins = stored.menuLogins !== false, menuForms = stored.menuForms !== false, badgeCount = stored.badgeCount !== false;
  const contextMenu = stored.contextMenu !== false, copyTotp = stored.copyTotp !== false, pasteNext = stored.pasteNext !== false, blockedSites = bw.blockedSites(stored.blockedSites);
  const fillTotpNext = stored.fillTotpNext !== false; // the one-time code filled on the site's two-step page (otp.js)
  const signInAfterFill = stored.signInAfterFill !== false, noSignInSites = bw.blockedSites(stored.noSignInSites); // submit after a fill
  bw.setDefaultMatch(stored.defaultMatch); // match type for URLs without their own (Settings > Matching)
  return (state = { accounts, used, neverSave, offerLogins, offerForms, passkeyMenu, menuLogins, menuForms, badgeCount, contextMenu, copyTotp, pasteNext,
    fillTotpNext, signInAfterFill, noSignInSites, blockedSites, cardApps: bw.cardApps(stored.cardApps), items, shelf, open, equiv, rank });
}
// A trusted app's sign-in card (bw.cardApps): the URL the in-page menu matches its site as, or null. Only the top frame,
// and its origin as Chrome reports it (sender.origin), never as the page says; the site the page names is all it adds.
const cardUrl = (v, sender, site) => (site && sender.frameId === 0 && typeof sender.origin === 'string'
  && originOf(sender.url) === sender.origin && v.cardApps.includes(sender.origin) ? bw.siteUrl(site) : null);
const forSite = (v, url) => bw.forSite(v.items, url, (i) => v.equiv.get(i.a), v.rank, v.used);
// Blocked sites (Settings > Autofill): no menu, save offers or passkey prompts where the frame or the tab is one.
const blockedAt = (v, ...urls) => urls.some((u) => u && bw.siteBlocked(v.blockedSites, u));
// The one-time code a fill puts on the clipboard, unless Settings > Copying turned that off.
const fillCode = async (v, item) => (v.copyTotp && item.totp ? (await bw.totp(item.totp).catch(() => null))?.code || null : null);
const markUsed = (i, version = null) => {
  const job = usedWrite.catch(() => {}).then(async () => {
    if (version !== null && version !== stateVersion) return false;
    const { accounts = [], used = {} } = await local.get(['accounts', 'used']);
    if (!accounts.some((a) => a?.id === i.a) || (version !== null && version !== stateVersion)) return false;
    await local.set({ used: { ...(used && typeof used === 'object' ? used : {}), [`${i.a}:${i.id}`]: Date.now() } });
    return true;
  });
  usedWrite = job.catch(() => {});
  return job;
};

// --- badge: number of logins for the tab's page --------------------------------

async function badge(tabId, url) {
  const v = await vault();
  const n = v.badgeCount && http(url) ? forSite(v, url).length : 0;
  await chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
}
let redraw;
chrome.storage.onChanged.addListener((changes, area) => {
  const relevant = area === 'local' || Object.keys(changes).some((k) => /:key$|:list$/.test(k));
  if (!relevant) return; // save/passkey hand-off records do not change the cached vault
  if (area === 'local' && Object.keys(changes).join() === 'used') { // a fill's timestamp only reorders: no rebuild, no redraw
    const used = changes.used.newValue;
    if (state) state.used = used && typeof used === 'object' ? used : {};
    return;
  }
  state = null;
  stateVersion++;
  clearTimeout(redraw);
  redraw = setTimeout(async () => (await chrome.tabs.query({})).forEach((t) => badge(t.id, t.url)), 300);
});
chrome.action.setBadgeBackgroundColor({ color: '#555' });

// --- in-page scripts (Ward) --------------------------------------------------------------------------------------
// inpage.js (fill, save offers, the save bar) and menu.js (the menu under fields) are registered from Settings rather
// than listed in the manifest, so a page gets only what is on, and blocked sites get neither. Where nothing is
// registered, the popup's Fill, the shortcut and the right-click menu inject inpage.js to fill (fillTab).
const PAGE_SCRIPTS = 'ward-page';
let registering = Promise.resolve();
async function injectOpenTabs(js, blocked) {
  if (!js.length || !chrome.tabs?.query || !chrome.scripting?.executeScript) return;
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getManifest().host_permissions }).catch(() => []);
  await Promise.all(tabs.filter((t) => Number.isInteger(t.id) && http(t.url) && !bw.siteBlocked(blocked, t.url))
    .map((t) => chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: js }).catch(() => {})));
}
const registerPageScripts = (reinject = false) => (registering = registering.then(async () => {
  if (!chrome.scripting?.registerContentScripts) return;
  const s = await local.get(['offerLogins', 'offerForms', 'menuLogins', 'menuForms', 'blockedSites']);
  const menus = s.menuLogins !== false || s.menuForms !== false, offers = s.offerLogins !== false || s.offerForms !== false;
  const js = menus ? ['inpage.js', 'menu.js'] : offers ? ['inpage.js'] : [];
  const blocked = bw.blockedSites(s.blockedSites);
  // `*://*.host/*` (the host and its subdomains), with the stars escaped so the guard doesn't read a comment
  const excludeMatches = blocked.map((h) => `*://\x2a.${h}/\x2a`);
  const [have] = await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_SCRIPTS] });
  const same = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
  const unchanged = have && js.length && same(have.js, js) && same(have.excludeMatches, excludeMatches);
  if (unchanged && !reinject) return;
  if (!unchanged) {
    if (have) await chrome.scripting.unregisterContentScripts({ ids: [PAGE_SCRIPTS] });
    if (js.length) {
      await chrome.scripting.registerContentScripts([{ id: PAGE_SCRIPTS, js, matches: chrome.runtime.getManifest().host_permissions, excludeMatches,
        allFrames: true, runAt: 'document_start', persistAcrossSessions: true }]);
    }
  }
  if (js.length) await injectOpenTabs(js, blocked);
}).catch((e) => console.warn('Ward could not register its page scripts', e)));
const PAGE_SETTINGS = ['offerLogins', 'offerForms', 'menuLogins', 'menuForms', 'blockedSites'];
chrome.storage.onChanged.addListener((changes, area) => area === 'local' && PAGE_SETTINGS.some((k) => k in changes) && registerPageScripts());
registerPageScripts(); // every start: cheap when nothing changed, and it repairs a registration an update dropped

// --- auto-lock (Ward): lock on screen lock / sleep and after the chosen minutes of system idle -----------------
// chrome.idle wakes the service worker; the detection interval is re-applied on every start and setting change.
async function applyAutoLock() {
  if (!chrome.idle) return;
  const { autoLock } = await local.get('autoLock');
  chrome.idle.setDetectionInterval(Math.max(15, (autoLockMinutes(autoLock) || 240) * 60));
}
chrome.idle?.onStateChanged.addListener(async (idleState) => {
  const settings = await local.get(['neverLock', 'autoLock']);
  if (shouldAutoLock(idleState, settings)) await lockEverything(local, session);
  if (idleState !== 'active') reloadIfUpdated();
});
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.autoLock) applyAutoLock(); });
applyAutoLock();

// --- background and live sync (Ward): open vaults stay fresh without the popup -------------------------------
const openAccounts = async () => {
  const { accounts } = await local.get('accounts');
  const list = Array.isArray(accounts) ? accounts.filter((a) => accountId(a?.id)) : [];
  const s = await session.get(list.map((a) => `${a.id}:key`));
  return list.filter((a) => s[`${a.id}:key`]);
};
const syncQuietly = (id, opts) => syncOpenVault(local, session, id, opts).catch((e) => console.warn('Ward sync', id, e?.message));
const hub = typeof WebSocket === 'function' && chrome.alarms?.onAlarm // the test harness has no alarm events and no server
  ? liveHub({ open: { accounts: openAccounts, tokens: (id) => freshTokens(local, id) }, onChange: (id) => syncQuietly(id, { force: true }) })
  : null;
let hubTimer;
const refreshHub = () => { clearTimeout(hubTimer); hubTimer = setTimeout(() => hub?.refresh().catch(() => {}), 1000); };
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  const keys = Object.entries(changes).filter(([k]) => /:key$/.test(k));
  if (!keys.length) return;
  refreshHub();
  if (keys.some(([, c]) => c.newValue && !c.oldValue) && chrome.tabs?.query && chrome.tabs?.sendMessage) {
    chrome.tabs.query({ active: true }).then((tabs) => {
      for (const t of tabs) if (Number.isInteger(t.id) && http(t.url)) chrome.tabs.sendMessage(t.id, { wardUnlocked: true }).catch(() => {});
    }, () => {});
  }
});
chrome.alarms?.get?.('ward-sync').then((x) => x || chrome.alarms.create('ward-sync', { periodInMinutes: SYNC_EVERY_MIN }));
chrome.alarms?.onAlarm?.addListener(async (x) => {
  if (x.name !== 'ward-sync') return;
  for (const a of await openAccounts()) await syncQuietly(a.id);
  refreshHub();
});
refreshHub();

// --- self-update (Ward): an unpacked install reloads itself once its folder holds a newer version ----------------
// A git pull changes the files, but the browser runs what it loaded until the extension reloads. getURL reads the
// folder; getManifest is what is running. A reload clears session storage (open vaults lock, offers drop), so it waits
// until nothing is in flight: no Ward page open (popup, item, save, passkey or Touch ID window), no recent offer, form
// draft or paste-next, no clipboard clear due, and with a vault open, five minutes without input. Once per version.
const newer = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
async function reloadIfUpdated() {
  try {
    if (!chrome.runtime.getContexts) return;
    const disk = (await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json()).version;
    if (typeof disk !== 'string' || !/^\d+(\.\d+){0,3}$/.test(disk) || !newer(disk, chrome.runtime.getManifest().version)) return;
    if ((await local.get('selfReload')).selfReload === disk) return; // reloaded for it once and still old: never loop
    await session.set({ updateReady: disk }); // the popup offers Update now while the reload waits (cleared by the reload)
    if ((await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB', 'OFFSCREEN_DOCUMENT'] })).length) return;
    const now = Date.now(), s = await session.get(null);
    if (Object.entries(s).some(([k, o]) => /^(pending|draft|save):|^pasteNext$/.test(k) && (o?.expires > now || now - o?.at < 15 * 60e3))) return;
    if (await chrome.alarms.get('ward-clipboard')) return;
    if ((await openAccounts()).length && (await chrome.idle?.queryState(300)) === 'active') return;
    await local.set({ selfReload: disk, wardUpdated: { to: disk, at: Date.now(), auto: true } }); // the next open says so
    chrome.runtime.reload();
  } catch (e) { console.warn('Ward self-update', e?.message); }
}
chrome.alarms?.onAlarm?.addListener((x) => x.name === 'ward-sync' && reloadIfUpdated());
chrome.runtime.onStartup?.addListener(reloadIfUpdated);
// After Update now, Ward opens again where the click was (the reload closed it), saying the update landed. Chrome may
// refuse a popup without a focused window: then the next open says it.
chrome.runtime.onInstalled?.addListener(async ({ reason }) => {
  if (reason === 'install' || reason === 'update') await registerPageScripts(true);
  const u = reason === 'update' && (await local.get('wardUpdated')).wardUpdated;
  if (!u || u.auto || !(Date.now() - u.at < 120e3) || u.to !== chrome.runtime.getManifest().version) return;
  try {
    if (u.from === 'popout') await wardWindow({ url: `popup.html#popout=${crypto.randomUUID()}`, type: 'popup', width: 680, height: 580, focused: true });
    else await chrome.action.openPopup();
  } catch {}
});

// --- autofill shortcut (Ctrl/Cmd+Shift+L): the top login, as the popup's highlighted Fill -------------

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'autofill' || !http(tab?.url)) return;
  const v = await vault();
  const version = stateVersion;
  const [item] = forSite(v, tab.url).filter((i) => !i.reprompt); // re-prompt logins need the master password, in the popup
  if (!item) return v.open < v.accounts.length ? openUnlock({ tab }) : chrome.action.openPopup().catch(() => {}); // locked or nothing saved: show why
  if (version !== stateVersion) return;
  const code = await fillCode(v, item);
  if (await fillTab(tab.id, item, v.equiv.get(item.a), code, async () => version === stateVersion, null, otpNextAt(v, tab.url), (href) => signInAt(v, tab.url, href)) && version === stateVersion) {
    await markUsed(item, version);
    if (code) scheduleClipboardClear(); // the page put the one-time code on the clipboard
  }
});

// --- clipboard (Ward): copy from the right-click menu, and clear copied secrets after 30 s -----------------------
// The service worker has no clipboard; a short-lived offscreen document does the write. Clearing is unconditional
// (Ward can't read the clipboard without another permission), so it is a setting: Settings > Clear copied ... 30 s.
let clipboardJob = Promise.resolve();
function clipboardWrite(text) {
  const job = clipboardJob.catch(() => {}).then(async () => {
    if (!chrome.offscreen) return false;
    if (!(await chrome.offscreen.hasDocument?.())) {
      await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['CLIPBOARD'], justification: 'Copy and clear passwords and one-time codes' });
    }
    const r = await chrome.runtime.sendMessage({ wardOffscreen: 'clipboard', text }).catch(() => null);
    await chrome.offscreen.closeDocument().catch(() => {});
    return !!r?.ok;
  });
  clipboardJob = job;
  return job;
}
async function scheduleClipboardClear() {
  if ((await local.get('clearClipboard')).clearClipboard === false) return;
  chrome.alarms?.create('ward-clipboard', { delayInMinutes: 0.5 });
}
chrome.alarms?.onAlarm?.addListener((a) => { if (a.name === 'ward-clipboard') clipboardWrite('').catch(() => {}); });

// --- the next value after a paste (Ward): copy a login's username, paste it, and the password is on the clipboard -----
// The popup (or the right-click menu) copies a username and arms `pasteNext` (session storage, memory only; it holds the
// item's key, never a secret). bridge.js reports the next trusted paste on a web page; the password goes on the
// clipboard (cleared after 30 s, as any copied password), then the one-time code for the paste after that. 60 s each.
// Only a paste in a tab on the site Ward was opened on when the username was copied counts (its registrable domain, any
// frame of that tab: secure forms are often cross-origin iframes), not the login's own URLs: he searches because the page
// doesn't match. A paste in another tab, say a chat, leaves it armed until it lapses.
const PASTE_WINDOW = 60e3;
let pasteJob = Promise.resolve();
const loginOf = (v, k) => v.items.find((i) => `${i.a}:${i.id}` === k && (i.type || 1) === 1 && !i.reprompt && i.password && i.viewPassword !== false);
const siteOf = (url) => { try { return https(url) ? bw.baseDomain(new URL(url).hostname) : null; } catch { return null; } };
async function armPaste(k, url) {
  const v = await vault(), site = siteOf(url);
  if (!v.open || !v.pasteNext || !site || !loginOf(v, k)) return false;
  await session.set({ pasteNext: { k, site, stage: 'password', at: Date.now() } });
  return true;
}
const pasted = (tabUrl) => (pasteJob = pasteJob.catch(() => {}).then(async () => {
  const { pasteNext: p } = await session.get('pasteNext');
  if (!p) return;
  const v = await vault(), version = stateVersion, item = loginOf(v, p.k);
  if (item && Date.now() - p.at <= PASTE_WINDOW && v.open && v.pasteNext && siteOf(tabUrl) !== p.site) return; // another tab's paste: not where he copied it
  const value = Date.now() - p.at > PASTE_WINDOW || !v.open || !v.pasteNext || !item ? null
    : p.stage === 'password' ? item.password : v.copyTotp && item.totp ? (await bw.totp(item.totp).catch(() => null))?.code : null;
  if (!value || version !== stateVersion) return session.remove('pasteNext');
  if (await clipboardWrite(value)) await scheduleClipboardClear();
  await (p.stage === 'password' && v.copyTotp && item.totp ? session.set({ pasteNext: { ...p, stage: 'code', at: Date.now() } }) : session.remove('pasteNext'));
}));

// --- right-click menu (Ward): Ward > a login for this site > Fill / Copy username / password / one-time code, then
// identities (any https page) and cards (on a tab where a card field was clicked, or inside a payment provider's
// frame) > Fill / Copy ... Rebuilt for the active tab; every click re-checks the item before using it.
let menuTimer, menuJob = Promise.resolve();
const refreshMenu = () => { clearTimeout(menuTimer); menuTimer = setTimeout(() => { menuJob = menuJob.catch(() => {}).then(() => buildMenu().catch(() => {})); }, 250); };
// Cards and identities that can fill, most recently used first (then by name). Reprompt items need the popup.
const formItems = (v, type) => v.items.filter((i) => i.type === type && !i.reprompt && (type === 3 ? i.card : i.identity))
  .sort((x, y) => (v.used[`${y.a}:${y.id}`] || 0) - (v.used[`${x.a}:${x.id}`] || 0) || String(x.name).localeCompare(String(y.name)));
const fullName = (d) => [d.firstName, d.middleName, d.lastName].filter(Boolean).join(' ');
const cardDetail = (c) => `${c.brand || 'Card'} •••• ${(c.number || '').replace(/\D/g, '').slice(-4) || '????'}`;
const cardExpiry = (c) => (c.expMonth && c.expYear ? `${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}` : '');
// What a row says under the item's name, as in the popup's list.
const formDetail = (i) => (i.type === 3 ? [cardDetail(i.card), cardExpiry(i.card)] : [fullName(i.identity), i.identity.city || i.identity.email])
  .filter(Boolean).join(' · ') || 'Identity';
// Right-click copies: [id, title, value, secret (cleared from the clipboard after 30 s)]
const FORM_COPIES = {
  3: [['cnum', 'Copy card number', (c) => (c.number || '').replace(/\s+/g, ''), true], ['ccode', 'Copy security code', (c) => c.code, true],
    ['cexp', 'Copy expiry', cardExpiry], ['cname', 'Copy name on card', (c) => c.cardholderName]],
  4: [['iname', 'Copy name', fullName], ['iaddr', 'Copy address', (d) => [d.address1, d.address2, d.address3, d.city,
    [d.state, d.postalCode].filter(Boolean).join(' '), d.country].filter(Boolean).join(', ')],
  ['iemail', 'Copy email', (d) => d.email], ['iphone', 'Copy phone', (d) => d.phone]],
};
const formCopy = (what, i) => (FORM_COPIES[i.type] || []).find(([id]) => id === what);
// Tabs where the in-page menu saw a card field (tab id -> the page's origin): their right-click menu lists cards.
const cardTabs = new Map();
const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };
async function buildMenu() {
  if (!chrome.contextMenus) return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  await chrome.contextMenus.removeAll();
  const v = await vault();
  if (!v.contextMenu) return; // Settings > Autofill: no right-click menu
  const contexts = ['editable'];
  chrome.contextMenus.create({ id: 'ward', title: 'Ward', contexts });
  if (!v.accounts.length || !v.open) return chrome.contextMenus.create({ id: 'ward|open', parentId: 'ward', title: v.accounts.length ? 'Unlock Ward…' : 'Open Ward…', contexts });
  const logins = http(tab?.url) ? forSite(v, tab.url).filter((i) => !i.reprompt).slice(0, 4) : [];
  const ids = https(tab?.url) ? formItems(v, 4).slice(0, 3) : [];
  const cards = https(tab?.url) ? formItems(v, 3).slice(0, 3) : [];
  // cards everywhere on this tab once a card field was clicked; otherwise only inside a payment provider's frame
  const cardsHere = cards.length && cardTabs.get(tab.id) === originOf(tab.url);
  const only = cardsHere ? {} : { documentUrlPatterns: PAYMENT_PATTERNS };
  if (!logins.length && !ids.length && !cardsHere) {
    chrome.contextMenus.create({ id: 'ward|none', parentId: 'ward', title: 'No logins for this site', enabled: false, contexts });
    chrome.contextMenus.create({ id: 'ward|open', parentId: 'ward', title: 'Open Ward…', contexts });
    if (!cards.length) return;
  }
  for (const i of logins) {
    const k = `${i.a}:${i.id}`, parentId = `ward|item|${k}`;
    chrome.contextMenus.create({ id: parentId, parentId: 'ward', title: `${i.name}${i.username ? ` — ${i.username}` : ''}`.slice(0, 80), contexts });
    chrome.contextMenus.create({ id: `ward|fill|${k}`, parentId, title: 'Fill', contexts });
    if (i.username) chrome.contextMenus.create({ id: `ward|userhere|${k}`, parentId, title: 'Fill username here', contexts });
    if (i.password) chrome.contextMenus.create({ id: `ward|passhere|${k}`, parentId, title: 'Fill password here', contexts });
    if (i.username) chrome.contextMenus.create({ id: `ward|user|${k}`, parentId, title: 'Copy username', contexts });
    if (i.password && i.viewPassword !== false) chrome.contextMenus.create({ id: `ward|pass|${k}`, parentId, title: 'Copy password', contexts });
    if (i.totp) chrome.contextMenus.create({ id: `ward|code|${k}`, parentId, title: 'Copy one-time code', contexts });
    if (!i.ro) chrome.contextMenus.create({ id: `ward|qr|${k}`, parentId, title: 'Scan QR code for one-time code…', contexts }); // ro: read-only
  }
  const forms = [...ids.map((i) => [i, {}]), ...cards.map((i) => [i, only])];
  forms.forEach(([i, o], n) => {
    const k = `${i.a}:${i.id}`, parentId = `ward|item|${k}`;
    if (n === 0 && logins.length) chrome.contextMenus.create({ id: 'ward|sep', parentId: 'ward', type: 'separator', contexts, ...o });
    const detail = formDetail(i);
    chrome.contextMenus.create({ id: parentId, parentId: 'ward', title: `${i.name}${detail ? ` — ${detail}` : ''}`.slice(0, 80), contexts, ...o });
    chrome.contextMenus.create({ id: `ward|form|${k}`, parentId, title: 'Fill', contexts, ...o });
    const data = i.type === 3 ? i.card : i.identity;
    for (const [what, title, value] of FORM_COPIES[i.type]) {
      if (value(data)) chrome.contextMenus.create({ id: `ward|${what}|${k}`, parentId, title, contexts, ...o });
    }
  });
}
chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  const [, what, k] = String(info.menuItemId).split('|');
  if (what === 'open') return tab ? openUnlock({ tab, frameId: info.frameId, url: info.frameUrl }) : chrome.action.openPopup().catch(() => {});
  if (!k || !http(tab?.url)) return;
  const v = await vault();
  const version = stateVersion;
  if (what === 'form' || Object.values(FORM_COPIES).flat().some(([id]) => id === what)) { // a card or identity, on https only
    const item = https(tab.url) && v.items.find((i) => `${i.a}:${i.id}` === k && (i.type === 3 || i.type === 4) && !i.reprompt);
    if (!item) return refreshMenu();
    if (what === 'form') {
      const keyName = `${item.a}:key`, before = (await session.get(keyName))[keyName];
      const guard = async () => version === stateVersion && !!before && (await session.get(keyName))[keyName] === before;
      if (await fillFormTab(tab.id, item, guard).catch(() => 0) && version === stateVersion) await markUsed(item, version);
      return;
    }
    const copy = formCopy(what, item), value = copy?.[2](item.type === 3 ? item.card : item.identity);
    if (!value || version !== stateVersion) return;
    if (await clipboardWrite(value) && copy[3]) scheduleClipboardClear();
    return;
  }
  const item = forSite(v, tab.url).find((i) => `${i.a}:${i.id}` === k && !i.reprompt); // still this site's login?
  if (!item) return refreshMenu();
  if (what === 'qr') { // the login's edit form in a window, which captures this tab (activeTab, granted by this click)
    if (item.ro) return refreshMenu();
    const key = crypto.randomUUID();
    await session.set({ [`qr:${key}`]: { a: item.a, id: item.id, tabId: tab.id, windowId: tab.windowId, url: tab.url } });
    return wardWindow({ url: `popup.html#qr=${key}`, type: 'popup', width: 420, height: 580, focused: true }, tab.windowId);
  }
  if (what === 'fill') {
    const code = await fillCode(v, item);
    if (await fillTab(tab.id, item, v.equiv.get(item.a), code, async () => version === stateVersion, null, otpNextAt(v, tab.url), (href) => signInAt(v, tab.url, href)) && version === stateVersion) {
      await markUsed(item, version);
      if (code) scheduleClipboardClear();
    }
    return;
  }
  if (what === 'userhere' || what === 'passhere') {
    const pass = what === 'passhere', text = pass ? item.password : item.username;
    if (text && await fillHere(tab.id, info.frameId, item, v.equiv.get(item.a), text, async () => version === stateVersion, pass && item.viewPassword === false)
      .catch(() => false) && version === stateVersion) await markUsed(item, version);
    return;
  }
  if (what === 'user' && item.username) armPaste(k, tab.url).catch(() => {});
  const value = what === 'user' ? item.username : what === 'pass' ? (item.viewPassword !== false ? item.password : null) : what === 'code' ? (await bw.totp(item.totp).catch(() => null))?.code : null;
  if (!value || version !== stateVersion) return;
  if (await clipboardWrite(value) && what !== 'user') scheduleClipboardClear();
});
// (the menu's tab and storage listeners are registered at the end of this file)

// --- save offers: remembered per tab when a login is submitted, offered once the page has moved on -----------

// session storage pending:<tabId> -> { at, username, url, origin, offer? }: the service worker is stopped when idle,
// often between the two steps of a two-step login
async function submitted(tabId, url, credentials, tabUrl) {
  if (!credentials || typeof credentials !== 'object') return;
  let { username, password } = credentials;
  if (!Number.isInteger(tabId) || !http(url) || typeof username !== 'string' || typeof password !== 'string') return;
  let page;
  try { page = new URL(url); } catch { return; }
  const now = Date.now(), origin = page.origin, key = `pending:${tabId}`;
  const { [key]: old } = await session.get(key);
  const prev = old && now - old.at <= 60e3 && old.origin === origin ? old : null;
  if (!password) return session.set({ [key]: { at: now, username, url, origin } }); // username step of a two-step login
  username ||= prev?.username || '';
  const version = stateVersion;
  const v = await vault();
  if (version !== stateVersion || !v.open || !v.offerLogins || v.neverSave.includes(new URL(url).hostname) || blockedAt(v, url, tabUrl)
    || v.cardApps.includes(origin)) return session.remove(key); // a trusted app's sign-in card is for another site: never save it as the app's
  const logins = forSite(v, url);
  const lower = username.toLowerCase();
  const same = username ? logins.filter((i) => i.username.toLowerCase() === lower) : logins.length === 1 ? logins : [];
  if (logins.some((i) => i.password === password && (!username || i.username.toLowerCase() === lower)) || (!username && !same.length && logins.length)) {
    return session.remove(key);
  }
  // exactly this login, archived: it is saved already
  if (bw.forSite(v.shelf, url, (i) => v.equiv.get(i.a), v.rank).some((i) => i.password === password && i.username.toLowerCase() === lower)) return session.remove(key);
  const offer = same.length ? { kind: 'update', a: same[0].a, id: same[0].id, username: same[0].username } : { kind: 'add', username, vault: onlyVault(v)?.id };
  // domain: sign-in often lands on another subdomain (login.example.com -> app.example.com)
  await session.set({ [key]: { at: now, username, url, origin, offer: { ...offer, password, origin, domain: bw.baseDomain(page.hostname) } } });
}
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.url || info.status === 'complete') badge(tabId, tab.url);
  // loaded, or a single-page app moved to another URL
  if (!(info.status === 'complete' || (info.url && tab.status === 'complete'))) return;
  const { [`pending:${tabId}`]: p } = await session.get(`pending:${tabId}`);
  if (!p?.offer) return;
  await session.remove(`pending:${tabId}`); // offered once, or dropped
  if (Date.now() - p.at > 60e3) return;
  let current;
  try { current = new URL(tab.url); } catch { return; }
  if (!http(tab.url) || bw.baseDomain(current.hostname) !== p.offer.domain) return;
  const key = crypto.randomUUID();
  const version = stateVersion;
  await session.set({ [`save:${key}`]: { ...p.offer, tabId, expires: Date.now() + 60e3 } });
  const one = p.offer.kind === 'add' && p.offer.vault && onlyVault(await vault())?.id === p.offer.vault;
  if (version !== stateVersion) return session.remove(`save:${key}`);
  await offerBar(tabId, key, one ? 'new' : undefined, one ? { site: new URL(p.offer.origin).hostname, user: p.offer.username } : {});
});
chrome.tabs.onRemoved.addListener((tabId) => {
  session.remove([`pending:${tabId}`, `draft:${tabId}`, `otpNext:${tabId}`]);
  for (const k of watched) if (k.startsWith(`${tabId}:`)) watched.delete(k);
});
// The next page after a fill of a login with a TOTP: otp.js watches its frames of the login's site for the code field.
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete') return;
  const found = await otpFor(tabId, tab.url, tab.url).catch(() => null);
  if (found) await watchOtp(tabId, found.item, found.v.equiv.get(found.item.a), found.r.at).catch(() => {});
});

// --- card and address save offers (Ward) ------------------------------------------------------------------
// inpage.js asks to watch a frame where the user typed into a card/address field; formfill.js then sends drafts of
// the values the user typed. Drafts from all frames of a tab merge (card fields often sit in a payment iframe).
// After a submit, when the page loads or 2.5 s later (single-page checkouts), a card or address that isn't in the
// vault yet is offered through the same review window as logins. Drafts live in memory-only session storage.
const CARD_KEYS = ['cardholderName', 'number', 'expMonth', 'expYear', 'code'];
const IDENTITY_KEYS = ['title', 'firstName', 'middleName', 'lastName', 'company', 'address1', 'address2', 'address3', 'city', 'state',
  'postalCode', 'country', 'email', 'phone'];
const clean = (o, keys) => Object.fromEntries(keys.filter((k) => typeof o?.[k] === 'string' && o[k] && o[k].length <= 200).map((k) => [k, o[k]]));
const watched = new Set();
const luhn = (n) => /^\d{12,19}$/.test(n) && [...n].reverse().reduce((s, d, i) => s + (i % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][d] : +d), 0) % 10 === 0;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function watchFrame(sender) {
  if (!sender.tab || !https(sender.url) || !https(sender.tab.url)) return null;
  const key = sender.documentId || `${sender.tab.id}:${sender.frameId}`;
  if (watched.has(key)) return null;
  if (!formFrameAllowed('card', sender.tab.url, sender.url) && !formFrameAllowed('identity', sender.tab.url, sender.url)) return null;
  const v = await vault();
  if (!v.open || !v.offerForms || blockedAt(v, sender.url, sender.tab.url)) return null; // nothing to save into, offers off, or blocked: don't watch
  if (watched.size > 200) watched.clear();
  watched.add(key);
  const target = sender.documentId ? { tabId: sender.tab.id, documentIds: [sender.documentId] } : { tabId: sender.tab.id, frameIds: [sender.frameId] };
  await chrome.scripting.executeScript({ target, files: ['formfill.js'] }).catch(() => {});
  await chrome.scripting.executeScript({ target, func: () => globalThis.wardWatch?.() }).catch(() => {});
  return null;
}

async function draftFrom(sender, d) {
  const tabId = sender.tab?.id;
  if (!(await vault()).offerForms) return;
  if (!Number.isInteger(tabId) || !d || typeof d !== 'object' || !https(sender.tab.url) || !https(sender.url)) return;
  const top = new URL(sender.tab.url), key = `draft:${tabId}`;
  const { [key]: old } = await session.get(key);
  const fresh = old && Date.now() - old.at < 15 * 60e3 && old.origin === top.origin ? old : null;
  if (!fresh && !d.card && !d.identity) return; // a submit with nothing typed anywhere
  const card = formFrameAllowed('card', sender.tab.url, sender.url) ? clean(d.card, CARD_KEYS) : {};
  const identity = formFrameAllowed('identity', sender.tab.url, sender.url) ? clean(d.identity, IDENTITY_KEYS) : {};
  const next = { at: Date.now(), origin: top.origin, domain: bw.baseDomain(top.hostname),
    card: { ...fresh?.card, ...card }, identity: { ...fresh?.identity, ...identity }, submittedAt: fresh?.submittedAt };
  if (d.submit === true) next.submittedAt = Date.now();
  await session.set({ [key]: next });
  if (d.submit === true) setTimeout(() => offerDraft(tabId), 2500);
}

async function offerDraft(tabId, tab) {
  const key = `draft:${tabId}`;
  const { [key]: d } = await session.get(key);
  if (!d?.submittedAt || Date.now() - d.submittedAt > 60e3) return;
  let current;
  try { current = new URL((tab || await chrome.tabs.get(tabId)).url); } catch { return; }
  if (current.protocol !== 'https:' || bw.baseDomain(current.hostname) !== d.domain) return;
  await session.remove(key); // offered once, or dropped
  const version = stateVersion;
  const v = await vault();
  if (version !== stateVersion || !v.open || !v.offerForms || v.neverSave.includes(new URL(d.origin).hostname) || blockedAt(v, d.origin)) return;
  const number = (d.card.number || '').replace(/\D/g, '');
  const kept = v.items.concat(v.shelf); // an archived card or address is saved already
  const card = luhn(number) && !kept.some((i) => i.type === 3 && (i.card?.number || '').replace(/\D/g, '') === number)
    ? { ...d.card, number, brand: bw.cardBrand(number) } : null;
  const id = d.identity;
  const addressy = id.address1 && (id.postalCode || id.city);
  const known = kept.some((i) => i.type === 4 && norm(i.identity?.address1) === norm(id.address1)
    && (!id.postalCode || norm(i.identity?.postalCode) === norm(id.postalCode)));
  const identity = addressy && !known ? id : null;
  if (!card && !identity) return;
  const save = crypto.randomUUID();
  await session.set({ [`save:${save}`]: { kind: 'form', card, identity, origin: d.origin, domain: d.domain, tabId, expires: Date.now() + 120e3 } });
  if (version !== stateVersion) return session.remove(`save:${save}`);
  const what = card && identity ? 'card and address' : card ? 'card' : 'address';
  await offerBar(tabId, save, what);
}
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'loading') for (const k of watched) if (k.startsWith(`${tabId}:`)) watched.delete(k);
  if (info.status === 'complete' || (info.url && tab.status === 'complete')) offerDraft(tabId, tab).catch(() => {});
});

// The page's bar only names its offer. The offer itself stays in session storage; it is used once, after Chrome
// authenticates the sender's tab, frame and origin, so the password never goes back into a page. ok: a further condition
// on the offer. Resolves { offer, tab, undo } (undo: offer it again, unless a lock dropped it meanwhile) or null.
async function claimOffer(key, sender, ok = () => true) {
  if (!requestId(key) || !sender?.tab || !Number.isInteger(sender.tab.id) || sender.frameId !== 0
    || typeof sender.url !== 'string' || !http(sender.url)) return null;
  const origin = originOf(sender.url);
  if (!origin || (typeof sender.origin === 'string' && sender.origin !== origin)) return null;
  const tab = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (tab?.id !== sender.tab.id || originOf(tab.url || '') !== origin) return null;
  const keyName = `save:${key}`;
  return withStateLock(async () => {
    const { [keyName]: offer } = await session.get(keyName);
    if (!offer || offer.opened || offer.tabId !== tab.id || offer.domain !== bw.baseDomain(new URL(origin).hostname)
      || !Number.isFinite(offer.expires) || offer.expires <= Date.now() || !ok(offer)) return null;
    await session.set({ [keyName]: { ...offer, opened: true } });
    return { offer, tab, undo: () => withStateLock(async () => { if ((await session.get(keyName))[keyName]) await session.set({ [keyName]: offer }); }) };
  });
}

// Review: the offer opens in an extension window.
async function openSave(key, sender) {
  const claim = await claimOffer(key, sender);
  if (!claim) return { fallback: true };
  const { offer, tab } = claim;
  try {
    // a two-step setup code (qrSpot): the login's edit form with the code already in it, saved only on its Save
    const qr = offer.kind === 'otp' && crypto.randomUUID();
    if (qr) await session.set({ [`qr:${qr}`]: { a: offer.a, id: offer.id, uri: offer.uri, tabId: tab.id, windowId: tab.windowId, url: tab.url } });
    await wardWindow(qr ? { url: `popup.html#qr=${qr}`, type: 'popup', width: 420, height: 580, focused: true }
      : { url: `popup.html#save=${key}`, type: 'popup', width: 410, height: offer.kind === 'form' ? 360 : 240 }, sender.tab.windowId);
    return { opened: true };
  } catch {
    await claim.undo();
    return { fallback: true };
  }
}

// Save on the bar itself (savebar.js, after a genuine click): only a new login, only into the one vault there is, open
// since the login was typed (offer.vault). The rest goes through Review. The page hears that it was saved, nothing more.
const onlyVault = (v) => (v.accounts.length === 1 && v.open === 1 ? v.accounts[0] : null);
async function saveNow(key, sender) {
  const v = await vault(), a = onlyVault(v), claim = a && await claimOffer(key, sender, (o) => o.kind === 'add' && o.vault === a.id);
  if (!claim) return { failed: true };
  const { origin, username, password } = claim.offer, k = `${a.id}:key`;
  try {
    const tokens = await freshTokens(local, a.id), { [k]: userKey } = await session.get(k);
    if (!userKey) throw new Error('locked');
    await bw.saveCipher({ server: a.server, tokens }, bw.unb64(userKey), null, { name: new URL(origin).hostname, username, password, totp: '', notes: '', uris: [origin] });
  } catch (e) {
    console.warn('Ward save', e?.message);
    await claim.undo(); // Review can still save it
    return { failed: true };
  }
  await session.remove(`save:${key}`);
  syncQuietly(a.id, { force: true }); // into the list
  return { saved: true };
}

// Ward: a two-step setup QR code on the page. inpage.js asks after a real focus in a one-time code field (top frame);
// only then, and only on a site Ward holds an editable login for, are vendor/jsQR.js and qrspot.js injected to read the
// page's images, canvases and SVGs. A setup code not saved yet goes to the save bar; Review save opens the matching
// login's edit form with it filled in. Answers true when this page is done, null to look again on the next focus (at
// most three looks per page, so a checkout's code-like field doesn't rescan its images on every click).
const qrLooks = new Map();
const totpSecret = (t) => { try { return (/^otpauth:/i.test(t) ? new URL(t).searchParams.get('secret') || '' : t).replace(/[\s=-]/g, '').toUpperCase(); } catch { return t; } };
async function qrSpot(sender) {
  const url = sender.url, tabId = sender.tab.id;
  if (sender.frameId !== 0 || !https(url) || !https(sender.tab.url)) return true;
  let v = await vault();
  const logins = () => forSite(v, url).filter((i) => !i.reprompt && !i.ro);
  if (!v.open || !v.offerLogins || v.neverSave.includes(new URL(url).hostname) || blockedAt(v, url) || !logins().length) return true;
  const doc = sender.documentId || `${tabId}:${url}`, looks = (qrLooks.get(doc) || 0) + 1;
  if (qrLooks.size > 200) qrLooks.clear();
  qrLooks.set(doc, looks);
  if (looks > 3) return true;
  const target = frameOf(sender), run = (func) => chrome.scripting.executeScript({ target, func }).then((r) => r?.[0]?.result);
  let uri;
  try {
    if (!await run(() => !!globalThis.wardQrSpot)) await chrome.scripting.executeScript({ target, files: ['vendor/jsQR.js', 'qrspot.js'] });
    uri = await run(() => globalThis.wardQrSpot());
  } catch { return true; }
  if (typeof uri !== 'string' || uri.length > 2000 || !/^otpauth:\/\/totp\//i.test(uri) || !await bw.totp(uri).then(() => true, () => false)) return null;
  const version = stateVersion;
  v = await vault();
  const list = logins(), secret = totpSecret(uri);
  if (!v.open || !list.length || list.some((i) => i.totp && totpSecret(i.totp) === secret)) return true; // saved already
  let label = '';
  try { label = decodeURIComponent(new URL(uri).pathname).toLowerCase(); } catch {}
  // the login the code's label names (issuer:username), else one without a code yet, else the site's first
  const item = list.find((i) => i.username && label.includes(i.username.toLowerCase())) || list.find((i) => !i.totp) || list[0];
  const key = crypto.randomUUID(), page = new URL(url);
  await session.set({ [`save:${key}`]: { kind: 'otp', a: item.a, id: item.id, uri, origin: page.origin, domain: bw.baseDomain(page.hostname), tabId, expires: Date.now() + 300e3 } });
  if (version !== stateVersion) return session.remove(`save:${key}`).then(() => null);
  await offerBar(tabId, key, 'code');
  return true;
}

// --- messages from inpage.js / bridge.js -----------------------------------------------

// WebAuthn says to ignore unknown transports and descriptors of an unknown type (popup.js ids() skips those).
const validDescriptor = (d) => d && typeof d === 'object' && typeof d.id === 'string' && d.id.length > 0 && d.id.length < 1000
  && (d.type === undefined || (typeof d.type === 'string' && d.type.length <= 32))
  && (d.transports === undefined || (Array.isArray(d.transports) && d.transports.length <= 8
    && d.transports.every((t) => typeof t === 'string' && t.length <= 32)));
const supportedPasskeyOptions = (kind, o) => {
  // Every passkey here is a user-verified platform discoverable key, so timeout, userVerification and residentKey
  // are always satisfiable and unknown extensions are ignored, as WebAuthn allows. Requests for a security key,
  // enterprise attestation or WebAuthn PRF go straight to the browser.
  if (o.authenticatorSelection?.authenticatorAttachment === 'cross-platform' || o.attestation === 'enterprise' || o.extensions?.prf) return false;
  return kind === 'get' || kind === 'create';
};
const validPasskeyOptions = (kind, o) => {
  if (!o || typeof o !== 'object' || typeof o.challenge !== 'string' || !o.challenge.length || o.challenge.length > 16384) return false; // Google sends ~1.7k chars
  if (!supportedPasskeyOptions(kind, o)) return false;
  if (kind === 'create') return o.rp && typeof o.rp === 'object' && typeof o.rp.name === 'string' && o.rp.name.length < 1000
    && (o.rp.id === undefined || (typeof o.rp.id === 'string' && o.rp.id.length > 0 && o.rp.id.length <= 253))
    && o.user && typeof o.user === 'object' && typeof o.user.id === 'string' && o.user.id.length > 0 && o.user.id.length <= 128
    && typeof o.user.name === 'string' && o.user.name.length <= 256
    && (o.user.displayName === undefined || (typeof o.user.displayName === 'string' && o.user.displayName.length <= 256))
    // an empty list means ES256 and RS256; params of an unknown type are ignored
    && Array.isArray(o.pubKeyCredParams) && o.pubKeyCredParams.length <= 32
    && o.pubKeyCredParams.every((p) => p && typeof p === 'object' && Number.isInteger(p.alg) && (p.type === undefined || (typeof p.type === 'string' && p.type.length <= 32)))
    && (!o.pubKeyCredParams.length || o.pubKeyCredParams.some((p) => p.alg === -7 && (p.type ?? 'public-key') === 'public-key'))
    && (!o.excludeCredentials || (Array.isArray(o.excludeCredentials) && o.excludeCredentials.length <= 64 && o.excludeCredentials.every(validDescriptor)));
  return kind === 'get' && (o.rpId === undefined || (typeof o.rpId === 'string' && o.rpId.length > 0 && o.rpId.length <= 253))
    && (!o.allowCredentials || (Array.isArray(o.allowCredentials) && o.allowCredentials.length <= 64 && o.allowCredentials.every(validDescriptor)));
};
const cleanDescriptors = (list) => (Array.isArray(list) ? list.map((d) => ({ id: d.id, ...(d.type !== undefined && { type: d.type }),
  ...(Array.isArray(d.transports) && { transports: d.transports }) })) : undefined);
const cleanPasskeyOptions = (kind, o) => {
  const extensions = o.extensions?.credProps ? { credProps: true } : undefined;
  const timeout = Number.isFinite(Number(o.timeout)) ? Number(o.timeout) : undefined;
  const out = kind === 'create'
    ? {
      challenge: o.challenge, ...(timeout !== undefined && { timeout }),
      rp: { name: o.rp.name, ...(o.rp.id !== undefined && { id: o.rp.id }) },
      user: { id: o.user.id, name: o.user.name, ...(o.user.displayName !== undefined && { displayName: o.user.displayName }) },
      pubKeyCredParams: o.pubKeyCredParams.map((p) => ({ alg: p.alg, ...(p.type !== undefined && { type: p.type }) })),
      ...(o.excludeCredentials && { excludeCredentials: cleanDescriptors(o.excludeCredentials) }),
      ...(extensions && { extensions }),
    }
    : {
      challenge: o.challenge, ...(timeout !== undefined && { timeout }),
      ...(o.rpId !== undefined && { rpId: o.rpId }),
      ...(o.allowCredentials && { allowCredentials: cleanDescriptors(o.allowCredentials) }),
      ...(extensions && { extensions }),
    };
  return JSON.stringify(out).length <= 32768 ? out : null;
};

// Two-step login with a security key. The popup keeps the half-done login in session storage (`twostep`, memory only,
// trusted contexts only) and asks for this. The key is registered for the vault server's address, so the prompt runs
// in a small window on the server itself (its /alive page), in Ward's isolated world; the page gets nothing back.
// The result goes into `twostep` and the popup reopens to finish the login.
let twoStepBusy = false;
async function twoStepKey() {
  if (twoStepBusy) return;
  twoStepBusy = true;
  let win;
  const put = async (patch) => {
    const { twostep: now } = await session.get('twostep');
    if (now) await session.set({ twostep: { ...now, ...patch } });
  };
  try {
    const { twostep: p } = await session.get('twostep');
    const options = p?.providers?.find((x) => x.id === 7)?.data;
    if (!p || !(p.expires > Date.now()) || !options || typeof p.server !== 'string') return;
    const server = new URL(p.server);
    if (server.protocol !== 'https:' && !/^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(server.hostname)) return;
    win = await wardWindow({ url: `${p.server}/alive`, type: 'popup', width: 460, height: 300, focused: true });
    const tabId = win.tabs?.[0]?.id;
    for (let i = 0; ; i++) { // wait for the page; it must still be on the server (no redirect elsewhere)
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete' && t.url) {
        if (new URL(t.url).origin !== server.origin) throw new Error('The server page went elsewhere; try again.');
        break;
      }
      if (i > 150) throw new Error('The server page did not load.');
      await new Promise((r) => setTimeout(r, 100));
    }
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: securityKeyPrompt, args: [options, server.host] });
    const out = res?.result || {};
    await put(typeof out.ok === 'string' ? { assertion: out.ok, keyError: null } : { keyError: String(out.error || 'The security key prompt failed.') });
  } catch (e) {
    await put({ keyError: /No tab|removed|closed/i.test(e?.message) ? 'The security key window was closed.' : e?.message || String(e) });
  } finally {
    twoStepBusy = false;
    if (win) await chrome.windows.remove(win.id).catch(() => {});
    chrome.action.openPopup().catch(() => {}); // back to the popup, which finishes the login (or shows the error)
  }
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const fromExt = () => sender?.id === chrome.runtime.id && String(sender.url || '').startsWith(chrome.runtime.getURL(''));
  const senderOrigin = (() => {
    if (!sender?.tab || !Number.isInteger(sender.tab.id) || typeof sender.origin !== 'string' || typeof sender.url !== 'string') return false;
    try { return new URL(sender.url).origin === sender.origin; } catch { return false; }
  })();
  const job = m?.bwliteReq
    ? requestId(m.bwliteReq) && (m.kind === 'create' || m.kind === 'get') && validPasskeyOptions(m.kind, m.options)
      && senderOrigin
      ? (m.conditional === true && m.kind === 'get' ? hold(m, sender) : passkey(m, sender)).catch(() => ({ bwliteRes: m.bwliteReq, fallback: true }))
      : Promise.resolve({ bwliteRes: m.bwliteReq, fallback: true })
    : m?.bwliteMenu === true && sender.tab && http(sender.url) ? menu(sender, m.pk === true && senderOrigin, m.site)
    : typeof m?.wardPasskey === 'string' && m.wardPasskey.length < 300 && senderOrigin ? pickHeld(m.wardPasskey, sender)
    : requestId(m?.wardPill) && typeof m.pick === 'string' && m.pick.length < 300 && senderOrigin ? pickPill(m.wardPill, m.pick, sender)
    : requestId(m?.wardCondEnd) && senderOrigin ? heldFor(sender, m.wardCondEnd).then((r) => r && session.remove(`cpk:${sender.tab.id}`)).then(() => null)
    : m?.wardUnlock === true && sender.tab && http(sender.url) ? openUnlock(sender)
    : m?.wardReturn && fromExt() ? returnToPage(m.wardReturn)
    : Number.isInteger(m?.wardReopenPopup) && fromExt() ? reopenPopup(m.wardReopenPopup, sender.tab?.windowId)
    : m?.wardPeekStatus === true && fromExt() ? peekStatus()
    : m?.wardPeekMatches === true && fromExt() ? peekMatches(m.url)
    : m?.wardPeekFill === true && fromExt() ? peekFill(m.k, m.url)
    : typeof m?.bwliteFillKey === 'string' && m.bwliteFillKey.length < 200 && sender.tab && http(sender.url) ? fillFromMenu(m.bwliteFillKey, sender, m.site)
    : m?.wardFormMenu === true && sender.tab ? formMenu(sender)
    : typeof m?.wardFormFill === 'string' && m.wardFormFill.length < 200 && sender.tab ? fillFormFromMenu(m.wardFormFill, sender)
    : m?.bwliteSubmit && sender.tab ? submitted(sender.tab.id, sender.url, m.bwliteSubmit, sender.tab.url).then(() => null)
    : typeof m?.wardPasteArm === 'string' && m.wardPasteArm.length < 200 && sender.id === chrome.runtime.id && !sender.tab
      ? armPaste(m.wardPasteArm, m.url).then((armed) => ({ armed }))
    : m?.wardPaste === true && sender.tab && https(sender.tab.url) ? pasted(sender.tab.url).then(() => null)
    : m?.wardClipboardClear === true && sender.id === chrome.runtime.id && !sender.tab ? scheduleClipboardClear().then(() => null)
    : m?.wardTwoStepKey === true && fromExt() // Ward's own pages only
      ? twoStepKey().then(() => null)
    : m?.wardQrSpot === true && sender.tab ? qrSpot(sender)
    : m?.wardSignIn === true && sender.tab && http(sender.url) ? signInFrame(sender)
    : m?.wardWatch === true && sender.tab ? watchFrame(sender)
    : m?.wardOtpCode === true && sender.tab && Number.isInteger(sender.tab.id) && typeof sender.url === 'string' ? otpCode(sender)
    : m?.wardDraft && sender.tab ? draftFrom(sender, m.wardDraft).then(() => null)
    : typeof m?.bwliteSaveOpen === 'string' ? openSave(m.bwliteSaveOpen, sender)
    : typeof m?.wardSaveNow === 'string' ? saveNow(m.wardSaveNow, sender)
    : m?.bwliteUsed && sender.id === chrome.runtime.id && !sender.tab && accountId(m.bwliteUsed.a)
      && typeof m.bwliteUsed.id === 'string' && m.bwliteUsed.id.length < 200 ? markUsed(m.bwliteUsed)
    : null;
  if (!job) return;
  job.then(reply, () => reply(null));
  return true;
});

// The menu sees usernames and names only; the password goes out on a click, to the frame whose URL matches.
// pk: Ward holds the page's passkey autofill request: its passkeys come first (their logins aren't listed again) and
// a last `device` row hands the request to the browser.
// Only the top frame or a same-site iframe may open the login menu or fill from it (no bank iframe inside evil.com).
const sameSiteTop = (sender) => {
  if (!http(sender.url)) return false;
  const top = sender.tab?.url;
  if (!top) return !sender.frameId;
  if (!http(top)) return false;
  if (sender.frameId === 0) return true;
  try { return bw.baseDomain(new URL(top).hostname) === bw.baseDomain(new URL(sender.url).hostname); } catch { return false; }
};
async function menu(sender, pk, site) {
  if (!sameSiteTop(sender)) return [];
  const v = await vault(), url = cardUrl(v, sender, site) || sender.url;
  const label = (a) => (v.accounts.length > 1 ? v.accounts.find((x) => x.id === a)?.label : undefined);
  const held = pk && await heldFor(sender);
  if (!v.menuLogins || blockedAt(v, sender.url, sender.tab.url)) { // Settings > Autofill: no menu here; the browser takes a held request
    if (held) release(held, sender.tab.id).catch(() => {});
    return [];
  }
  const rows = (held && v.passkeyMenu ? heldKeys(v, held) : []).slice(0, 4).map(({ i, p, n }) =>
    ({ k: `${i.a}:${i.id}:${n}`, pk: true, username: p.userName || i.username, name: i.name, vault: label(i.a) }));
  const listed = new Set(rows.map((r) => r.k.slice(0, r.k.lastIndexOf(':'))));
  const out = rows.concat(forSite(v, url).filter((i) => !i.reprompt && !listed.has(`${i.a}:${i.id}`)).slice(0, 8 - rows.length).map((i) => ({
    k: `${i.a}:${i.id}`, username: i.username, name: i.name, vault: label(i.a),
  })));
  // nothing to show (locked meanwhile, setting off): the browser takes the request; its list shows on the next click
  if (held && (!v.passkeyMenu || !out.length)) release(held, sender.tab.id).catch(() => {});
  else if (held) out.push({ k: 'device', device: true });
  // Ward: nothing to fill because a vault is locked (or none is set up): one row that opens Ward instead
  if (!out.length && v.open < v.accounts.length) out.push({ k: 'locked', locked: true });
  if (!v.accounts.length) out.push({ k: 'locked', locked: true, signin: true });
  return out;
}

// Ward: the menu's locked row, Unlock Ward… in the right-click menu, the shortcut on a locked vault. The toolbar popup
// unlocks; where it can't open, the popup in a small window. Either asks for Touch ID as it opens (popup.js start()).
async function openUnlock(sender) {
  const v = await vault();
  if (v.accounts.length && v.open === v.accounts.length) return null;
  const { id, url, windowId } = sender.tab;
  const page = { frameId: sender.frameId || 0, url: sender.url || url }; // the frame with the field
  if (Number.isInteger(id) && http(url)) await session.set({ unlockTab: { id, url, windowId, at: Date.now(), page } }); // where to go back to
  try {
    await chrome.action.openPopup({ windowId });
  } catch {
    await wardWindow({ url: 'popup.html', type: 'popup', width: 380, height: 560, focused: true }, windowId);
  }
  return null;
}
// The unlock was for a page (popup.js backToPage): back to its tab, where menu.js shows the logins under the field that had
// the locked row. menu.js answers what that row was for and its sign-in card's site; nothing is filled. Null (the window
// stays, with the list) when the tab closed or went elsewhere, or that menu would be empty.
async function returnToPage({ id, url, page }) {
  const tab = Number.isInteger(id) && await chrome.tabs.get(id).catch(() => null);
  if (!tab || tab.url !== url || !http(url) || !Number.isInteger(page?.frameId) || !http(page.url)) return null;
  const v = await vault(), [what, site] = await chrome.tabs.sendMessage(id, { wardUnlocked: true }, { frameId: page.frameId }).catch(() => null) || [];
  const at = cardUrl(v, { ...page, origin: originOf(page.url) }, site) || page.url; // what menu() will match
  const rows = what === 'cards' ? formItems(v, 3) : what === 'addresses' ? formItems(v, 4) : what ? forSite(v, at).filter((i) => !i.reprompt) : [];
  if (!rows.length) return null;
  openAccounts().then((as) => as.forEach((a) => syncQuietly(a.id))); // as the list does when it opens: only a stale vault
  if (!tab.active) await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return { back: true };
}
// Touch ID in the toolbar popup (popup.js touchHere): the port drops with its prompt pending when the popup closed under
// it. Then the prompt moves to a window, and `touchPopup` sends this browser version straight there from now on. Not when
// the user closed the popup: a prompt already came and went in this browser (works), Esc (the popup says it is done), a
// press on the page behind it, or a prompt that had been up for a while (the system takes the focus within a moment).
const pressed = (tabId, func) => (Number.isInteger(tabId) ? chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func })
  .then((r) => r.some((x) => x.result === true), () => false) : Promise.resolve(false));
chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== 'ward-touch' || port.sender?.id !== chrome.runtime.id || port.sender.tab) return; // the toolbar popup only
  let ask = null;
  port.onMessage.addListener((m) => {
    ask = m?.done ? null : { ...m, at: Date.now() };
    if (ask && !ask.works) pressed(ask.tab?.id, () => {
      globalThis.wardPressed = false;
      addEventListener('pointerdown', (e) => { if (e.isTrusted) globalThis.wardPressed = true; }, { capture: true, once: true });
    });
  });
  port.onDisconnect.addListener(async () => {
    if (!ask || ask.works || Date.now() - ask.at > 5e3) return;
    await new Promise((r) => setTimeout(r, 150)); // the press that closed the popup reaches the page about now
    if (await pressed(ask.tab?.id, () => globalThis.wardPressed)) return;
    await local.set({ touchPopup: { v: String(ask.v), works: false } });
    if (ask.tab) await session.set({ unlockTab: { ...ask.tab, at: Date.now() } });
    await wardWindow({ url: 'popup.html#touch=unlock', type: 'popup', width: 420, height: 330, focused: true }, ask.tab?.windowId);
  });
});
// The toolbar popup, for Ward's window `from`: that one closes once it is there, else gets the focus back and stays.
async function reopenPopup(windowId, from) {
  const focus = (id) => chrome.windows.update(id, { focused: true });
  try {
    await focus(windowId);
    await new Promise((r) => setTimeout(r, 80)); // the popup needs its window in front
    await chrome.action.openPopup({ windowId });
    return { opened: true };
  } catch {
    if (from) await focus(from).catch(() => {});
    return null;
  }
}

// Ward: its windows open at the top right of the browser window, under the toolbar icon, not at the screen's corner.
// Chrome refuses bounds that are mostly off screen (a window across two displays): then it places the window itself.
async function wardWindow(o, windowId) {
  let w = null;
  try { w = await (windowId ? chrome.windows.get(windowId) : chrome.windows.getLastFocused()); } catch {}
  if (w && Number.isFinite(w.left) && w.state !== 'minimized') {
    try { return await chrome.windows.create({ ...o, left: Math.max(w.left, w.left + w.width - o.width - 16), top: w.top + 72 }); } catch {}
  }
  return chrome.windows.create(o);
}

async function fillFromMenu(k, sender, site) {
  const v = await vault();
  const version = stateVersion, card = cardUrl(v, sender, site);
  const item = v.items.find((i) => `${i.a}:${i.id}` === k);
  if (!item || item.reprompt || version !== stateVersion || !sameSiteTop(sender) || blockedAt(v, sender.url, sender.tab.url) || !bw.matches(item, card || sender.url, v.equiv.get(item.a))) return null;
  if (!await markUsed(item, version)) return null;
  const beforeCode = await session.get(`${item.a}:key`);
  if (!beforeCode[`${item.a}:key`]) return null;
  const code = await fillCode(v, item);
  const afterCode = await session.get(`${item.a}:key`);
  if (afterCode[`${item.a}:key`] !== beforeCode[`${item.a}:key`]) return null;
  if (code) await scheduleClipboardClear(); // the page puts the one-time code on the clipboard
  if (!card && item.totp && otpNextAt(v, sender.tab.url, sender.url)) armOtp(sender.tab.id, item, v.equiv.get(item.a)).catch(() => {}); // the page fills next
  return { username: item.username, password: item.password, code, submit: signInAt(v, sender.tab.url, sender.url), ...(card && { site }) };
}

// --- extension-internal peek bridge (Ward's own origin only; never exposes secrets) -------------------------
const peekState = (v) => (!v.accounts.length ? 'signedOut' : v.open > 0 ? 'unlocked' : 'locked');
async function peekTab(url) {
  const want = http(url) ? url : null;
  const focused = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])).filter((t) => Number.isInteger(t?.id) && http(t.url));
  if (want) {
    const hit = focused.find((t) => t.url === want);
    if (hit) return hit;
    const all = (await chrome.tabs.query({}).catch(() => [])).filter((t) => Number.isInteger(t?.id) && http(t.url));
    return all.find((t) => t.active && t.url === want) || all.find((t) => t.url === want) || focused[0] || all.find((t) => t.active) || null;
  }
  if (focused[0]) return focused[0];
  return (await chrome.tabs.query({ active: true }).catch(() => [])).find((t) => Number.isInteger(t?.id) && http(t.url)) || null;
}
async function peekStatus() {
  const v = await vault();
  return { ok: true, state: peekState(v), accountCount: v.accounts.length, openCount: v.open };
}
async function peekMatches(url) {
  const v = await vault(), state = peekState(v);
  const targetUrl = http(url) ? url : (await peekTab())?.url || '';
  let host = '';
  try { host = targetUrl ? new URL(targetUrl).hostname : ''; } catch {}
  if (state !== 'unlocked' || !targetUrl || blockedAt(v, targetUrl)) return { ok: true, state, url: targetUrl, host, matches: [] };
  const label = (a) => (v.accounts.length > 1 ? v.accounts.find((x) => x.id === a)?.label : undefined);
  const matches = forSite(v, targetUrl).filter((i) => !i.reprompt).slice(0, 20).map((i) => {
    const vaultName = label(i.a);
    return { k: `${i.a}:${i.id}`, name: i.name || '', username: i.username || '', ...(vaultName ? { vault: vaultName } : {}), hasTotp: !!i.totp };
  });
  return { ok: true, state, url: targetUrl, host, matches };
}
async function peekFill(k, url) {
  if (typeof k !== 'string' || !k || k.length >= 200) return { ok: false, filled: false, error: 'Invalid item key' };
  const v = await vault(), version = stateVersion;
  if (!v.accounts.length) return { ok: false, filled: false, error: 'Ward is signed out' };
  if (!v.open) return { ok: false, filled: false, error: 'Ward is locked' };
  const tab = await peekTab(url);
  if (!tab) return { ok: false, filled: false, error: 'No matching tab' };
  const item = v.items.find((i) => `${i.a}:${i.id}` === k);
  if (!item) return { ok: false, filled: false, error: 'Login not found' };
  if (item.reprompt) return { ok: false, filled: false, error: 'Master password re-prompt required' };
  if (blockedAt(v, tab.url)) return { ok: false, filled: false, error: 'Site is blocked' };
  if (!bw.matches(item, tab.url, v.equiv.get(item.a))) return { ok: false, filled: false, error: 'Login does not match tab URL' };
  if (version !== stateVersion) return { ok: false, filled: false, error: 'Vault state changed' };
  const code = await fillCode(v, item);
  const filled = await fillTab(tab.id, item, v.equiv.get(item.a), code, async () => version === stateVersion, null, otpNextAt(v, tab.url), (href) => signInAt(v, tab.url, href));
  if (!filled || version !== stateVersion) return { ok: false, filled: false, error: version !== stateVersion ? 'Vault state changed' : 'No fillable login form found' };
  await markUsed(item, version);
  if (code) scheduleClipboardClear();
  return { ok: true, filled: true };
}

// --- the one-time code on the next page (Ward): see armOtp in autofill.js and otp.js --------------------------
const otpNextAt = (v, ...urls) => v.fillTotpNext && !blockedAt(v, ...urls);
// Sign in after a fill the user picked (Settings > Autofill), unless the page or the frame is on a "not here" site.
const signInAt = (v, ...urls) => v.signInAfterFill && !urls.some((u) => u && bw.siteBlocked(v.noSignInSites, u));
// The fill's record for this tab, its login (still this frame's site, still with a TOTP) and the vault state, or null.
async function otpFor(tabId, url, tabUrl) {
  const key = `otpNext:${tabId}`, { [key]: r } = await session.get(key);
  if (!r || !(Date.now() - r.at < OTP_NEXT_MS)) return null;
  const v = await vault();
  const item = v.items.find((i) => i.a === r.a && i.id === r.id);
  const eq = item && v.equiv.get(item.a);
  if (!item?.totp || item.reprompt || !otpNextAt(v, url, tabUrl) || !http(url) || !http(tabUrl)
    || !bw.matches(item, url, eq) || !bw.matches(item, tabUrl, eq)) return null;
  return { r, v, item };
}
async function otpCode(sender) {
  const version = stateVersion;
  const found = await otpFor(sender.tab.id, sender.url, sender.tab.url);
  if (!found || version !== stateVersion) return null;
  const keyName = `${found.item.a}:key`, before = (await session.get(keyName))[keyName];
  if (!before) return null;
  await session.remove(`otpNext:${sender.tab.id}`); // once
  const code = (await bw.totp(found.item.totp).catch(() => null))?.code;
  const after = (await session.get(keyName))[keyName];
  return code && version === stateVersion && after === before ? { code } : null;
}

// Ward: the menu under a card or address field. inpage.js asks after a click in a field that looks like one; the
// frame's own formfill.js (injected here) says which kind it is, so the classifier isn't loaded on every page. Rows
// carry names and a detail line only (a card's brand and last four digits); the values go out on a click, through
// fillFormTab, to the frames formFrameAllowed lets that kind fill.
const frameOf = (sender) => (sender.documentId ? { tabId: sender.tab.id, documentIds: [sender.documentId] } : { tabId: sender.tab.id, frameIds: [sender.frameId] });
// the save bar (savebar.js) goes in only to offer a save
const offerBar = (tabId, key, what, login = {}) => chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['savebar.js'] })
  .then(() => chrome.tabs.sendMessage(tabId, { bwliteBar: key, what, ...login }, { frameId: 0 })).catch(() => session.remove(`save:${key}`));
const signInFrame = (sender) => chrome.scripting.executeScript({ target: frameOf(sender), files: ['signin.js'] }).then(() => null, () => null);
async function formMenu(sender) {
  const top = sender.tab.url;
  if (!https(sender.url) || !https(top)) return [];
  const v = await vault();
  if (!v.menuForms || blockedAt(v, sender.url, top)) return []; // Settings > Autofill: no menu under card and address fields here
  const allowed = (kind) => formFrameAllowed(kind, top, sender.url);
  if (!allowed('card') && !allowed('identity')) return [];
  let kind;
  try {
    const ask = () => chrome.scripting.executeScript({ target: frameOf(sender), func: () => (globalThis.wardFieldKind ? wardFieldKind() || '' : null) });
    kind = (await ask())?.[0]?.result;
    if (kind === null) { // first time in this frame
      await chrome.scripting.executeScript({ target: frameOf(sender), files: ['formfill.js'] });
      kind = (await ask())?.[0]?.result;
    }
  } catch { return []; }
  if ((kind !== 'card' && kind !== 'identity') || !allowed(kind)) return [];
  if (kind === 'card' && cardTabs.get(sender.tab.id) !== originOf(top)) {
    cardTabs.set(sender.tab.id, originOf(top));
    if (sender.tab.active) refreshMenu(); // the right-click menu lists cards on this tab from now on
  }
  const label = (a) => (v.accounts.length > 1 ? v.accounts.find((x) => x.id === a)?.label : undefined);
  const out = formItems(v, kind === 'card' ? 3 : 4).slice(0, 5).map((i) => ({ k: `${i.a}:${i.id}`, form: kind, name: i.name || '(no name)', detail: formDetail(i), vault: label(i.a) }));
  const what = kind === 'card' ? 'cards' : 'addresses';
  if (!out.length && v.open < v.accounts.length) out.push({ k: 'locked', locked: true, what });
  if (!v.accounts.length) out.push({ k: 'locked', locked: true, signin: true, what });
  return out;
}
async function fillFormFromMenu(k, sender) {
  if (!https(sender.url) || !https(sender.tab.url)) return 0;
  const v = await vault();
  const version = stateVersion;
  const item = v.items.find((i) => `${i.a}:${i.id}` === k && (i.type === 3 || i.type === 4) && !i.reprompt);
  if (!item || blockedAt(v, sender.url, sender.tab.url) || !formFrameAllowed(item.type === 3 ? 'card' : 'identity', sender.tab.url, sender.url)) return 0;
  const keyName = `${item.a}:key`, before = (await session.get(keyName))[keyName];
  if (!before) return 0;
  const guard = async () => version === stateVersion && (await session.get(keyName))[keyName] === before;
  const n = await fillFormTab(sender.tab.id, item, guard).catch(() => 0);
  if (n && version === stateVersion) await markUsed(item, version);
  return n;
}
chrome.tabs.onRemoved.addListener((tabId) => cardTabs.delete(tabId));

// --- passkeys: check the request and open a Ward window for it; that window (popup.js passkeyView) answers the
// page directly. The origin comes from Chrome (sender.origin), never from the page.

// The request's relying party if this page may use it, else null. useful(rpId) is asked before any network fetch.
async function relyingParty(kind, o, origin, useful) {
  let page;
  try { page = new URL(origin); } catch { return null; }
  const host = page.hostname.toLowerCase();
  const requested = (kind === 'create' ? o.rp?.id : o.rpId) || host;
  if (typeof requested !== 'string' || !requested || /[\s\/?#@:]/.test(requested)) return null;
  let rpId;
  try { rpId = new URL(`https://${requested}`).hostname.toLowerCase().replace(/\.$/, ''); } catch { return null; }
  // rpId must be the page's host, a registrable-domain suffix or a related origin, never a public suffix.
  if (page.origin !== origin || !https(origin)
    || (bw.isPublicSuffix(rpId) && !(host === 'localhost' && rpId === 'localhost'))) return null;
  // Ward: check the vault first, so a page can't make Ward fetch arbitrary hosts' .well-known/webauthn for nothing
  if (!(await useful(rpId))) return null;
  if (!(host === rpId || host.endsWith(`.${rpId}`)) && !(await relatedOrigins(rpId, origin))) return null;
  return rpId;
}

async function passkey({ bwliteReq, kind, options: raw }, { origin, tab, documentId, frameId }) {
  const fallback = { bwliteRes: bwliteReq, fallback: true };
  const o = cleanPasskeyOptions(kind, raw);
  if (!o) return fallback;
  const version = stateVersion;
  if (blockedAt(await vault(), origin)) return fallback; // a blocked site: the browser handles its passkeys
  const rpId = await relyingParty(kind, o, origin, (rp) => mayAnswer(kind, rp));
  if (!rpId || version !== stateVersion) return fallback;
  const key = crypto.randomUUID();
  // One window per tab; the lock makes check-and-set atomic against a page firing many requests at once. The window
  // closes itself at `expires` (page.js uses the same clamp plus slack), so a stale record frees the tab.
  // A sign-in an open vault has a passkey for shows Ward's pill in the page (pill.js); anything else, or a page where
  // the pill can't show, gets the window.
  const v = await vault();
  // only the top frame: the pill's pick is accepted from frame 0 alone, so a child frame's request gets the window
  const keys = kind === 'get' && documentId && frameId === 0 ? pillRows(v, { rpId, options: o }) : [];
  const record = { id: bwliteReq, kind, options: o, origin, rpId, tabId: tab.id, documentId, ...(keys.length && { pill: true }),
    expires: Date.now() + Math.min(Math.max(Number(o.timeout) || 300e3, 60e3), 600e3) };
  const busy = await withStateLock(async () => {
    const all = Object.entries(await session.get(null));
    // a newer request replaces the tab's pill (a page the tab left, or the site asking again); the window stays one per tab
    const gone = all.filter(([k, r]) => k.startsWith('pk:') && r?.tabId === tab.id && r.pill);
    if (all.some(([k, r]) => k.startsWith('pk:') && r?.tabId === tab.id && !r.pill && r.expires > Date.now())) return true;
    await session.remove(gone.map(([k]) => k));
    await session.set({ [`pk:${key}`]: record });
    for (const [, r] of gone) {
      chrome.tabs.sendMessage(tab.id, { bwliteRes: r.id, error: { name: 'NotAllowedError', message: 'Replaced by a newer request' } },
        { documentId: r.documentId }).catch(() => {});
    }
  });
  if (busy) return { bwliteRes: bwliteReq, error: { name: 'NotAllowedError', message: 'A passkey request is already pending' } };
  if (version !== stateVersion) return session.remove(`pk:${key}`).then(() => fallback);
  if (keys.length) {
    if (await showPill(record, key, keys, v)) return null;
    const still = await withStateLock(async () => {
      if ((await session.get(`pk:${key}`))[`pk:${key}`]?.id !== record.id) return false;
      await session.set({ [`pk:${key}`]: { ...record, pill: false } });
      return true;
    });
    if (!still) return null; // replaced by a newer request meanwhile, which answered this one
  }
  try {
    await pkWindow(key, tab.windowId);
  } catch (e) {
    await session.remove(`pk:${key}`);
    throw e;
  }
  return null;
}
const pkWindow = (key, windowId) => wardWindow({ url: `popup.html#pk=${key}`, type: 'popup', width: 410, height: 320 }, windowId);

// --- the passkey pill (pill.js): Ward's first answer to a passkey sign-in. Its rows carry names and usernames only;
// a genuine click on one signs here, as a passkey row in the menu does (user verification: an unlocked vault plus that
// click). "device" (× or Esc) hands the request to the browser; "window" (the page tampered with the pill, or the
// passkey is gone) moves it to Ward's passkey window. The record is the window's, so either can answer it, once.
const pillRows = (v, r) => heldKeys(v, r).slice(0, 6);
async function showPill(r, key, keys, v) {
  const label = (a) => (v.accounts.length > 1 ? v.accounts.find((x) => x.id === a)?.label : undefined);
  const rows = keys.map(({ i, p, c }) => ({ k: `${i.a}:${i.id}:${c}`, name: i.name, username: p.userName || i.username, vault: label(i.a) }));
  const target = { tabId: r.tabId, documentIds: [r.documentId] };
  try {
    await chrome.scripting.executeScript({ target, files: ['pill.js'] });
    const [res] = await chrome.scripting.executeScript({ target, func: (d) => globalThis.wardPill?.(d) === true,
      args: [{ key, site: r.rpId, expires: r.expires - Date.now(), rows }] });
    return res?.result === true;
  } catch { return false; } // a page Ward can't script (the Web Store, a PDF viewer), or a browser without documentIds
}
async function pickPill(key, pick, sender) {
  const name = `pk:${key}`, r = (await session.get(name))[name];
  if (!r?.pill || r.tabId !== sender.tab.id || sender.frameId !== 0 || r.documentId !== sender.documentId || r.origin !== sender.origin
    || !(r.expires > Date.now())) return null;
  // answers the page once: whoever takes the record first (this pill or the window it handed over to) sends the answer
  const answer = async (res) => {
    const mine = await withStateLock(async () => {
      if ((await session.get(name))[name]?.id !== r.id) return false;
      await session.remove(name);
      return true;
    });
    if (mine) await chrome.tabs.sendMessage(r.tabId, { bwliteRes: r.id, ...res }, { documentId: r.documentId }).catch(() => {});
    return mine;
  };
  const toWindow = async () => {
    // only while the record is still this request's: a newer request may have replaced it (passkey()), and writing it back
    // would leave a stale window record that blocks the tab's next request
    const still = await withStateLock(async () => {
      if ((await session.get(name))[name]?.id !== r.id) return false;
      await session.set({ [name]: { ...r, pill: false } });
      return true;
    });
    if (!still) return null;
    await pkWindow(key, sender.tab.windowId).catch(() => answer({ fallback: true }));
    return null;
  };
  if (pick === 'device') return answer({ fallback: true });
  if (pick === 'window') return toWindow();
  const version = stateVersion;
  const v = await vault();
  const hit = pillRows(v, r).find(({ i, c }) => `${i.a}:${i.id}:${c}` === pick); // by credential id: a sync that reorders passkeys can't change which one signs
  if (!hit) return toWindow(); // locked or synced meanwhile: the window unlocks or shows what is there now
  const keyName = `${hit.i.a}:key`, before = (await session.get(keyName))[keyName];
  if (!before) return toWindow();
  const result = await bw.passkeyGet(hit.p, r.options, r.origin);
  if ((await session.get(keyName))[keyName] !== before || version !== stateVersion || !await markUsed(hit.i, version)) return toWindow();
  return answer({ result });
}

// e.g. www.facebook.com signing in with rpId accounts.meta.com, allowed by https://accounts.meta.com/.well-known/webauthn
async function relatedOrigins(rpId, origin) {
  if (/^[\d.]+$|[:[\]]/.test(rpId) || bw.isLocalHost(rpId)) return false; // Ward: public domains only, never IPs or LAN names
  try {
    const r = await fetch(`https://${rpId}/.well-known/webauthn`, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
    return r.ok && bw.relatedOrigin(await r.json(), origin);
  } catch { return false; }
}

// --- passkey autofill (mediation: conditional, page.js). Ward holds the request (one per tab) when its menu would
// show on the page (an open vault has a passkey or a login for it), so the browser's list never covers Ward's menu.
// The menu lists the passkeys and a genuine click signs here, like Fill for a password; "Use device or security key"
// there hands the request to the browser. User verification is as in the passkey window: an unlocked vault plus that
// click. Otherwise the browser keeps the request.
async function hold({ bwliteReq: id, options: raw }, { origin, url, tab, documentId, frameId }) {
  const fallback = { bwliteRes: id, fallback: true };
  const o = cleanPasskeyOptions('get', raw);
  if (!o || frameId !== 0) return fallback;
  const version = stateVersion;
  const rpId = await relyingParty('get', o, origin, async (rp) => {
    const v = await vault();
    // only while the menu under sign-in fields can show the passkeys (Settings > Autofill, Passkeys; not blocked)
    return v.passkeyMenu && v.menuLogins && !blockedAt(v, url) && (heldKeys(v, { rpId: rp, options: o }).length > 0 || forSite(v, url).some((i) => !i.reprompt));
  });
  if (!rpId || version !== stateVersion) return fallback;
  await session.set({ [`cpk:${tab.id}`]: { id, options: o, origin, rpId, documentId } });
  return { bwliteRes: id, hold: true };
}
// The held request if it is this sender's (top frame, same document and origin) and, given id, has that id.
async function heldFor(sender, id) {
  const key = `cpk:${sender.tab?.id}`;
  const r = (await session.get(key))[key];
  return r && sender.frameId === 0 && r.documentId === sender.documentId && r.origin === sender.origin
    && (id === undefined || r.id === id) ? r : null;
}
// Open vaults' passkeys for the request, most recently used first; n: index in its login, c: the credential id.
function heldKeys(v, { rpId, options: o }) {
  const allow = new Set((o.allowCredentials || []).filter((c) => (c.type ?? 'public-key') === 'public-key').map((c) => c.id));
  const id = (p) => { try { return bw.b64u(bw.credIdBytes(p.credentialId)); } catch { return null; } };
  return v.items.flatMap((i) => (i.reprompt ? [] : (i.passkeys || []).map((p, n) => ({ i, p, n, c: id(p) }))))
    .filter(({ p }) => typeof p?.rpId === 'string' && p.rpId.toLowerCase() === rpId && typeof p.keyValue === 'string'
      && id(p) && (!o.allowCredentials?.length || allow.has(id(p))))
    .sort((x, y) => (v.used[`${y.i.a}:${y.i.id}`] || 0) - (v.used[`${x.i.a}:${x.i.id}`] || 0));
}
// Answers the held request: a credential, `device` (the browser's prompt) or back to the browser.
async function release(r, tabId, res = { fallback: true }) {
  await session.remove(`cpk:${tabId}`);
  await chrome.tabs.sendMessage(tabId, { bwliteRes: r.id, ...res }, r.documentId ? { documentId: r.documentId } : { frameId: 0 }).catch(() => {});
}
async function pickHeld(k, sender) {
  const r = await heldFor(sender);
  if (!r) return null;
  if (k === 'device') return release(r, sender.tab.id, { fallback: true, device: true }).then(() => true);
  const version = stateVersion;
  const v = await vault();
  const hit = v.passkeyMenu && heldKeys(v, r).find(({ i, n }) => `${i.a}:${i.id}:${n}` === k);
  if (!hit) return null;
  const keyName = `${hit.i.a}:key`, before = (await session.get(keyName))[keyName];
  if (!before) return null;
  const result = await bw.passkeyGet(hit.p, r.options, r.origin);
  // locked, synced or answered meanwhile: nothing
  if ((await session.get(keyName))[keyName] !== before || version !== stateVersion || (await heldFor(sender, r.id)) === null) return null;
  if (!await markUsed(hit.i, version)) return null;
  await release(r, sender.tab.id, { result });
  return true;
}
chrome.tabs.onRemoved.addListener((tabId) => session.remove(`cpk:${tabId}`).catch(() => {}));

// No vaults: leave passkeys to the browser. Sign-in: skip the window when every vault is open and none has a
// passkey for the site (e.g. it wants a security key).
async function mayAnswer(kind, rpId) {
  const v = await vault();
  if (kind === 'create' || !v.accounts.length) return v.accounts.length > 0;
  return v.open < v.accounts.length || v.items.some((i) => i.passkeys?.some((p) => typeof p.rpId === 'string' && p.rpId.toLowerCase() === rpId));
}

// --- right-click menu listeners (registered last, after the save-offer listeners) -------------------------------
chrome.tabs.onActivated?.addListener(refreshMenu);
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (tab.active && (info.url || info.status === 'complete')) refreshMenu(); });
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' || Object.keys(changes).some((x) => /:key$|:list$/.test(x))) refreshMenu(); });
chrome.runtime.onStartup?.addListener(refreshMenu);
chrome.runtime.onInstalled?.addListener(refreshMenu);
