// End to end: the keyboard-first in-page menu (0.18.0) in headless Chromium, on preview/ward-inpage.html (the real
// inpage.js and menu.js with sample logins; no Vaultwarden needed). Checks: a script's synthetic Enter does nothing;
// arrows move the highlight (wrapping) and Enter fills that login while the page sees none of those keys; after typing,
// Enter goes to the page (submit) and focus never leaves the field; ArrowDown brings the highlight back; Esc closes; an
// Enter right as the menu appears goes to the page; a menu the page covers closes on Enter and fills nothing.
// Run after touching menu.js or inpage.js: node scripts/e2e-keyboard.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [join(root, 'scripts', 'preview.mjs')], { stdio: 'ignore' });
const b = await launch();
const pg = await b.newPage(pathToFileURL(join(root, 'preview', 'ward-inpage.html')).href);
await sleep(500);
const press = async (key, vk, text) => { await pg.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: vk, ...(text && { text }) });
  await pg.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: vk }); };
await pg.eval(`window.seen = []; document.addEventListener('keydown', (e) => seen.push(e.key)); document.querySelector('form').addEventListener('submit', () => seen.push('submit')); 0`);
const u = `document.querySelector('[name=username]')`, p = `document.querySelector('[name=password]')`;
const open = async () => { await pg.eval(`document.activeElement?.blur(), 0`); await pg.clickSel('[name=username]'); await pg.waitFor(`!!document.querySelector('[data-ward-menu]')`, 5000); await sleep(600); };
// untrusted keys do nothing
await open();
await pg.eval(`${u}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), 0`);
await sleep(200);
assert.equal(await pg.eval(`${u}.value`), '', 'synthetic Enter fills nothing'); await pg.eval('seen.length = 0, 0');
await press('ArrowUp', 38); await press('ArrowDown', 40); await press('ArrowDown', 40); await press('ArrowDown', 40);
await press('Enter', 13, '\r');
await pg.waitFor(`${u}.value === 'ann@example.com'`, 3000);
await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
assert.deepEqual(await pg.eval(`[${p}.value, seen, !!document.querySelector('[data-ward-menu]')]`), ['pw3', [], false]);
// typing drops the highlight: Enter goes to the page (submit), focus stays
await open();
await pg.type('x');
await press('Enter', 13, '\r');
await sleep(300);
assert.deepEqual(await pg.eval(`[${u}.value, document.activeElement.name, seen]`), ['ann@example.comx', 'username', ['Enter', 'submit']]);
await press('ArrowDown', 40); // highlight back on the first row
await press('Enter', 13, '\r');
await pg.waitFor(`${u}.value === 'ann.lee'`, 3000);
await open();
await press('Escape', 27);
await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
assert.equal(await pg.eval(`!!document.querySelector('[data-ward-menu]')`), false, 'Esc closes');
// too soon after showing: Enter goes to the page
await pg.eval(`document.activeElement?.blur(), seen.length = 0, 0`); await pg.clickSel('[name=username]'); await pg.waitFor(`!!document.querySelector('[data-ward-menu]')`, 5000);
await press('Enter', 13, '\r'); await sleep(200);
assert.deepEqual(await pg.eval(`[${u}.value, seen]`), ['ann.lee', ['Enter', 'submit']], 'an Enter right as the menu appears submits the page');
// covered menu: Enter closes it, fills nothing
await sleep(600);
await pg.eval(`(() => { const d = document.createElement('div'); d.id = 'cover'; d.style.cssText = 'position:fixed;inset:0;z-index:2147483647'; document.documentElement.append(d); seen.length = 0; ${u}.value = ''; })(), 0`); await sleep(300);
await press('Enter', 13, '\r'); await sleep(200);
await sleep(150); // a closed menu or pill fades out over 100 ms (0.23.0)
assert.deepEqual(await pg.eval(`[${u}.value, !!document.querySelector('[data-ward-menu]')]`), ['', false], 'covered: closes, fills nothing');
console.log('keyboard menu ok');
process.exit(0);
