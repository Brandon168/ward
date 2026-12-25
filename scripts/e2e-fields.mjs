#!/usr/bin/env node
// End to end: which fields get Ward's in-page menu, in headless Chromium with the real extension and a made-up open
// vault (no Vaultwarden needed). Small sign-in pages, each a way real sites differ: vague names with a telling label or
// placeholder, a mislabelled password, a field between username and password, scrollers, a cursor the page places itself.
// Checks too that a page's own focus shows only the hint (no login named, nothing filled, Enter left to the page), that a
// real press on it opens the list, and that sign-up, search, one-time code and other sites' fields stay quiet.
// Run after touching menu.js or loginFields in inpage.js: node scripts/e2e-fields.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, shadowButtons } from './cdp.mjs';

const root = process.env.WARD || join(dirname(fileURLToPath(import.meta.url)), '..');
const pw = '<input id=p type=password name=pass>';
const PAGES = {
  '/plain': `<form><input id=u name=username>${pw}<button>Log in</button></form>`,
  '/label': '<form><label for=u>Email or mobile number</label><input id=u name=f1><button>Next</button></form>',
  '/placeholder': '<form><input id=u name=f1 placeholder="User ID"><input name=f2><button>Next</button></form>',
  '/identifier': '<form><input id=u name=identifier><button>Next</button></form>',
  '/between': `<form><input id=u name=email><input id=c name=captcha>${pw}<button>Log in</button></form>`,
  '/login/new-password': '<form><input id=u name=username><input id=p type=password autocomplete=new-password><button>Log in</button></form>',
  '/shown': '<form><input id=u name=username><input id=p type=text autocomplete=current-password><button>Log in</button></form>',
  '/carousel': `<form><input id=u name=username>${pw}</form><div id=s style="width:100px;overflow:auto"><div style="width:9000px">x</div></div>
    <script>setInterval(() => { s.scrollLeft += 3; }, 50)</script>`,
  '/scrolls': `<div style="height:500px"></div><form><input id=u name=username>${pw}</form><div style="height:3000px"></div>
    <script>u.onfocus = () => setTimeout(() => scrollTo({ top: 300, behavior: 'smooth' }), 150)</script>`,
  '/auto': `<form onsubmit="window.sent = 1; return false"><input id=u name=username>${pw}<button>Log in</button></form>
    <script>setTimeout(() => u.focus(), 200)</script>`,
  '/signup': '<form><input id=u name=username><input id=p type=password autocomplete=new-password><button>Join</button></form>',
  '/login/change': '<form><input id=p type=password autocomplete=new-password><input type=password autocomplete=new-password></form>',
  // one-time code pages: masked or plain one-digit boxes, boxes with no maxlength, one wide box; and a real password marked as a code
  '/code/masked': `<form><label for=u>Enter code</label>${'<input type=password maxlength=1 style="width:50px">'.repeat(6).replace('<input', '<input id=u')}</form>`,
  '/code/login': `<form>${'<input name=loginOtp maxlength=1 style="width:50px">'.repeat(6).replace('<input', '<input id=u')}</form>`,
  '/code/narrow': `<form>${'<input type=password name=login style="width:50px">'.repeat(6).replace('<input', '<input id=u')}</form>`,
  '/code/wide': '<form><label for=u>One-time password</label><input id=u type=password name=login></form>',
  '/code/auto': '<form><input id=u type=password maxlength=1 style="width:50px" autofocus></form>',
  '/code/not': '<form><input id=u name=username autocomplete=one-time-code><input id=p type=password name=password autocomplete=one-time-code></form>',
  '/ignore': '<form><input id=p type=password data-ward-ignore autofocus><button>Unlock</button></form>',
  '/search': '<form><input id=u name=q autofocus></form>',
};
const server = createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' })
  .end(`<!doctype html><meta charset=utf-8><body style="padding:40px">${PAGES[new URL(q.url, 'http://x').pathname] || ''}`));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const at = `http://127.0.0.1:${server.address().port}`, other = `http://localhost:${server.address().port}`;
const menu = `!!document.querySelector('[data-ward-menu]')`, LIST = ['T Test login ann'], HINT = ['Fill with Ward'];
const labels = async (pg) => (await shadowButtons(pg)).map((x) => x.text);
const press = async (pg) => { const [r] = await shadowButtons(pg); await pg.click(r.x, r.y); };
const cases = []; // [name, path, run, { base, locked }]
const pressed = (path, sel, want, base) => cases.push([`${path} ${sel}: ${want ? 'menu' : 'quiet'}${base ? ' (another site)' : ''}`, path, async (pg) => {
  await pg.clickSel(sel);
  await sleep(1200);
  assert.deepEqual(await labels(pg), want ? LIST : []);
}, { base }]);
for (const [path, ...sels] of [['/plain', '#u', '#p'], ['/label', '#u'], ['/placeholder', '#u'], ['/identifier', '#u'], ['/between', '#u', '#p'],
  ['/login/new-password', '#u', '#p'], ['/shown', '#u', '#p'], ['/carousel', '#u', '#p'], ['/scrolls', '#u'], ['/code/not', '#p']]) for (const s of sels) pressed(path, s, true);
