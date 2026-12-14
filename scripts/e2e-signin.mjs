#!/usr/bin/env node
// Sign in after a fill (0.22.0): inpage.js's bwliteFill with submit on (and signin.js, which it asks for), in real Chromium pages. Which forms it signs
// in (a plain sign-in form, the username step of a two-step page, a formless page with a "Sign in" button, a button
// the page enables after the input) and which it leaves alone (fill only asked, a search box, sign-up forms, another
// required field empty, no sign-in button, a page that clears the password).   node scripts/e2e-signin.mjs
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const inpage = readFileSync(join(root, 'inpage.js'), 'utf8'), signin = readFileSync(join(root, 'signin.js'), 'utf8');
const F = '<form onsubmit="event.preventDefault(); window.sent = (window.sent || 0) + 1">';
const UP = '<input name="user"><input type="password" name="pw" id="p">';
// [page body, submit asked for, sign-ins wanted]
const PAGES = {
  form: [`${F}${UP}<button>Sign in</button></form>`, true, 1],
  fillOnly: [`${F}${UP}<button>Sign in</button></form>`, false, 0],
  usernameStep: [`${F}<input type="email" name="email"><button>Next</button></form>`, true, 1],
  search: [`${F}<input name="q"><button>Search</button></form>`, true, 0],
  signUp: [`${F}${UP}<input type="password" name="pw2"><button>Sign in</button></form>`, true, 0],
  createAccount: [`${F}${UP}<button>Create account</button></form>`, true, 0],
  deleteAccount: [`${F}<input type="password" name="password"><button type="submit">Delete account</button></form>`, true, 0],
  disable2fa: [`${F}<input type="password" name="password"><button type="submit">Disable 2FA</button></form>`, true, 0],
  confirmTransfer: [`${F}<input type="password" name="password"><button type="submit">Confirm transfer</button></form>`, true, 0],
  required: [`${F}${UP}<input name="captcha" required><button>Sign in</button></form>`, true, 0],
  noButton: [`${F}${UP}</form>`, true, 0],
  formless: [`<div><div>${UP}</div><div role="button" onclick="window.sent = 1">Sign in</div></div>`, true, 1],
  formlessOther: [`<div>${UP}<button onclick="window.sent = 1">Show password</button></div>`, true, 0],
  lateEnable: [`${F}${UP}<button id="b" disabled>Log in</button></form><script>p.addEventListener('input', () => setTimeout(() => (b.disabled = false), 300))</script>`, true, 1],
  // the page clears the password in its own input handler, before the fill's snapshot (#1905)
  clearedAtOnce: [`${F}${UP}<button>Sign in</button></form><script>p.addEventListener('input', () => (p.value = ''))</script>`, true, 0],
  // a required radio group with one option checked is answered (#1908)
  radioAnswered: [`${F}${UP}<input type="radio" name="r" value="a" required checked><input type="radio" name="r" value="b" required><button>Sign in</button></form>`, true, 1],
  // a formless page's header "Sign in" link before the fields is not its button (#1907)
  formlessHeader: [`<div><div><div><button onclick="window.sent = 9">Sign in</button></div><div><div>${UP}</div></div></div></div>`, true, 0],
  // a formless field in a shadow root: its own root's button (#1907)
  formlessShadow: [`<div><x-login id="x"></x-login></div><button onclick="window.sent = 9">Sign in</button><script>const r = x.attachShadow({ mode: 'open' }); r.innerHTML = '<input name="user"><input type="password" id="p"><div role="button">Sign in</div>'; r.querySelector('[role=button]').onclick = () => (window.sent = 1);</script>`, true, 1],
  // nested shadow roots: the outer root's button after the inner host, not one before it (review of #1907)
  formlessNested: [`<x-outer id="o"></x-outer><script>const o2 = o.attachShadow({ mode: 'open' }); o2.innerHTML = '<div><button>Sign in</button></div><x-login></x-login><div role="button">Sign in</div>'; o2.querySelector('button').onclick = () => (window.sent = 9); o2.querySelector('[role=button]').onclick = () => (window.sent = 1); o2.querySelector('x-login').attachShadow({ mode: 'open' }).innerHTML = '<input name="user"><input type="password" id="p">';</script>`, true, 1],
  cleared: [`${F}${UP}<button>Sign in</button></form><script>p.addEventListener('change', () => setTimeout(() => (p.value = ''), 20))</script>`, true, 0],
};
const html = (body) => `<!doctype html><body><script>window.chrome = { runtime: { id: 'x', sendMessage: async (m) => (m.wardSignIn && setTimeout(window.wardSignInJs, 20), null), onMessage: { addListener() {} } } };
window.wardSignInJs = () => { ${signin} }; // background.js injects signin.js into the frame (a round trip, ~20 ms here)</script>
${body}<script>${inpage}</script></body>`;
const server = createServer((req, res) => res.end(html(PAGES[req.url.slice(1)]?.[0] || ''))).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const b = await launch();
let failed = false;
try {
  for (const [name, [, submit, want]] of Object.entries(PAGES)) {
    const p = await b.newPage(`http://127.0.0.1:${server.address().port}/${name}`);
    await sleep(150);
    await p.eval(`(function deep(r) { const i = r.querySelector('input'); if (i) return i; for (const e of r.querySelectorAll('*')) if (e.shadowRoot) { const x = deep(e.shadowRoot); if (x) return x; } })(document).focus(); bwliteFill('alice@example.com', 's3cret', null, null, ${submit})`);
    await sleep(1600);
    const got = await p.eval('window.sent || 0');
    console.log(got === want ? `${name} ok` : (failed = true, `FAIL ${name}: ${got} sign-ins, want ${want}`));
    await p.close?.();
  }
} finally {
  await b.close();
  server.close();
}
process.exit(failed ? 1 : 0);
