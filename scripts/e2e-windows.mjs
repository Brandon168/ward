#!/usr/bin/env node
// End to end: every window Ward opens for a page shows all of its content, buttons included (0.14.6). Headed Chromium
// (needs a display: xvfb-run) has no window manager here, so no title bar: FRAME (28px, macOS's) is simulated, as
// the window's outer height minus its inner one, as it is in Chrome on macOS: a window opened at the sizes
// background.js asks for is that much shorter inside. Checks, for each view: the last button is inside the window, and the window fitted
// itself to the content. Screenshots go to OUT (default /tmp/ward-windows). Not in CI (needs Chromium and a display):
// REPORTED=0 makes the page's outerHeight lie, as a browser whose window frame the page can't see would (Vivaldi?).
// Also (0.15.0): the toolbar popup asks for Touch ID by itself on a locked vault, and the gate's Use password skips it.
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
writeFileSync(join(tree, 'frame-shim.js'), `{ const w = chrome.windows, get = w.getCurrent.bind(w), update = w.update.bind(w);
  Object.defineProperty(window, 'outerHeight', { get: () => innerHeight + ${REPORTED} });
  w.getCurrent = async (...a) => { const x = await get(...a); return { ...x, height: x.height + ${FRAME} }; };
  w.update = (id, o, ...a) => update(id, o.height ? { ...o, height: o.height - ${FRAME} } : o, ...a); }
{ // No authenticator here, so the Touch ID request never shows its system sheet (it waits out touch.js's 60 s timeout):
  // the unlock window's request is rejected after 4 s with NotAllowedError, as a dismissed sheet is.
  const cget = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = (o) => location.hash !== '#touch=unlock' ? cget(o) : new Promise((ok, no) => setTimeout(() =>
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
  const lock = () => sw.eval(`chrome.storage.session.remove(${JSON.stringify([`${accountId}:key`, `${accountId}:list`])})`);
  const toolbarUrl = `chrome-extension://${ext}/popup.html`;
  const openToolbar = async () => { // the toolbar popup, as the toolbar icon opens it; returns its target id
    const before = new Set((await b.targets()).map((x) => x.targetId));
    await sw.eval(`chrome.windows.getAll({ windowTypes: ['normal'] }).then((ws) => chrome.action.openPopup({ windowId: ws[0].id })).then(() => 0)`);
    return (await b.waitTarget((x) => x.type === 'page' && x.url === toolbarUrl && !before.has(x.targetId))).targetId;
  };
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
  console.log('every window shows its buttons; screenshots in', OUT);
} finally {
  await b.close();
  rmSync(tree, { recursive: true, force: true });
  await front.close?.();
}
