#!/usr/bin/env node
// End to end: passkey autofill (0.7.0) through Ward's real popup, service worker and in-page menu in headless Chromium.
// The vault holds a passkey for login.test; https://login.test/passkey (scripts/testfront.mjs) asks for passkey
// autofill on its username field. Checks: Ward's menu lists the passkey first, a click signs in without a window and
// the site's key verifies the signature; the page aborting for its own button gets Ward's passkey pill, whose "Use
// passkey" signs in and whose Esc hands the request to the browser, and a page that tampers with it gets the window;
// "Use device or security key" hands the request to the browser (a virtual authenticator here); a login popover that
// closes on presses outside it (like southwest.com) still fills from the menu (/popover); locked, the menu has one
// "Ward is locked" row that opens Ward; a billing form like Skipify's fills an address and a card from the menu under
// its fields (/checkout); a blocked site, or the menus switched off in Settings > Autofill, gets no menu. Not in CI (needs
// Chromium); run it after changing page.js, bridge.js, inpage.js, menu.js or the passkey part of background.js:
//   docker run -d --name ward-vw -p 127.0.0.1:8099:80 -e I_REALLY_WANT_VOLATILE_STORAGE=true -e DOMAIN=https://vault.test \
//     -e LOGIN_RATELIMIT_MAX_BURST=100 -e LOGIN_RATELIMIT_SECONDS=1 vaultwarden/server:1.37.5
//   node scripts/e2e-passkey.mjs
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bw from '../bw.js';
import { launch, sleep } from './cdp.mjs';
import { startFront, register, VAULT } from './testfront.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM = process.env.SERVER || 'http://localhost:8099', PASSWORD = 'correct horse battery staple 42';
const SITE = 'https://login.test/passkey';
const front = await startFront({ upstream: UPSTREAM });
const b = await launch({ extensions: [root], args: front.args });
const b64 = (s) => Buffer.from(s, 'base64');

// Ward's menu sits in a closed shadow root; DevTools can still see it (pierce), and clicks go in as real input.
async function menuButtons(pg, attr = 'data-ward-menu') {
  const { root: doc } = await pg.send('DOM.getDocument', { depth: -1, pierce: true });
  const found = [];
  const text = (n) => (n.nodeType === 3 ? n.nodeValue : (n.children || []).map(text).join(' '));
  const walk = (n, inMenu) => {
    inMenu ||= !!n.attributes?.includes(attr);
    if (inMenu && n.nodeName === 'BUTTON') found.push(n);
    for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, inMenu);
  };
  walk(doc, false);
  return Promise.all(found.map(async (n) => {
    const q = (await pg.send('DOM.getBoxModel', { nodeId: n.nodeId })).model.border;
    return { text: text(n).replace(/\s+/g, ' ').trim(), x: (q[0] + q[2]) / 2, y: (q[1] + q[5]) / 2 };
  }));
}
async function openMenu(pg, sel = '#u') {
  await pg.eval(`document.activeElement?.blur(), document.querySelector('[data-ward-menu]')?.remove(), 0`);
  await pg.clickSel(sel);
  await pg.waitFor(`!!document.querySelector('[data-ward-menu]')`, 10000);
  await sleep(600); // the menu ignores clicks for 400 ms after it appears
  return menuButtons(pg);
}
// Ward's passkey pill (pill.js) at the top of the page, once it takes clicks (400 ms after it appears)
async function pillButtons(pg) {
  await pg.waitFor(`!!document.querySelector('[data-ward-pill]')`, 10000);
  await sleep(600);
  return menuButtons(pg, 'data-ward-pill');
}
const pkWindows = async () => (await b.targets()).filter((t) => t.url.includes('popup.html#pk='));

