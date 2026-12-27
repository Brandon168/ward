#!/usr/bin/env node
// End to end: every window Ward opens for a page shows all of its content, buttons included (0.14.6). Headed Chromium
// (needs a display: xvfb-run) has no window manager here, so no title bar: FRAME (28px, macOS's) is simulated, as
// the window's outer height minus its inner one, as it is in Chrome on macOS: a window opened at the sizes
// background.js asks for is that much shorter inside. Checks, for each view: the last button is inside the window, and the window fitted
// itself to the content. Screenshots go to OUT (default /tmp/ward-windows). Not in CI (needs Chromium and a display):
// REPORTED=0 makes the page's outerHeight lie, as a browser whose window frame the page can't see would (Vivaldi?).
// Also (0.15.0): the toolbar popup asks for Touch ID by itself on a locked vault, and the gate's Use password skips it;
// (0.15.2) so does the window Ward opens for a page, in the window itself, and a virtual authenticator unlocks it there.
// (0.25.0) Touch ID in the toolbar popup itself, with its fallback to a window where the prompt closes the popup; the
// unlock a page asked for closes and the page's menu shows its logins; a new login saved from the save bar in one click.
// The parts run side by side, each with its own browser, display (xvfb-run) and vault account; PART=<name> runs one.
//   node scripts/e2e-windows.mjs            (Vaultwarden as in e2e-passkey.mjs; ROOT=<dir> tests another tree)
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bw from '../bw.js';
import { launch, sleep, shadowButtons } from './cdp.mjs';
import { startFront, register, VAULT } from './testfront.mjs';

const PARTS = ['views', 'toolbar', 'page', 'here', 'back', 'save'], PART = process.env.PART;
if (!PART) {
  const codes = await Promise.all(PARTS.map((part, n) => new Promise((done) => {
    const c = spawn('xvfb-run', ['-a', '-n', String(200 + n * 10), process.execPath, fileURLToPath(import.meta.url)], { env: { ...process.env, PART: part, FRONT_PORT: +(process.env.FRONT_PORT || 8460) + n } });
    let out = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { out += d; });
    c.on('close', (code, signal) => (console.log(`--- ${part}: ${code === 0 ? 'ok' : `FAILED (${signal || code})`}\n${out.trim()}`), done(code === 0)));
  })));
  process.exit(codes.every(Boolean) ? 0 : 1);
}
const root = process.env.ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const FRAME = 28, REPORTED = +(process.env.REPORTED ?? FRAME), OUT = process.env.OUT || '/tmp/ward-windows';
const UPSTREAM = process.env.SERVER || 'http://localhost:8099', PASSWORD = 'correct horse battery staple 42';
mkdirSync(OUT, { recursive: true });
// The simulated title bar, in a copy of the tree (popup.html loads this first): the window is FRAME shorter than asked
// (what is left for the page); the page sees the frame back: outerHeight = innerHeight + FRAME, the window's height
// with it, and an update of it without it.
const tree = mkdtempSync(join(tmpdir(), 'ward-tree-'));
cpSync(root, tree, { recursive: true, filter: (f) => !/\/(\.git|node_modules|preview)(\/|$)/.test(f) });
writeFileSync(join(tree, 'frame-shim.js'), `if (localStorage.e2eNoPopupView) { // Vivaldi: the toolbar popup isn't listed as a 'popup' view
  const g = chrome.extension.getViews.bind(chrome.extension); chrome.extension.getViews = (o) => (o?.type === 'popup' ? [] : g(o)); }
{ const w = chrome.windows, get = w.getCurrent.bind(w), update = w.update.bind(w);
  Object.defineProperty(window, 'outerHeight', { get: () => innerHeight + ${REPORTED} });
  w.getCurrent = async (...a) => { const x = await get(...a); return { ...x, height: x.height + ${FRAME} }; };
  w.update = (id, o, ...a) => update(id, o.height ? { ...o, height: o.height - ${FRAME} } : o, ...a); }
{ // No authenticator here, so the Touch ID request never shows its system sheet (it waits out touch.js's 60 s timeout):
  // an unlock request is rejected after 4 s with NotAllowedError, as a dismissed sheet is. Not in a window the test
  // marked (sessionStorage.wardReal): that one has a virtual authenticator. localStorage.e2eTouch: 'hold' stays pending,
  // 'die' closes the page under it (a browser whose popups close when the system prompt takes the focus), 'unfocused'
  // is refused at once, as in a popup without focus. localStorage.e2ePrompts lists where it asked; e2eOpen: pending now.
  const cget = navigator.credentials.get.bind(navigator.credentials), how = localStorage.e2eTouch;
  const denied = (m = 'The operation either timed out or was not allowed.') => new DOMException(m, 'NotAllowedError');
  navigator.credentials.get = (o) => {
    if (o?.publicKey?.extensions?.prf) localStorage.e2ePrompts = (localStorage.e2ePrompts || '') + (location.hash || 'popup') + ' ';
    if (sessionStorage.wardReal) return (sessionStorage.wardActive = navigator.userActivation.hasBeenActive, cget(o));
    if (!o?.publicKey?.extensions?.prf) return cget(o);
    return new Promise((ok, no) => {
      o.signal?.addEventListener('abort', () => no(o.signal.reason));
      if (how === 'unfocused') return no(denied('The operation is not allowed at this time because the page does not have focus.'));
      if (how === 'die' && !location.hash) setTimeout(() => window.close(), 600);
      else if (how !== 'hold') setTimeout(() => no(denied()), 4000);
    });
  }; }`);
