#!/usr/bin/env node
// End to end: every window Ward opens for a page shows all of its content, buttons included (0.14.6). Headed Chromium
// (needs a display: xvfb-run) has no window manager here, so no title bar: FRAME (28px, macOS's) is simulated, as
// the window's outer height minus its inner one, as it is in Chrome on macOS: a window opened at the sizes
// background.js asks for is that much shorter inside. Checks, for each view: the last button is inside the window, and the window fitted
// itself to the content. Screenshots go to OUT (default /tmp/ward-windows). Not in CI (needs Chromium and a display):
// REPORTED=0 makes the page's outerHeight lie, as a browser whose window frame the page can't see would (Vivaldi?).
// Also (0.15.0): the toolbar popup asks for Touch ID by itself on a locked vault, and the gate's Use password skips it;
// (0.15.2) so does the window Ward opens for a page, in the window itself, and a virtual authenticator unlocks it there.
//   xvfb-run -a node scripts/e2e-windows.mjs            (Vaultwarden as in e2e-passkey.mjs; ROOT=<dir> tests another tree)
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bw from '../bw.js';
import { launch, sleep } from './cdp.mjs';
import { startFront, register, VAULT } from './testfront.mjs';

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
  // marked (sessionStorage.wardReal): that one has a virtual authenticator.
  const cget = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = (o) => sessionStorage.wardReal ? (sessionStorage.wardActive = navigator.userActivation.hasBeenActive, cget(o)) : !o?.publicKey?.extensions?.prf ? cget(o) : new Promise((ok, no) => setTimeout(() =>
    no(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')), 4000)); }`);
writeFileSync(join(tree, 'popup.html'), readFileSync(join(tree, 'popup.html'), 'utf8').replace('<head>', '<head><script src="frame-shim.js"></script>'));
const front = await startFront({ upstream: UPSTREAM });
const b = await launch({ extensions: [tree], args: front.args, headless: false });
try {
  const email = `win-${Date.now()}@example.com`;
  await register(UPSTREAM, email, PASSWORD);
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
    ['save-update', { 'save:t': { kind: 'update', tabId: 1, origin: 'https://amazon.com', a: 'x', id: 'am', username: 'ann@example.com', password: 'pw8', expires: later } }, 'save=t', [410, 240]],
    ['save-form', { 'save:t': { kind: 'form', tabId: 1, origin: 'https://shop.example', expires: later, card: { brand: 'Mastercard', number: '5555555555554444', expMonth: '7', expYear: '2030', code: '321', cardholderName: 'Ann Lee' } } }, 'save=t', [410, 360]],
    ['passkey-get', { 'pk:t': { id: 'r1', kind: 'get', tabId: 1, origin: 'https://github.com', rpId: 'github.com', expires: later, options: { challenge: 'Y2hhbGxlbmdl', rpId: 'github.com' } } }, 'pk=t', [410, 320]],
    ['passkey-create', { 'pk:t': { id: 'r1', kind: 'create', tabId: 1, origin: 'https://vercel.com', rpId: 'vercel.com', expires: later, options: pkOptions } }, 'pk=t', [410, 320]],
    ['touch', {}, 'touch=enroll', [420, 330]],
    ['unlock-window', {}, '', [380, 560]],
  ];
  for (const [name, handoff, hash, [width, height]] of views) {
    await sw.eval(`chrome.storage.session.set(${JSON.stringify(handoff)}).then(() => chrome.windows.create({ url: 'popup.html${hash && '#' + hash}', type: 'popup', width: ${width}, height: ${height - FRAME}, left: 100, top: 80 })).then(() => 0)`);
    const t = await b.waitTarget((x) => x.type === 'page' && x.url === `chrome-extension://${ext}/popup.html${hash && '#' + hash}`);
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
  const targetsAt = async (url) => (await b.targets()).filter((x) => x.type === 'page' && x.url === url).length;
  const touchState = `(() => {
    const log = document.querySelector('.touchlog'), err = log.nextElementSibling;
    const btn = (s) => [...document.querySelectorAll('button')].find((x) => x.textContent === s);
    const shown = (e) => !!e && !e.hidden && e.offsetParent !== null;
    return { last: log.textContent.split('\\n').pop(), err: err.textContent, errClass: err.className,
      usePassword: shown(btn('Use password')) && btn('Use password').className, tryAgain: shown(btn('Try again')) && btn('Try again').className,
      copy: shown(btn('Copy report')) };
  })()`;
  // A: switch on (the default), password not due: one Touch ID window opens by itself, cancelling it reads "Cancelled",
  // and Use password reaches the password form without asking for Touch ID again.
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
  // The window Ward opens for a page on a locked vault (the menu's locked row where the toolbar popup can't open, 0.15.2)
  // asks in the window itself: no Touch ID window. D: a dismissed prompt reads "Cancelled" over the password form; the
  // password unlocks; a lock while the window sits open shows the gate again and does not ask.
  const pageWindow = async (hash = '') => {
    const before = new Set((await b.targets()).map((x) => x.targetId));
    await sw.eval(`chrome.windows.create({ url: 'popup.html${hash}', type: 'popup', width: 380, height: 560, focused: true }).then(() => 0)`);
    const w = await b.attach((await b.waitTarget((x) => x.type === 'page' && x.url === toolbarUrl + hash && !before.has(x.targetId))).targetId);
    await w.send('Runtime.enable');
    return w;
  };
  const gateState = `(() => { const t = document.querySelector('button.touch'), e = t?.nextElementSibling;
    return { touch: t?.textContent, busy: !!t?.disabled, err: e?.textContent, errClass: e?.className, form: !!document.querySelector('input[type=password]') }; })()`;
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
  console.log('every window shows its buttons; screenshots in', OUT);
} finally {
  await b.close();
  rmSync(tree, { recursive: true, force: true });
  await front.close?.();
}