try {
  // A vault with a passkey for login.test (made with Ward's own code, as the passkey window would) and a password login.
  const email = `pk-${Date.now()}@example.com`;
  await register(UPSTREAM, email, PASSWORD);
  const l = await bw.login(UPSTREAM, email, PASSWORD, crypto.randomUUID());
  const s = { server: UPSTREAM, tokens: l.tokens };
  const made = await bw.passkeyCreate({ challenge: 'AA', rp: { name: 'Login test' }, user: { id: bw.b64u(new TextEncoder().encode('user-ben')), name: 'ben' } },
    'https://login.test', 'login.test');
  const item = { totp: '', notes: '', uris: ['https://login.test/'] };
  await bw.saveCipher(s, l.userKey, null, { ...item, name: 'Login test', username: 'ben', password: '', passkey: made.passkey });
  await bw.saveCipher(s, l.userKey, null, { ...item, name: 'Login test (password)', username: 'ann', password: 'pw-ann' });
  await bw.saveCipher(s, l.userKey, null, { ...item, name: 'ADP', username: 'adp-user', password: 'pw-adp', uris: ['https://adp.example/'] });
  await bw.saveCipher(s, l.userKey, null, { type: 4, name: 'Home', notes: '', identity: { firstName: 'Ann', lastName: 'Lee',
    address1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', email: 'ann@example.com' } });
  await bw.saveCipher(s, l.userKey, null, { type: 3, name: 'Visa', notes: '', card: { cardholderName: 'Ann Lee',
    number: '4111111111111111', expMonth: '3', expYear: '2029', code: '123' } });

  // Ward's popup (as a tab: headless Chromium has no toolbar): log in.
  const ext = new URL((await b.waitTarget((t) => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain'))).url).host;
  const p = await b.newPage(`chrome-extension://${ext}/popup.html`);
  const fill = async (sel, value) => { await p.clickSel(sel); await p.eval(`document.querySelector(${JSON.stringify(sel)}).select()`); await p.type(value); };
  await p.waitFor(`document.querySelectorAll('form input').length >= 3`);
  await fill('form input:not([type])', VAULT);
  await fill('form input[type=email]', email);
  await fill('form input[type=password]', PASSWORD);
  await p.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Log in').click()`);
  await p.waitFor(`!!document.getElementById('search')`, 30000);
  console.log('logged in');

  // 1. Passkey autofill: Ward's menu, passkey first; a click signs in with no window.
  const pg = await b.newPage(SITE);
  await pg.send('DOM.enable');
  await sleep(500);
  let rows = await openMenu(pg);
  assert.deepEqual(rows.map((r) => r.text), ['L Login test Passkey · ben', 'L Login test (password) ann', 'Use device or security key'],
    `menu rows: ${JSON.stringify(rows.map((r) => r.text))}`);
  await pg.click(rows[0].x, rows[0].y);
  const [got] = await pg.waitFor(`log.length && log`, 10000);
  assert.equal(got.how, 'autofill', JSON.stringify(got));
  assert.equal(got.user, 'user-ben', 'the passkey for ben answered');
  assert.deepEqual([got.client.type, got.client.origin], ['webauthn.get', 'https://login.test']);
  const signed = Buffer.concat([b64(got.signed.auth), nodeCrypto.createHash('sha256').update(b64(got.signed.data)).digest()]);
  assert.ok(nodeCrypto.verify('sha256', signed, { key: Buffer.from(made.result.response.publicKey, 'base64url'), format: 'der', type: 'spki' }, b64(got.signed.sig)),
    'the site verifies the signature with the passkey\'s public key');
  assert.equal((await pkWindows()).length, 0, 'no Ward window for passkey autofill');
  console.log('passkey autofill signs in from the menu');

  // 2. The site aborts autofill for its own button: the request ends, the menu goes back to passwords only, and the
  // button's (modal) request shows Ward's pill at the top of the page (no window); "Use passkey" there signs in.
  await pg.eval('log.length = 0, restart(), 0');
  await sleep(300);
  await pg.clickSel('#modal');
  await pg.waitFor(`log.some((x) => x.how === 'autofill' && x.error === 'AbortError')`, 5000);
  let pill = await pillButtons(pg);
  assert.deepEqual(pill.map((r) => r.text), ['Use passkey', ''], `pill buttons: ${JSON.stringify(pill.map((r) => r.text))}`);
  assert.equal((await pkWindows()).length, 0, 'no Ward window while the pill shows');
  await pg.click(pill[0].x, pill[0].y);
  const modal = (await pg.waitFor(`log.some((x) => x.how === 'modal') && log`, 10000)).find((x) => x.how === 'modal');
  assert.equal(modal.user, 'user-ben', `the pill signed in: ${JSON.stringify(modal)}`);
  assert.deepEqual([modal.client.type, modal.client.origin], ['webauthn.get', 'https://login.test']);
  const signedModal = Buffer.concat([b64(modal.signed.auth), nodeCrypto.createHash('sha256').update(b64(modal.signed.data)).digest()]);
  assert.ok(nodeCrypto.verify('sha256', signedModal, { key: Buffer.from(made.result.response.publicKey, 'base64url'), format: 'der', type: 'spki' }, b64(modal.signed.sig)),
    'the site verifies the pill\'s signature');
  await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
  assert.equal(await pg.eval(`!!document.querySelector('[data-ward-pill]')`), false, 'the pill is gone');
  console.log('abort ends autofill; the modal request shows the pill and one click signs in');
  rows = await openMenu(pg);
  assert.deepEqual(rows.map((r) => r.text), ['L Login test ben', 'L Login test (password) ann'], 'no passkey rows once the site aborted');

  // 2b. A page that restyles the pill gets Ward's passkey window instead; Cancel there ends the request.
  await pg.eval('log.length = 0, restart(), 0');
  await sleep(300);
  await pg.eval('document.activeElement?.blur(), 0'); // closes the menu, which covers the button
  await pg.clickSel('#modal');
  await pillButtons(pg);
  await pg.eval(`document.querySelector('[data-ward-pill]').style.opacity = '0.01', 0`);
  const win = await b.attach((await b.waitTarget((t) => t.url.includes('popup.html#pk='), 10000)).targetId);
  await win.send('Runtime.enable');
  await win.waitFor(`document.body.innerText.includes('Sign in to login.test')`);
  await win.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Cancel').click()`).catch(() => {});
  await pg.waitFor(`log.some((x) => x.how === 'modal' && x.error === 'NotAllowedError')`, 10000);
  console.log('a page that tampers with the pill gets Ward\'s window; Cancel there ends it');

  // 3. "Use device or security key": the browser's own prompt (a virtual authenticator holding another passkey).
  await pg.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await pg.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const { privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await pg.send('WebAuthn.addCredential', { authenticatorId, credential: {
    credentialId: Buffer.from('device-key').toString('base64'), isResidentCredential: true, rpId: 'login.test', signCount: 0,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), userHandle: Buffer.from('user-dev').toString('base64') } });
  await pg.eval('log.length = 0, restart(), 0');
  await sleep(300);
  rows = await openMenu(pg);
  assert.equal(rows.at(-1).text, 'Use device or security key');
  await pg.click(rows.at(-1).x, rows.at(-1).y);
  const [dev] = await pg.waitFor(`log.length && log`, 10000);
  assert.equal(dev.user, 'user-dev', `the browser's authenticator answered: ${JSON.stringify(dev)}`);
  assert.equal((await pkWindows()).length, 0, 'and no Ward window');
  console.log('"Use device or security key" hands it to the browser');
  // and Esc on the pill does the same for a modal request
  await pg.eval('log.length = 0, 0');
  await pg.clickSel('#modal');
  await pillButtons(pg);
  await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const esc = (await pg.waitFor(`log.some((x) => x.how === 'modal') && log`, 10000)).find((x) => x.how === 'modal');
  assert.equal(esc.user, 'user-dev', `Esc hands the pill's request to the browser: ${JSON.stringify(esc)}`);
  await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
  assert.equal(await pg.eval(`!!document.querySelector('[data-ward-pill]')`), false, 'the pill is gone');
  console.log('Esc on the pill hands the request to the browser');

  // 4. A login popover that closes on a press outside it (southwest.com): picking a row still fills, the popover stays.
  const pop = await b.newPage('https://login.test/popover');
  await pop.send('DOM.enable');
  await sleep(500);
  rows = await openMenu(pop);
  const ann = rows.find((r) => r.text.endsWith('ann'));
  await pop.click(ann.x, ann.y);
  await pop.waitFor(`document.getElementById('u')?.value === 'ann'`, 5000);
  assert.deepEqual(await pop.eval(`[document.getElementById('p').value, document.activeElement.id]`), ['pw-ann', 'p'],
    'the popover kept its fields and Ward filled them');
  console.log('a popover that closes on outside presses still fills from the menu');

  // 4-. Sign in after a fill (0.22.0): a pick from the menu fills, then signin.js (injected only now, 0.23.1) submits.
  const si = await b.newPage(SITE);
  await si.send('DOM.enable');
  await sleep(500);
  rows = await openMenu(si);
  const siAnn = rows.find((r) => r.text.endsWith('ann'));
  await si.click(siAnn.x, siAnn.y);
  await si.waitFor(`window.sent === 1`, 5000);
  assert.deepEqual(await si.eval(`[document.getElementById('u').value, document.getElementById('p').value, window.sent]`), ['ann', 'pw-ann', 1],
    'the pick filled and signed in once');
  await si.close();
  console.log('sign in after a fill from the menu: the submit rules arrive with the fill');

  // 4a. Keyboard-first (0.18.0): the first row starts highlighted, ArrowDown/ArrowUp move it, Enter fills it; the page
  // sees none of those keys and focus stays in the field. Typing drops the highlight, so Enter goes to the page again.
  const press = async (key, code, vk, text) => {
    await pop.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...(text && { text }) });
    await pop.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  };
  const down = () => press('ArrowDown', 'ArrowDown', 40), up = () => press('ArrowUp', 'ArrowUp', 38), enter = () => press('Enter', 'Enter', 13, '\r');
  await pop.eval(`document.getElementById('u').value = document.getElementById('p').value = '', window.seen = [],
    document.addEventListener('keydown', (e) => seen.push(e.key)), 0`);
  rows = await openMenu(pop);
  const annAt = rows.findIndex((r) => r.text.endsWith('ann'));
  assert.ok(annAt >= 0, `keyboard menu rows: ${JSON.stringify(rows.map((r) => r.text))}`);
  await up(); // wraps to the last row, then back down to the first
  await down();
  for (let i = 0; i < annAt; i++) await down();
  await enter();
  await pop.waitFor(`document.getElementById('u').value === 'ann'`, 5000);
  await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
  assert.deepEqual(await pop.eval(`[document.getElementById('p').value, seen.length, !!document.querySelector('[data-ward-menu]')]`),
    ['pw-ann', 0, false], 'Enter filled the highlighted login; the page saw no arrow or Enter keys; the menu closed');
  rows = await openMenu(pop);
  await pop.type('x');
  await enter();
  await sleep(300);
  assert.deepEqual(await pop.eval(`[document.getElementById('u').value, document.activeElement.id, seen.at(-1)]`), ['annx', 'u', 'Enter'],
    'after typing, Enter goes to the page and fills nothing; focus never left the field');
  await down();
  await press('Escape', 'Escape', 27);
  await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
  assert.equal(await pop.eval(`!!document.querySelector('[data-ward-menu]')`), false, 'Esc closes the menu');
  console.log('keyboard: arrows and Enter fill from the menu; typing and Esc leave the page in charge');

  // 4b. Shadow DOM web-component login form (like aa.com's <adc-text-input> + <adc-button>): autofocus does not pop
  // the menu on its own; clicking the shadow input opens Ward's menu, picking a row fills both shadow fields and enables Submit.
  const sh = await b.newPage('https://login.test/shadow');
  await sh.send('DOM.enable');
  await sleep(500);
  assert.equal(await sh.eval(`!!document.querySelector('[data-ward-menu]')`), false, 'autofocus inside shadow DOM does not pop menu');
  const shBox = await sh.eval(`(() => { const r = document.getElementById('username').shadowRoot.querySelector('input').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await sh.click(shBox.x, shBox.y);
  await sh.waitFor(`!!document.querySelector('[data-ward-menu]')`, 10000);
  await sleep(600);
  rows = await menuButtons(sh);
  const shAnn = rows.find((r) => r.text.endsWith('ann'));
  assert.ok(shAnn, `shadow DOM menu rows: ${JSON.stringify(rows.map((r) => r.text))}`);
  await sh.click(shAnn.x, shAnn.y);
  await sh.waitFor(`document.getElementById('password').value === 'pw-ann'`, 5000);
  assert.deepEqual(await sh.eval(`[document.getElementById('username').value, document.getElementById('password').value, document.getElementById('submit').disabled]`),
    ['ann', 'pw-ann', false], 'shadow DOM inputs filled and submit button enabled');
  await sh.close();
  console.log('shadow DOM web-component login fills from the menu');

  // 5. A billing form like Skipify's paylink (floating labels, autocomplete="off", a state <select>): the menu under
  // "First name" lists the identity and a click fills the address; under "Card number" the card, and a click fills it.
  const co = await b.newPage('https://login.test/checkout');
  await co.send('DOM.enable');
  await sleep(500);
  rows = await openMenu(co, '#fn');
  assert.deepEqual(rows.map((r) => r.text), ['Home Ann Lee · Austin'], `address menu: ${JSON.stringify(rows.map((r) => r.text))}`);
  await co.click(rows[0].x, rows[0].y);
  await co.waitFor(`document.getElementById('zip').value === '78701'`, 5000);
  assert.deepEqual(await co.eval(`[...document.querySelectorAll('input, select')].map((i) => i.value)`),
    ['Ann', 'Lee', '1 Main St', 'Austin', 'TX', '78701', '', '', ''], 'the address filled, the card fields left alone');
  rows = await openMenu(co, '#cn');
  assert.deepEqual(rows.map((r) => r.text), ['Visa Visa •••• 1111 · 03/29'], `card menu: ${JSON.stringify(rows.map((r) => r.text))}`);
  await co.click(rows[0].x, rows[0].y);
  await co.waitFor(`document.getElementById('cvc').value === '123'`, 5000);
  assert.deepEqual(await co.eval(`['cn', 'exp'].map((id) => document.getElementById(id).value)`), ['4111111111111111', '03/29']);
  console.log('address and card forms fill from the in-page menu');
  await co.close();
  await pop.send('Page.bringToFront');

  // 6. Locked: the menu shows one "Ward is locked" row; picking it opens Ward (the toolbar popup, or a window).
  await p.eval(`document.querySelector('button[title="Lock all vaults"]').click()`);
  await sleep(500);
  await pop.goto('https://login.test/popover');
  await sleep(500);
  rows = await openMenu(pop);
  assert.deepEqual(rows.map((r) => r.text), ['Ward is locked Unlock to fill your logins'], `locked menu: ${JSON.stringify(rows.map((r) => r.text))}`);
  const before = new Set((await b.targets()).map((t) => t.targetId));
  await pop.click(rows[0].x, rows[0].y);
  const unlockWin = await b.attach((await b.waitTarget((t) => !before.has(t.targetId) && /popup\.html$/.test(t.url), 10000)).targetId);
  console.log('locked: the menu says so and its row opens Ward');

  // 7. Unlocked in the window that row opened, a click on the same (still focused) field lists the logins: no reload.
  await unlockWin.send('Runtime.enable');
  await unlockWin.waitFor(`!!document.querySelector('input[type=password]')`);
  await unlockWin.clickSel('input[type=password]');
  await unlockWin.type(PASSWORD);
  await unlockWin.eval(`[...document.querySelectorAll('button')].find((x) => x.textContent === 'Unlock').click()`);
  await unlockWin.waitFor(`!!document.getElementById('search')`, 30000);
  await pop.send('Page.bringToFront');
  await sleep(300);
  await pop.clickSel('#u');
  await pop.waitFor(`!!document.querySelector('[data-ward-menu]')`, 10000);
  await sleep(600);
  rows = await menuButtons(pop);
  assert.ok(rows.some((r) => r.text.endsWith('ann')), `unlocked menu without a reload: ${JSON.stringify(rows.map((r) => r.text))}`);
  console.log('unlocked: the menu lists logins again without a reload');

  // 8. Settings > Autofill (0.11.0): the page scripts are registered from the switches. A blocked site gets none
  // (excludeMatches), so no menu; with both menus off only inpage.js runs on pages; switched back on, the menu returns.
  // Storage calls go through the popup tab p: the unlock window above is the toolbar popup where Chrome can open it,
  // and that closes (as it should) once the page takes focus back, so its DevTools session is gone by now.
  const setLocal = (o) => p.eval(`chrome.storage.local.set(${JSON.stringify(o)}).then(() => true)`);
  const scripts = async () => { await sleep(300); return p.eval(`chrome.scripting.getRegisteredContentScripts().then((s) => JSON.stringify(s.map((x) => [x.js, x.excludeMatches || []])))`); };
  const noMenu = async (why) => {
    await pop.goto('https://login.test/popover');
    await sleep(500);
    await pop.clickSel('#u');
    await sleep(1500);
    assert.equal(await pop.eval(`!!document.querySelector('[data-ward-menu]')`), false, why);
  };
  await setLocal({ blockedSites: ['login.test'] });
  assert.equal(await scripts(), JSON.stringify([[['inpage.js', 'menu.js'], ['*://*.login.test/*']]]));
  await noMenu('no menu on a blocked site');
  await setLocal({ blockedSites: [], menuLogins: false, menuForms: false });
  assert.equal(await scripts(), JSON.stringify([[['inpage.js'], []]]));
  await noMenu('no menu with the menus turned off');
  await setLocal({ menuLogins: true, menuForms: true });
  assert.equal(await scripts(), JSON.stringify([[['inpage.js', 'menu.js'], []]]));
  await pop.goto('https://login.test/popover');
  await sleep(500);
  rows = await openMenu(pop);
  assert.ok(rows.some((r) => r.text.endsWith('ann')), `menu back on: ${JSON.stringify(rows.map((r) => r.text))}`);
  console.log('Settings > Autofill: blocked sites and the menu switches decide which page scripts run');

  // 9. Sign-in cards (0.13.0): a form naming adp.example gets the ADP login only on a trusted app's page; elsewhere the
  // page's own logins, as if the attribute weren't there.
  const names = (r) => r.map((x) => x.text);
  await pop.goto('https://login.test/card');
  await sleep(500);
  rows = await openMenu(pop, '#cu');
  assert.ok(!names(rows).some((t) => t.includes('adp-user')) && names(rows).some((t) => t.endsWith('ann')), `untrusted page names a site: ${JSON.stringify(names(rows))}`);
  await setLocal({ cardApps: ['https://login.test'] });
  await pop.goto('https://login.test/card');
  await sleep(500);
  rows = await openMenu(pop, '#cu');
  assert.deepEqual(names(rows), ['A ADP adp-user'], `trusted app: ${JSON.stringify(names(rows))}`);
  await pop.click(rows[0].x, rows[0].y);
  await pop.waitFor(`document.getElementById('cp').value === 'pw-adp'`, 5000);
  assert.equal(await pop.eval(`document.getElementById('cu').value`), 'adp-user');
  await setLocal({ cardApps: null });
  console.log('sign-in cards: a trusted app\'s card fills the site it names; an untrusted page can\'t name one');
  // 10. The generator's Fill (0.14.1): fills the page's password field, keeps the value on the clipboard, and counts as
  // typed, so submitting the sign-in form gets Ward's save offer (a new login for a username the vault doesn't hold).
  const gp = await b.newPage('https://login.test/');
  await gp.send('DOM.enable');
  await sleep(500);
  await gp.clickSel('#u');
  await gp.type('newbie@example.com');
  await gp.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
  await p.eval('location.reload(), 0'); // the popup reads the active tab as it starts: the sign-in page
  await p.waitFor(`!!document.getElementById('search')`, 30000);
  await p.eval(`document.querySelector('button[title="Generator"]').click(), 0`);
  await p.waitFor(`!![...document.querySelectorAll('.genpanel button')].find((x) => x.textContent === 'Fill')`, 10000);
  const generated = await p.eval(`document.querySelector('.genout').textContent`);
  await p.send('Page.bringToFront'); // the real popup has focus, which the clipboard write needs
  await p.eval(`[...document.querySelectorAll('.genpanel button')].find((x) => x.textContent === 'Fill').click(), 0`);
  await gp.waitFor(`document.getElementById('p').value.length > 0`, 5000);
  assert.equal(await gp.eval(`document.getElementById('p').value`), generated.trim(), 'Fill put the generated password in the field');
  assert.equal(await p.eval(`navigator.clipboard.readText().catch((e) => String(e))`), generated.trim(), 'and on the clipboard');
  await gp.send('Page.bringToFront');
  await gp.clickSel('button');
  await gp.waitFor(`!!document.querySelector('[data-ward-save]')`, 15000);
  console.log('generator Fill: the page\'s field and the clipboard hold the password; submitting offers to save it');
  console.log('passkey autofill e2e ok');
} finally {
  await b.close();
  front.close();
}
process.exit(0);
