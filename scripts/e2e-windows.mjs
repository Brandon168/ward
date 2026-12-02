#!/usr/bin/env node
// End to end: every window Ward opens for a page shows all of its content, buttons included (0.14.6). Headed Chromium
// (needs a display: xvfb-run) has no window manager here, so no title bar: FRAME (28px, macOS's) is simulated, as
// the window's outer height minus its inner one, as it is in Chrome on macOS: a window opened at the sizes
// background.js asks for is that much shorter inside. Checks, for each view: the last button is inside the window, and the window fitted
// itself to the content. Screenshots go to OUT (default /tmp/ward-windows). Not in CI (needs Chromium and a display):
// REPORTED=0 makes the page's outerHeight lie, as a browser whose window frame the page can't see would (Vivaldi?).
//   xvfb-run -a node scripts/e2e-windows.mjs            (Vaultwarden as in e2e-passkey.mjs; ROOT=<dir> tests another tree)
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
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
  w.update = (id, o, ...a) => update(id, o.height ? { ...o, height: o.height - ${FRAME} } : o, ...a); }`);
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
  console.log('every window shows its buttons; screenshots in', OUT);
} finally {
  await b.close();
  rmSync(tree, { recursive: true, force: true });
  await front.close?.();
}
