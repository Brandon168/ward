#!/usr/bin/env node
// The one-time code on the next page (0.20.0): otp.js in real Chromium pages, with chrome.runtime stubbed to answer
// the code as background.js would. Which field it fills (one-time-code, one labelled code field, one-digit boxes), what
// it leaves alone (a page still showing a password, an email or SMS code, a field already typed in), and a page
// that swaps its sign-in form for the code step after the fill.   node scripts/e2e-otp.mjs
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const otp = readFileSync(join(root, 'otp.js'), 'utf8');
const boxes = (n) => Array.from({ length: n }, (_, i) => `<input type="text" inputmode="numeric" maxlength="1" aria-label="Digit ${i + 1}">`).join('');
const PAGES = {
  named: ['<input name="otp" autocomplete="one-time-code">', '123456'],
  split: [boxes(6), '1,2,3,4,5,6'],
  labelled: ['<label for="c">Authentication code</label><input id="c" name="user[otp_attempt]" maxlength="6">', '123456'],
  password: ['<input name="user"><input type="password" name="pw"><input autocomplete="one-time-code">', ''],
  email: ['<label for="e">Enter the code we emailed you</label><input id="e" name="email_code">', ''],
  sms: ['<input name="sms_code" autocomplete="one-time-code" aria-label="SMS code">', ''],
  typed: ['<input autocomplete="one-time-code" value="9">', '9'],
  promo: ['<input name="promo_code" placeholder="Promo code"><input name="totp" placeholder="6-digit code">', ',123456'],
  swap: ['<form id="f"><input name="user"><input type="password" name="pw"></form><script>setTimeout(() => (document.getElementById("f").innerHTML = \'<label>Two-factor code <input name="code"></label>\'), 600)</script>', '123456'],
};
const html = (body) => `<!doctype html><body><script>window.chrome = { runtime: { sendMessage: async (m) => (window.asked = m, { code: '123456' }) } };</script>
${body}<script>${otp}</script></body>`;
const server = createServer((req, res) => res.end(html(PAGES[req.url.slice(1)]?.[0] || ''))).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const b = await launch();
let failed = false;
try {
  for (const [name, [, want]] of Object.entries(PAGES)) {
    const p = await b.newPage(`http://127.0.0.1:${server.address().port}/${name}`);
    await sleep(200);
    await p.eval('wardOtpWatch(5000)');
    await sleep(name === 'swap' ? 1200 : 500);
    const got = await p.eval(`[...document.querySelectorAll('input:not([type=password]):not([name=user])')].map((i) => i.value).join(',')`);
    console.log(got === want ? `${name} ok` : (failed = true, `FAIL ${name}: got "${got}", want "${want}"`));
    await p.close?.();
  }
} finally {
  await b.close();
  server.close();
}
process.exit(failed ? 1 : 0);