writeFileSync(join(tree, 'popup.html'), readFileSync(join(tree, 'popup.html'), 'utf8').replace('<head>', '<head><script src="frame-shim.js"></script>'));
const front = await startFront({ upstream: UPSTREAM });
const b = await launch({ extensions: [tree], args: front.args, headless: false });
try {
  const email = `win-${PART}-${Date.now()}@example.com`;
  await register(UPSTREAM, email, PASSWORD);
  const l = await bw.login(UPSTREAM, email, PASSWORD, crypto.randomUUID()), server = { server: UPSTREAM, tokens: l.tokens };
  await bw.saveCipher(server, l.userKey, null, { name: 'Login test', username: 'ann@example.com', password: 'pw-ann', totp: '', notes: '', uris: ['https://login.test/'] });
  const ext = new URL((await b.waitTarget((t) => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain'))).url).host;
  const p = await b.newPage(`chrome-extension://${ext}/popup.html`);
  const fill = async (sel, value) => { await p.clickSel(sel); await p.eval(`document.querySelector(${JSON.stringify(sel)}).select()`); await p.type(value); };
  await p.waitFor(`document.querySelectorAll('form input').length >= 3`);
  await fill('form input:not([type])', VAULT);
  await fill('form input[type=email]', email);
  await fill('form input[type=password]', PASSWORD);
  await p.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Log in').click()`);
  await p.waitFor(`!!document.getElementById('search')`, 30000);
  const sw = await b.attach((await b.waitTarget((t) => t.type === 'service_worker' && t.url.includes(ext))).targetId);
  await sw.send('Runtime.enable');
  const later = Date.now() + 3600e3;
  const pkOptions = { challenge: 'Y2hhbGxlbmdl', rp: { id: 'vercel.com', name: 'Vercel' }, user: { id: 'dXNlcg', name: 'brandon@example.com' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] };
  // [name, session hand-off, hash, the size background.js / popup.js asks for]
  const views = [
    ['save-login', { 'save:t': { kind: 'add', tabId: 1, origin: 'https://vercel.com', username: 'brandon@example.com', password: 'pw7', expires: later } }, 'save=t', [410, 240]],
    ['save-login-other-vault', { 'save:t': { kind: 'add', tabId: 1, origin: 'https://vercel.com', username: 'brandon@example.com', password: 'pw7', vault: 'gone', expires: later } }, 'save=t', [410, 240]],
    ['save-update', { 'save:t': { kind: 'update', tabId: 1, origin: 'https://amazon.com', a: 'x', id: 'am', username: 'ann@example.com', password: 'pw8', expires: later } }, 'save=t', [410, 240]],
    ['save-form', { 'save:t': { kind: 'form', tabId: 1, origin: 'https://shop.example', expires: later, card: { brand: 'Mastercard', number: '5555555555554444', expMonth: '7', expYear: '2030', code: '321', cardholderName: 'Ann Lee' } } }, 'save=t', [410, 360]],
    ['passkey-get', { 'pk:t': { id: 'r1', kind: 'get', tabId: 1, origin: 'https://github.com', rpId: 'github.com', expires: later, options: { challenge: 'Y2hhbGxlbmdl', rpId: 'github.com' } } }, 'pk=t', [410, 320]],
    ['passkey-create', { 'pk:t': { id: 'r1', kind: 'create', tabId: 1, origin: 'https://vercel.com', rpId: 'vercel.com', expires: later, options: pkOptions } }, 'pk=t', [410, 320]],
    ['touch', {}, 'touch=enroll', [420, 330]],
    ['unlock-window', {}, '', [380, 560]],
  ];
  if (PART === 'views') for (const [name, handoff, hash, [width, height]] of views) {
    // The original login tab has the same URL as unlock-window. Never measure or close that tab.
    const before = new Set((await b.targets()).map((x) => x.targetId));
    await sw.eval(`chrome.storage.session.set(${JSON.stringify(handoff)}).then(() => chrome.windows.create({ url: 'popup.html${hash && '#' + hash}', type: 'popup', width: ${width}, height: ${height - FRAME}, left: 100, top: 80 })).then(() => 0)`);
    const t = await b.waitTarget((x) => !before.has(x.targetId) && x.type === 'page' && x.url === `chrome-extension://${ext}/popup.html${hash && '#' + hash}`);
    const w = await b.attach(t.targetId);
    await w.send('Runtime.enable');
    await sleep(2500); // render, then the window fits itself
    const bounds = (await b.send('Browser.getWindowForTarget', { targetId: t.targetId })).bounds;
    const m = await w.eval(`(() => { const bs = [...document.querySelectorAll('main button, main input')].filter((e) => e.offsetParent), r = bs.map((e) => e.getBoundingClientRect().bottom);
      return { inner: [innerWidth, innerHeight], frame: outerHeight - innerHeight, content: document.body.scrollHeight, lowest: Math.max(...r), buttons: bs.length, scrolls: document.scrollingElement.scrollHeight > innerHeight }; })()`);
    m.window = [bounds.width, bounds.height];
    console.log(name, JSON.stringify(m));
    writeFileSync(join(OUT, `${name}.png`), await w.screenshot());
    assert.ok(m.buttons > 0 && m.lowest <= m.inner[1], `${name}: the lowest control (${m.lowest}px) is inside the window (${m.inner[1]}px)`);
    assert.ok(!m.scrolls, `${name}: nothing to scroll to`);
    if (name.startsWith('save-login')) assert.equal(await w.eval(`!!document.querySelector('main select')?.selectedOptions[0]?.textContent`), name !== 'save-login', `${name}: names the vault only when it is not the one the login was typed with`);
    await w.send('Page.close').catch(() => {});
    await sleep(300);
  }
  // The toolbar popup on a locked vault asks for Touch ID by itself (0.15.0). It is opened as the toolbar icon opens it
  // (action.openPopup on the browser window): a windows.create popup is not the toolbar popup (theme.js does not mark it).
  // Locking takes its vault keys out of session storage, as background.js does. No authenticator here: frame-shim.js
  // rejects the Touch ID request with NotAllowedError after 4 s (a dismissed sheet), which reads "Cancelled" with Use
  // password as the next step.
  const accountId = await sw.eval(`chrome.storage.local.get('accounts').then((x) => x.accounts[0].id)`);
  const touchUnlock = { v: 1, rpId: null, credId: randomBytes(16).toString('base64'), salt: randomBytes(32).toString('base64'),
    wrapped: { [accountId]: { iv: randomBytes(12).toString('base64'), ct: randomBytes(48).toString('base64') } }, createdAt: Date.now() };
  const seed = async (passwordAt, askOnOpen) => {
    await sw.eval(`chrome.storage.local.set({ touchUnlock: ${JSON.stringify(touchUnlock)}, passwordAt: ${passwordAt} })`);
    await sw.eval(askOnOpen === undefined ? `chrome.storage.local.remove('touchAskOnOpen')` : `chrome.storage.local.set({ touchAskOnOpen: ${askOnOpen} })`);
  };
  await sw.eval(`chrome.storage.session.get(${JSON.stringify(`${accountId}:key`)}).then((x) => chrome.storage.local.set({ e2eKey: x[${JSON.stringify(`${accountId}:key`)}] })).then(() => 0)`); // F unlocks again with it
  const lock = () => sw.eval(`chrome.storage.session.remove(${JSON.stringify([`${accountId}:key`, `${accountId}:list`])})`);
  const toolbarUrl = `chrome-extension://${ext}/popup.html`;
  const openToolbar = async () => { // the toolbar popup, as the toolbar icon opens it; returns its target id
    const before = new Set((await b.targets()).map((x) => x.targetId));
    await sw.eval(`chrome.windows.getAll({ windowTypes: ['normal'] }).then((ws) => chrome.action.openPopup({ windowId: ws[0].id })).then(() => 0)`);
    return (await b.waitTarget((x) => x.type === 'page' && x.url === toolbarUrl && !before.has(x.targetId))).targetId;
  };
  if (PART === 'toolbar') {
  // 0.15.3: on an unlocked vault, the toolbar popup is the 680 px split view with a list that has height, also when the
  // browser doesn't list it as a 'popup' view before the first paint (Vivaldi): it read as a window and its list was empty.
  for (const hide of [false, true]) {
    await p.eval(hide ? `localStorage.e2eNoPopupView = 1` : `localStorage.removeItem('e2eNoPopupView')`);
    const tp = await b.attach(await openToolbar());
    await tp.waitFor(`!!document.getElementById('search')`, 15000);
    const got = await tp.eval(`(() => ({ popup: document.documentElement.classList.contains('popup'), split: !!document.querySelector('.split'),
      list: Math.round(document.querySelector('.list').getBoundingClientRect().height), width: innerWidth }))()`);
    if (!got.popup || !got.split || got.list < 100 || got.width < 600) throw new Error(`toolbar popup layout${hide ? ' (no popup view)' : ''}: ${JSON.stringify(got)}`);
    console.log(`toolbar popup${hide ? ', not listed as a popup view' : ''}: ${JSON.stringify(got)}`);
    await tp.eval('window.close()').catch(() => {});
  }
  await p.eval(`localStorage.removeItem('e2eNoPopupView')`);
  }
  const targetsAt = async (url) => (await b.targets()).filter((x) => x.type === 'page' && x.url === url).length;
  const touchState = `(() => {
    const log = document.querySelector('.touchlog'), err = log.nextElementSibling;
    const btn = (s) => [...document.querySelectorAll('button')].find((x) => x.textContent === s);
    const shown = (e) => !!e && !e.hidden && e.offsetParent !== null;
    return { last: log.textContent.split('\\n').pop(), err: err.textContent, errClass: err.className,
      usePassword: shown(btn('Use password')) && btn('Use password').className, tryAgain: shown(btn('Try again')) && btn('Try again').className,
      copy: shown(btn('Copy report')) };
  })()`;
  // This browser version, as popup.js names it; `works: false`: its popups close under the prompt (part 'here' finds out).
  const browserIs = await p.eval(`navigator.userAgentData.getHighEntropyValues(['fullVersionList']).then((x) => x.fullVersionList.map((b) => b.brand + ' ' + b.version).sort().join() || navigator.userAgent)`);
  const knows = (works) => sw.eval(works === undefined ? `chrome.storage.local.remove('touchPopup')` : `chrome.storage.local.set({ touchPopup: ${JSON.stringify({ v: browserIs, works })} })`);
  if (PART === 'toolbar') {
  // A: a browser whose popup closes under the prompt, switch on (the default), password not due: one Touch ID window opens
  // by itself, cancelling it reads "Cancelled", and Use password reaches the password form without asking again.
  await knows(false);
  await seed(Date.now(), undefined);
  await lock();
  await openToolbar();
  await b.waitTarget((x) => x.url === `${toolbarUrl}#touch=unlock`);
  await sleep(2500);
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 1, 'the toolbar popup opens exactly one Touch ID window by itself');
  const t = await b.attach((await b.waitTarget((x) => x.url === `${toolbarUrl}#touch=unlock`)).targetId);
  await t.send('Runtime.enable');
  await t.waitFor(`/verifying/.test(document.querySelector('.touchlog')?.textContent || '')`, 15000);
  assert.equal((await t.eval(touchState)).usePassword, '', 'Use password is offered at once, while the system prompt is up');
  await t.waitFor(`/cancelled|failed/.test(document.querySelector('.touchlog')?.textContent || '')`, 15000).catch(async (e) => {
    throw new Error(`${e.message}; the window says ${JSON.stringify(await t.eval(touchState))}`);
  });
  const a = await t.eval(touchState);
  assert.equal(a.last, 'cancelled', `the system prompt is a cancel, not a failure (log says "${a.last}", error "${a.err}")`);
  assert.equal(a.err, 'Cancelled');
  assert.equal(a.errClass, 'muted');
  assert.equal(a.usePassword, 'primary', 'Use password is the next step after a cancel');
  assert.equal(a.tryAgain, '', 'Try again is secondary after a cancel');
  assert.equal(a.copy, false, 'no Copy report for a cancel');
  await t.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Use password').click()`);
  const pwT = await b.waitTarget((x) => x.url === `${toolbarUrl}#touch=password`);
  const pw = await b.attach(pwT.targetId);
  await pw.send('Runtime.enable');
  await pw.waitFor(`!!document.querySelector('input[type=password]')`, 15000);
  await sleep(2500);
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 0, 'Use password does not loop back into the Touch ID prompt');
  await pw.send('Page.close').catch(() => {});
  // B: switch off: the toolbar popup shows the password form and no Touch ID window.
  await seed(Date.now(), false);
  await lock();
  const barB = await openToolbar();
  const tb = await b.attach(barB);
  await tb.send('Runtime.enable');
  await tb.waitFor(`!!document.querySelector('input[type=password]')`, 15000);
  await sleep(2500);
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 0, 'with the switch off, no Touch ID window opens by itself');
  await tb.send('Page.close').catch(() => {});
  // C: switch on, but the master password is due (15 days): the password form, no Touch ID window.
  await seed(Date.now() - 15 * 864e5, undefined);
  await lock();
  const barC = await openToolbar();
  const tc = await b.attach(barC);
  await tc.send('Runtime.enable');
  await tc.waitFor(`!!document.querySelector('input[type=password]')`, 15000);
  await sleep(2500);
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 0, 'a due master password shows its form, not the Touch ID prompt');
  await tc.send('Page.close').catch(() => {});
  console.log('touch from the toolbar popup: cancelled -> Use password (no loop); switch off and a due password show the form');
  }
  // The window Ward opens for a page on a locked vault (the menu's locked row where the toolbar popup can't open, 0.15.2)
  // asks in the window itself: no Touch ID window. D: a dismissed prompt reads "Cancelled" over the password form; the
  // password unlocks; a lock while the window sits open shows the gate again and does not ask.
  const pageWindow = async (hash = '') => {
    const before = new Set((await b.targets()).map((x) => x.targetId));
    await sw.eval(`chrome.windows.create({ url: 'popup.html${hash}', type: 'popup', width: 380, height: 560, focused: true }).then(() => 0)`);
    const w = await b.attach((await b.waitTarget((x) => x.type === 'page' && x.url === toolbarUrl + hash && !before.has(x.targetId))).targetId);
    await w.send('Runtime.enable');
    // loaded, asked without a user gesture (part F needs a document nobody touched)
    for (let i = 0; i < 100 && !(await w.send('Runtime.evaluate', { expression: `location.protocol === 'chrome-extension:' && document.readyState === 'complete'` })).result.value; i++) await sleep(50);
    return w;
  };
  const gateState = `(() => { const t = document.querySelector('button.touch'), e = t?.nextElementSibling;
    return { touch: t?.textContent, busy: !!t?.disabled, err: e?.textContent, errClass: e?.className, form: !!document.querySelector('input[type=password]') }; })()`;
  if (PART === 'page') {
  await seed(Date.now(), undefined);
  await lock();
  const wd = await pageWindow();
  await wd.waitFor(`document.querySelector('button.touch')?.disabled === true`, 15000);
  assert.deepEqual(await wd.eval(gateState), { touch: 'Waiting for Touch ID…', busy: true, err: '', errClass: 'err', form: true }, 'the page-opened window asks by itself, the password form under it');
  await wd.waitFor(`document.querySelector('button.touch')?.disabled === false`, 15000);
  assert.deepEqual(await wd.eval(gateState), { touch: 'Unlock with Touch ID', busy: false, err: 'Cancelled', errClass: 'muted', form: true });
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 0, 'the page-opened window asks in itself: no Touch ID window');
  await sleep(2500);
  assert.equal((await wd.eval(gateState)).busy, false, 'a cancelled prompt does not ask again');
  await wd.clickSel('input[type=password]');
  await wd.type(PASSWORD);
  await wd.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Unlock').click()`);
  await wd.waitFor(`!!document.getElementById('search')`, 30000);
  await lock();
  await wd.waitFor(`!!document.querySelector('button.touch')`, 15000);
  await sleep(1500);
  assert.deepEqual(await wd.eval(gateState), { touch: 'Unlock with Touch ID', busy: false, err: '', errClass: 'err', form: true }, 'a lock while the window sits open shows the gate and does not ask');
  await wd.send('Page.close').catch(() => {});
  // E: the switch off, and a due password: the gate waits.
  for (const [at, on, why] of [[Date.now(), false, 'the switch off'], [Date.now() - 15 * 864e5, undefined, 'a due master password']]) {
    await seed(at, on);
    await lock();
    const we = await pageWindow();
    await we.waitFor(`!!document.querySelector('button.touch')`, 15000);
    await sleep(1500);
    assert.deepEqual(await we.eval(gateState), { touch: 'Unlock with Touch ID', busy: false, err: '', errClass: 'err', form: true }, `${why}: the page-opened window waits`);
    await we.send('Page.close').catch(() => {});
  }
  // F: a real WebAuthn round trip with Chromium's virtual platform authenticator (PRF, user verified). The window opens
  // on the password form (touch=password: no prompt), enrolls there, then reloads as the window background.js opens:
  // a fresh document nobody clicked in (no user activation) asks at once and the vault opens in that window.
  await sw.eval(`chrome.storage.session.set({ ${JSON.stringify(`${accountId}:key`)}: ${JSON.stringify(await sw.eval(`chrome.storage.local.get('e2eKey').then((x) => x.e2eKey)`))} }).then(() => 0)`);
  const wf = await pageWindow('#touch=password');
  await wf.send('WebAuthn.enable', { enableUI: false });
  await wf.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });
  // cdp.mjs's eval runs as a user gesture, and Chromium keeps that activation across a same-origin reload: this window
  // is only ever driven without one.
  const quiet = async (expression) => {
    const r = await wf.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await quiet(`(async () => { sessionStorage.wardReal = '1'; const t = await import('./touch.js'), bw = await import('./bw.js');
    const k = (await chrome.storage.session.get(${JSON.stringify(`${accountId}:key`)}))[${JSON.stringify(`${accountId}:key`)}];
    await chrome.storage.local.set({ touchUnlock: await t.enroll(null, [[${JSON.stringify(accountId)}, bw.unb64(k)]]), passwordAt: Date.now() });
    await chrome.storage.local.remove('touchAskOnOpen'); })()`);
  await lock();
  await quiet(`(location.hash = '', location.reload())`);
  await sleep(8000);
  const f = await quiet(`({ list: !!document.getElementById('search'), err: document.querySelector('button.touch')?.nextElementSibling?.textContent,
    active: sessionStorage.wardActive, hash: location.hash })`);
  console.log('virtual authenticator, fresh document:', JSON.stringify(f));
  assert.deepEqual(f, { list: true, active: 'false', hash: '' }, 'Touch ID unlocks in the page-opened window, with no user activation');
  assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 0);
  await wf.send('Page.close').catch(() => {});
  console.log('touch from a page-opened window: asks in the window, cancel keeps the form, no ask after a lock; unlocks with a virtual authenticator');
  }
  // --- 0.25.0 ---------------------------------------------------------------------------------------------------------
  const stored = (k) => sw.eval(`chrome.storage.local.get('${k}').then((x) => x['${k}'] ?? null)`);
  const setTouch = (how) => p.eval(`(localStorage.e2eTouch = '${how}', localStorage.e2ePrompts = '')`);
  const prompts = () => p.eval(`localStorage.e2ePrompts.trim()`);
  const wardPages = async () => (await b.targets()).filter((x) => x.type === 'page' && x.url.startsWith(toolbarUrl) && x.targetId !== p.targetId);
  const until = async (what, fn, ms = 8000) => { // polls, so a pass is quick and a failure says what it waited for
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
    throw new Error(`timed out: ${what}`);
  };
  const gone = (id, what) => until(what, async () => !(await b.targets()).some((x) => x.targetId === id));
  const closeAll = async () => { for (const x of await wardPages()) await b.send('Target.closeTarget', { targetId: x.targetId }).catch(() => {}); await until('Ward windows closed', async () => !(await wardPages()).length); };
  const popup = async () => { const id = await openToolbar(), s = await b.attach(id); await s.send('Runtime.enable'); return s; };
  const PLATFORM = { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true };
  const key = JSON.stringify(`${accountId}:key`), unlockQuietly = async () => sw.eval(`chrome.storage.session.set({ [${key}]: ${JSON.stringify(await stored('e2eKey'))} }).then(() => 0)`);
  // Enrolls Touch ID with a virtual authenticator in this Ward page; it answers this page's prompts from then on.
  const enrollHere = async (s) => {
    await s.send('WebAuthn.enable', { enableUI: false });
    await s.send('WebAuthn.addVirtualAuthenticator', { options: PLATFORM });
    await s.eval(`(async () => { sessionStorage.wardReal = '1'; const t = await import('./touch.js'), bw = await import('./bw.js');
      await chrome.storage.local.set({ touchUnlock: await t.enroll(null, [[${JSON.stringify(accountId)}, bw.unb64(${JSON.stringify(await stored('e2eKey'))})]]), passwordAt: Date.now() }); })()`);
  };

  if (PART === 'here') {
    // 1. In place, by itself: the popup asks as it opens and turns into the list; no window. A reload keeps the virtual
    // authenticator and is a fresh open of the popup.
    await knows(undefined);
    await setTouch('hold');
    let t = await popup();
    await t.waitFor(`!!document.getElementById('search')`);
    await enrollHere(t);
    await lock();
    await t.eval(`location.reload()`);
    await t.waitFor(`!!document.getElementById('search') && !document.querySelector('button.touch')`);
    assert.equal(await prompts(), 'popup', 'one prompt, in the popup');
    assert.equal((await wardPages()).length, 1, 'no Touch ID window');
    assert.deepEqual(await stored('touchPopup'), { v: browserIs, works: true }, 'this browser keeps its popup open under the prompt');
    // The background worker was suspended while the prompt waited, its port gone: the unlock still goes through.
    await t.eval(`(chrome.runtime.connect = () => { let n = 0; return { postMessage() { if (n++) throw new Error('Attempting to use a disconnected port object'); }, disconnect() {} }; }, 0)`);
    await lock();
    await t.waitFor(`!!document.querySelector('button.touch')`);
    await t.eval(`document.querySelector('button.touch').click()`);
    await t.waitFor(`!!document.getElementById('search')`);
    await closeAll();
    // 2. A dismissed prompt: "Cancelled" in the popup, no second prompt, no window.
    await seed(Date.now(), undefined);
    await knows(undefined);
    await setTouch('cancel');
    await lock();
    t = await popup();
    await t.waitFor(`document.querySelector('button.touch')?.disabled === true`);
    await t.waitFor(`document.querySelector('button.touch')?.disabled === false`);
    assert.deepEqual(await t.eval(gateState), { touch: 'Unlock with Touch ID', busy: false, err: 'Cancelled', errClass: 'muted', form: true });
    await sleep(1000);
    assert.equal(await prompts(), 'popup', 'a cancel does not ask again');
    assert.equal((await stored('touchPopup')).works, true, 'the popup outlived a prompt');
    // 3. That browser's popup closing with a prompt pending is the user closing it: no window.
    await closeAll();
    await setTouch('die');
    await gone((await popup()).targetId, 'the popup closed');
    await sleep(1500);
    assert.equal((await wardPages()).length, 0, 'no window after the user closed the popup');
    // 4. Not known yet, and closed by the user: Esc, then a press on the page behind it. No window, nothing remembered.
    const pg = await b.newPage('https://login.test/');
    for (const how of ['Esc', 'a press on the page']) {
      await knows(undefined);
      await setTouch('hold');
      t = await popup();
      await t.waitFor(`document.querySelector('button.touch')?.disabled === true`);
      await sleep(300);
      if (how === 'Esc') await t.key('Escape', 'Escape', 27); else await pg.click(20, 20);
      await b.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
      await gone(t.targetId, `the popup closed: ${how}`);
      await sleep(1500);
      assert.equal((await wardPages()).length, 0, `${how}: no window`);
      assert.equal(await stored('touchPopup'), null, `${how}: nothing remembered`);
    }
    // 5. The popup dies under the prompt: today's Touch ID window opens by itself with the one new prompt, and it is remembered.
    await knows(undefined);
    await setTouch('die');
    await gone((await popup()).targetId, 'the popup died');
    await b.waitTarget((x) => x.url === `${toolbarUrl}#touch=unlock`);
    await until('the window asks', async () => await prompts() === 'popup #touch=unlock');
    assert.deepEqual(await stored('touchPopup'), { v: browserIs, works: false });
    await sleep(1000);
    assert.equal(await targetsAt(`${toolbarUrl}#touch=unlock`), 1);
    // 6. Remembered: the next open goes straight to the window, with no prompt in the popup; another version tries again.
    await closeAll();
    await setTouch('die');
    await gone(await openToolbar(), 'the popup handed over');
    await until('straight to the window', async () => await prompts() === '#touch=unlock');
    await closeAll();
    await sw.eval(`chrome.storage.local.set({ touchPopup: { v: 'an older browser', works: false } })`);
    await setTouch('hold');
    t = await popup();
    await until('a new browser version asks in the popup again', async () => await prompts() === 'popup');
    // 7. A prompt nobody can see: after 4 s the popup offers the window; the pending request ends first.
    await t.waitFor(`document.querySelector('button.touch').nextElementSibling.textContent.startsWith('No Touch ID prompt?')`);
    writeFileSync(join(OUT, 'touch-hint.png'), await t.screenshot());
    await t.eval(`document.querySelector('button.touch').nextElementSibling.querySelector('button').click()`).catch(() => {});
    await gone(t.targetId, 'the popup handed over');
    await until('the window asks', async () => await prompts() === 'popup #touch=unlock');
    // 8. Refused at once for want of focus: the window, not "Cancelled".
    await closeAll();
    await knows(undefined);
    await setTouch('unfocused');
    await gone(await openToolbar(), 'the popup handed over');
    await b.waitTarget((x) => x.url === `${toolbarUrl}#touch=unlock`);
    // 9. The password opens Ward while the prompt waits: the prompt is withdrawn and the list stays.
    await closeAll();
    await knows(true); // closing that popup below is not a popup that died
    await setTouch('hold');
    t = await popup();
    await t.waitFor(`document.querySelector('button.touch')?.disabled === true`);
    // a second Ward window meanwhile does not put a second prompt up
    const second = await pageWindow();
    await second.waitFor(`/already waiting/.test(document.querySelector('button.touch')?.nextElementSibling?.textContent || '')`);
    assert.equal(await prompts(), 'popup', 'one prompt at a time');
    await second.close();
    await closeAll();
    const w = await pageWindow();
    await w.waitFor(`document.querySelector('button.touch')?.disabled === true`);
    await w.clickSel('input[type=password]');
    await w.type(PASSWORD);
    await w.key('Enter', 'Enter', 13);
    await w.eval(`document.querySelector('form').requestSubmit()`).catch(() => {});
    await w.waitFor(`!!document.getElementById('search')`);
    assert.equal(await w.eval(`navigator.locks.query().then((q) => q.held.filter((x) => x.name === 'ward-touch').length)`), 0, 'the prompt was withdrawn');
    // 10. The Touch ID window with no page to go back to: it closes once the toolbar popup is there with the list; where
    // the popup can't open, the window shows the list itself.
    for (const opens of [true, false]) {
      await closeAll();
      await sw.eval(opens ? '0' : `(chrome.action.openPopup = async () => { throw new Error('refused'); }, 0)`);
      const tw = await pageWindow('#touch=password');
      await enrollHere(tw);
      await lock();
      await tw.eval(`(location.hash = 'touch=unlock', location.reload())`).catch(() => {});
      if (opens) {
        await gone(tw.targetId, 'the window closed');
        const list = await b.attach((await b.waitTarget((x) => x.type === 'page' && x.url === toolbarUrl && x.targetId !== p.targetId)).targetId);
        await list.waitFor(`!!document.getElementById('search') && document.documentElement.classList.contains('popup')`);
      } else await tw.waitFor(`!!document.getElementById('search') && !document.querySelector('.touchlog')`);
    }
    console.log('Touch ID in the toolbar popup: unlocks in place, cancel, user closes, popup death -> window, remembered, hidden prompt, no focus, one at a time');
  }

  if (PART === 'back') {
    // The page's locked row where the toolbar popup can't open (Vivaldi): openPopup is made to fail.
    await sw.eval(`(globalThis.realOpenPopup = chrome.action.openPopup.bind(chrome.action), chrome.action.openPopup = async () => { throw new Error('Browser window has no toolbar'); }, 0)`);
    await sw.eval(`chrome.storage.local.remove(['touchUnlock', 'pinUnlock'])`);
    const pg = await b.newPage('https://login.test/');
    await pg.send('DOM.enable');
    const look = async (expression) => (await pg.send('Runtime.evaluate', { expression, returnByValue: true })).result.value; // no user gesture
    const fields = () => look(`[u.value, p.value, location.href].join('|')`);
    const rows = async () => (await shadowButtons(pg, 'data-ward-menu')).map((x) => x.text);
    const openRow = async () => { // locks, clicks the field, clicks "Ward is locked"
      await lock();
      await sleep(500);
      await pg.send('Page.bringToFront');
      await look(`document.activeElement?.blur()`);
      await pg.clickSel('#u');
      const [row] = await until('the locked row', async () => { const r = await shadowButtons(pg, 'data-ward-menu').catch(() => []); return /Ward is locked/.test(r[0]?.text) && r; });
      await sleep(600);
      const before = new Set((await b.targets()).map((x) => x.targetId));
      await pg.click(row.x, row.y);
      const s = await b.attach((await b.waitTarget((x) => x.type === 'page' && x.url.startsWith(toolbarUrl) && !before.has(x.targetId))).targetId);
      await s.send('Runtime.enable');
      return s;
    };
    const backOnPage = async (s, how) => {
      await gone(s.targetId, `${how}: the unlock window closes by itself`);
      await until(`${how}: the page's menu lists its login`, async () => (await rows().catch(() => [])).some((x) => /Login test ann@/.test(x)));
      assert.equal(await look(`document.hasFocus() && document.activeElement.id`), 'u', `${how}: the page has the focus, on the same field`);
      assert.equal(await fields(), '||https://login.test/', `${how}: nothing filled or submitted`);
      assert.equal((await wardPages()).length, 0);
    };
    const enter = async (s, sel, text) => { await s.clickSel(sel); await s.type(text); await s.eval(`document.querySelector('form').requestSubmit()`).catch(() => {}); };
    // password
    let s = await openRow();
    await enter(s, 'input[type=password]', PASSWORD);
    await backOnPage(s, 'password');
    // PIN
    await sw.eval(`0`);
    await p.eval(`(async () => { const pin = await import('./pin.js'), bw = await import('./bw.js');
      await chrome.storage.session.set({ pinUnlock: await pin.createRecord('4242', [[${JSON.stringify(accountId)}, bw.unb64(${JSON.stringify(await stored('e2eKey'))})]], { persist: false }) }); })()`);
    s = await openRow();
    await s.waitFor(`/PIN/.test(document.querySelector('form')?.textContent || '')`);
    await enter(s, 'input[type=password]', '4242');
    await backOnPage(s, 'PIN');
    await sw.eval(`chrome.storage.session.remove('pinUnlock')`);
    // Touch ID: the window waits (asking is off) while it gets its virtual authenticator, then its button is clicked
    await sw.eval(`chrome.storage.local.set({ touchAskOnOpen: false })`);
    s = await openRow();
    await enrollHere(s);
    await s.eval(`location.reload()`);
    await s.waitFor(`!!document.querySelector('button.touch')`);
    await s.eval(`document.querySelector('button.touch').click()`).catch(() => {});
    await backOnPage(s, 'Touch ID');
    // the separate Touch ID window, for a page: the same
    await lock();
    await sw.eval(`chrome.storage.local.remove(['touchUnlock', 'touchAskOnOpen'])`);
    // choosing the login is the next action
    s = await openRow();
    await enter(s, 'input[type=password]', PASSWORD);
    await backOnPage(s, 'then a pick');
    await sleep(600);
    await sw.eval(`chrome.storage.local.set({ signInAfterFill: false })`);
    await sleep(500);
    if (!(await rows()).length) { await look(`document.activeElement.blur()`); await pg.clickSel('#u'); await sleep(1200); }
    const [r] = await shadowButtons(pg, 'data-ward-menu');
    await pg.click(r.x, r.y);
    await until('the login fills', async () => (await fields()).startsWith('ann@example.com|pw-ann|'));
    await look(`(u.value = '', p.value = '')`);
    // The page went elsewhere, or closed, meanwhile: Ward stays, with the list.
    s = await openRow();
    await look(`history.pushState(0, '', '/other')`);
    await enter(s, 'input[type=password]', PASSWORD);
    await s.waitFor(`!!document.getElementById('search')`);
    await closeAll();
    await pg.goto('https://login.test/');
    // A toolbar popup opened from the page closes the same way; opened from the icon, it stays.
    await sw.eval(`(chrome.action.openPopup = globalThis.realOpenPopup, 0)`);
    s = await openRow();
    await enter(s, 'input[type=password]', PASSWORD);
    await backOnPage(s, 'toolbar popup from the page');
    await lock();
    s = await popup();
    await s.waitFor(`!!document.querySelector('input[type=password]')`);
    await enter(s, 'input[type=password]', PASSWORD);
    await s.waitFor(`!!document.getElementById('search')`);
    await sleep(500);
    assert.equal((await wardPages()).length, 1, 'the popup from the toolbar icon stays, with the list');
    console.log('unlock for a page: password, PIN and Touch ID close the window and the menu lists the logins; navigated, or from the icon: Ward stays');
  }
  if (PART === 'save') {
    const pg = await b.newPage('https://login.test/');
    await pg.send('DOM.enable');
    const bar = async () => (await shadowButtons(pg, 'data-ward-save').catch(() => []));
    const button = (text) => until(`the bar's ${text}`, async () => (await bar()).find((x) => x.text === text));
    const signIn = async (user, password) => { // typed and submitted as a person would; the sign-in lands on /done
      await pg.goto('https://login.test/');
      await pg.clickSel('#u');
      await pg.type(user);
      await pg.key('Tab', 'Tab', 9); // not a click: Ward's menu lies over the password field
      await pg.type(password);
      await pg.key('Escape', 'Escape', 27);
      await pg.clickSel('form button');
      await pg.waitFor(`location.pathname === '/done'`);
    };
    const inVault = async () => (await bw.decryptVault(await bw.api(server, '/sync'), l.userKey)).filter((i) => i.uris.some((u) => u.startsWith('https://login.test')))
      .map((i) => `${i.name}|${i.username}|${i.password}|${i.uris}`).sort();
    // One click: saved, "Saved" for a moment, gone; no window.
    await signIn('zoe@example.com', 'pw-zoe');
    let save = await button('Save');
    assert.deepEqual((await bar()).map((x) => x.text), ['Save', 'Review', '×']);
    await sleep(600);
    writeFileSync(join(OUT, 'savebar-new.png'), await pg.screenshot());
    await pg.click(save.x, save.y);
    await button('Saved');
    writeFileSync(join(OUT, 'savebar-saved.png'), await pg.screenshot());
    await until('the bar leaves by itself', async () => !(await bar()).length);
    assert.equal((await wardPages()).length, 0, 'no window');
    assert.deepEqual(await inVault(), ['Login test|ann@example.com|pw-ann|https://login.test/', 'login.test|zoe@example.com|pw-zoe|https://login.test'], 'saved once, as the review window would');
    await until('and in the list', () => sw.eval(`chrome.storage.session.get(${JSON.stringify(`${accountId}:list`)}).then((x) => Object.values(x)[0].includes('zoe@example.com'))`));
    // The checks: a click made by the page's script, a press right after it appears and one on a covered bar save nothing.
    await signIn('mia@example.com', 'pw-mia');
    save = await button('Save');
    await pg.eval(`document.querySelector('[data-ward-save]').click()`);
    await pg.eval(`document.body.append(Object.assign(document.createElement('div'), { id: 'cover', style: 'position:fixed;inset:0;z-index:2147483647;opacity:.01;pointer-events:none' })), document.documentElement.append(cover)`);
    await sleep(700);
    await pg.click(save.x, save.y);
    const review = await until('a covered bar opens the review window instead', async () => (await wardPages())[0]);
    assert.match(review.url, /#save=/);
    assert.equal((await inVault()).length, 2, 'nothing saved behind a cover');
    await closeAll();
    // A page that restyles the bar gets the review window too.
    await signIn('mia@example.com', 'pw-mia');
    save = await button('Save');
    await pg.eval(`document.querySelector('[data-ward-save]').style.setProperty('opacity', '.99')`);
    await sleep(600);
    await pg.click(save.x, save.y);
    await until('a restyled bar opens the review window', async () => (await wardPages()).length);
    await closeAll();
    // A new password for a login he has: Review only, in the window.
    await signIn('ann@example.com', 'pw-changed');
    const rev = await button('Review save');
    await pg.click(rev.x, rev.y);
    const w = await b.attach((await until('the review window', async () => (await wardPages())[0])).targetId);
    await w.waitFor(`[...document.querySelectorAll('button')].some((x) => x.textContent === 'Update')`);
    assert.equal((await inVault()).length, 2);
    console.log('save bar: a new login saves in one click with no window; covered, restyled or an update goes to Review');
  }
  if (PART === 'views') console.log('every window shows its buttons; screenshots in', OUT);
} finally {
  await b.close();
  rmSync(tree, { recursive: true, force: true });
  await front.close?.();
}