for (const [path, s, base] of [['/between', '#c'], ['/signup', '#p'], ['/login/change', '#p'], ['/search', '#u'], ['/ignore', '#p'], ['/code/masked', '#u'], ['/code/login', '#u'], ['/code/narrow', '#u'], ['/code/wide', '#u'], ['/plain', '#u', other]]) pressed(path, s, false, base);
cases.push(['/auto: the hint only; Enter is the page\'s; a press opens the list, a pick fills', '/auto', async (pg) => {
  await pg.waitFor(menu, 4000);
  await sleep(700);
  assert.deepEqual(await labels(pg), HINT);
  await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  assert.deepEqual(await pg.eval('[window.sent, u.value + p.value]'), [1, ''], 'Enter submits the page and fills nothing');
  await press(pg);
  await sleep(800);
  assert.deepEqual([await labels(pg), await pg.eval('u.value + p.value')], [LIST, ''], 'the press opens the list and fills nothing');
  await press(pg);
  await pg.waitFor(`u.value === 'ann' && p.value === 'pw-ann'`, 3000);
}]);
cases.push(['/auto: Esc closes the hint; the page focusing again does not bring it back', '/auto', async (pg) => {
  await pg.waitFor(menu, 4000);
  await pg.key('Escape', 'Escape', 27);
  await sleep(200);
  await pg.eval('u.blur(), u.focus(), 0');
  await sleep(900);
  assert.equal(await pg.eval(menu), false);
}]);
cases.push(['/auto: a script press on the hint does nothing', '/auto', async (pg) => {
  await pg.waitFor(menu, 4000);
  await sleep(700);
  await pg.eval(`document.querySelector('[data-ward-menu]').click(), 0`);
  await sleep(500);
  assert.deepEqual(await labels(pg), HINT);
}]);
for (const [path, base] of [['/search'], ['/code/auto'], ['/ignore'], ['/auto', other]]) cases.push([`${path}: the page's focus stays quiet${base ? ' (another site)' : ''}`, path,
  async (pg) => { await sleep(1200); assert.equal(await pg.eval(menu), false); }, { base }]);
cases.push(['/auto, locked: the hint says so', '/auto', async (pg) => { await pg.waitFor(menu, 4000); assert.deepEqual(await labels(pg), ['Ward is locked']); }, { locked: true }]);

// Right-click > Fill username here / Fill password here (fillHere, as background.js calls it: a native menu can't be
// opened headless) after a real right-click on a field Ward doesn't take for a login field.
const here = (name, path, sel, item, value, masked, want, base) => cases.push([`right-click: ${name}`, path, async (pg, vault) => {
  const p = await pg.eval(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.x + 9, y: r.y + 9 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await pg.send('Input.dispatchMouseEvent', { type, ...p, button: 'right', clickCount: 1 });
  const done = await vault.eval(`(async () => { const { fillHere } = await import('./autofill.js'); const tab = (await chrome.tabs.query({})).find((t) => t.url?.includes('${path}'));
    return fillHere(tab.id, 0, ${JSON.stringify(item)}, null, '${value}', async () => true, ${masked}); })()`);
  assert.deepEqual([done, await pg.eval(`[...document.querySelectorAll('input')].map((i) => i.value).join('|')`)], want);
}, { base }]);
const mine = { uris: [`${at}/`] };
here('a username into an unknown field only', '/between', '#c', mine, 'ann', false, [true, '|ann|']);
here('a password into the password field only', '/plain', '#p', mine, 'pw-ann', false, [true, '|pw-ann']);
here('a hidden password stays out of a text field', '/plain', '#u', mine, 'pw-ann', true, [false, '|']);
here('nothing on another site', '/plain', '#p', mine, 'pw-ann', false, [false, '|'], other);

// Focus needs the front tab, so cases share the work over a few browsers, one tab at a time in each.
let failed = 0;
const total = cases.length;
await Promise.all(Array.from({ length: +process.env.BROWSERS || 3 }, async () => {
  const b = await launch({ extensions: [root] });
  try {
    const ext = new URL((await b.waitTarget((t) => t.type === 'service_worker' && t.url.endsWith('background.js'))).url).host;
    const vault = await b.newPage(`chrome-extension://${ext}/offscreen.html`); // an extension page, for its storage
    const list = JSON.stringify([{ id: 'i1', type: 1, name: 'Test login', username: 'ann', password: 'pw-ann', uris: [`${at}/`] }]);
    await vault.eval(`chrome.storage.local.set({ accounts: [{ id: 'a1', label: 'Test', server: 'http://127.0.0.1:1', email: 'ann@example.com' }] })`);
    for (let c; (c = cases.shift());) {
      const [name, path, run, { base = at, locked } = {}] = c;
      await vault.eval(locked ? `chrome.storage.session.remove(['a1:key', 'a1:list'])`
        : `chrome.storage.session.set({ 'a1:key': btoa('x'.repeat(64)), 'a1:list': ${JSON.stringify(list)} })`);
      const pg = await b.newPage(base + path);
      try { await sleep(250); await run(pg, vault); console.log('ok  ', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message.replace(/\s+/g, ' ').slice(0, 160)); }
      await pg.close();
    }
  } finally { await b.close(); }
}));
server.close();
console.log(failed ? `${failed} of ${total} failed` : 'login fields ok');
process.exit(failed ? 1 : 0);
