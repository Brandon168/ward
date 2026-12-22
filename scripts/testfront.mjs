// Shared by scripts/bench.mjs and scripts/e2e-twostep.mjs (not shipped, not run in CI):
// - startFront(): a local TLS front. https://vault.test proxies to a throwaway Vaultwarden (HTTP and WebSocket),
//   https://login.test serves a plain sign-in page (and /passkey, one with passkey autofill; /popover, one that closes on a press outside;
//   /checkout, a billing and card form). Chromium reaches them through the returned flags; every other
//   host is blocked. Vaultwarden needs DOMAIN=https://vault.test for security keys (WebAuthn checks the origin).
//   FRONT_PORT: another local port, so several of these scripts can run side by side.
// - register(): a new Vaultwarden account with Ward's own crypto (registration is not part of the extension).
import { createServer as https } from 'node:https';
import { request } from 'node:http';
import { connect } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as bw from '../bw.js';

export const VAULT = 'https://vault.test', PAGE = 'https://login.test/';

const SIGNIN = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title>
<style>body{font:15px system-ui;display:grid;place-items:center;height:90vh;margin:0;background:#f4f5f7}form{background:#fff;padding:28px;border-radius:12px;width:300px;box-shadow:0 2px 12px #0001}
label{display:block;margin:12px 0 4px;font-size:13px;color:#555}input{width:100%;box-sizing:border-box;padding:9px;border:1px solid #ccd;border-radius:6px;font:inherit}
button{margin-top:18px;width:100%;padding:10px;border:0;border-radius:6px;background:#2563eb;color:#fff;font:inherit}</style></head>
<body><form action="/done" method="post"><h2 style="margin:0 0 8px">Sign in</h2><label for="u">Email</label>
<input id="u" name="username" type="email" autocomplete="username"><label for="p">Password</label>
<input id="p" name="password" type="password" autocomplete="current-password"><button>Sign in</button></form></body></html>`;

// https://login.test/passkey: a sign-in page with passkey autofill (mediation: conditional) on its username field, a
// "Passwordless sign in" button that aborts it for a modal request, as real sites do. window.log records the outcomes,
// window.sent the form's submits;
// window.restart() asks again.
const PASSKEY = `<!doctype html><html><head><meta charset="utf-8"><title>Passkey sign in</title></head>
<body style="font:15px system-ui;padding:60px"><form onsubmit="window.sent = (window.sent || 0) + 1; return false" style="width:300px"><label for="u">Username</label>
<input id="u" name="username" autocomplete="username webauthn" style="display:block;width:100%;padding:8px">
<label for="p">Password</label><input id="p" type="password" autocomplete="current-password" style="display:block;width:100%;padding:8px">
<button>Sign in</button></form><button id="modal" type="button" style="margin-top:12px">Passwordless sign in</button>
<script>
  window.log = [];
  const challenge = () => crypto.getRandomValues(new Uint8Array(32));
  const b64 = (x) => btoa(String.fromCharCode(...new Uint8Array(x)));
  const seen = (how) => (c) => log.push({ how, id: c.id, user: c.response.userHandle && new TextDecoder().decode(c.response.userHandle),
    client: JSON.parse(new TextDecoder().decode(c.response.clientDataJSON)),
    signed: { auth: b64(c.response.authenticatorData), data: b64(c.response.clientDataJSON), sig: b64(c.response.signature) } });
  let ac;
  window.restart = () => {
    ac = new AbortController();
    navigator.credentials.get({ mediation: 'conditional', signal: ac.signal, publicKey: { challenge: challenge(), rpId: 'login.test' } })
      .then(seen('autofill'), (e) => log.push({ how: 'autofill', error: e.name }));
  };
  restart();
  document.getElementById('modal').onclick = () => {
    ac.abort();
    navigator.credentials.get({ publicKey: { challenge: challenge(), rpId: 'login.test' } }).then(seen('modal'), (e) => log.push({ how: 'modal', error: e.name }));
  };
</script></body></html>`;

// https://login.test/popover: a login popover that closes on a press outside it, the way southwest.com does: a window
// capture listener (added before any extension's document_idle scripts) removes the form on mouseup and focuses the
// toggle. Ward's menu sits outside the popover, so the page must never see presses on it.
const POPOVER = `<!doctype html><html><head><meta charset="utf-8"><title>Popover sign in</title><script>
addEventListener('mouseup', (e) => { const pop = document.getElementById('pop'); if (pop && !pop.contains(e.target)) { pop.remove(); document.getElementById('toggle').focus(); } }, true);
</script></head><body style="font:15px system-ui;padding:60px"><button id="toggle">Log in</button>
<form id="pop" onsubmit="return false" style="width:300px;margin-top:8px"><input id="u" name="username" style="display:block;width:100%;padding:8px">
<input id="p" name="password" type="password" style="display:block;width:100%;padding:8px;margin-top:8px"></form></body></html>`;

// https://login.test/checkout: a billing form like Skipify's paylink: floating labels that aren't tied to their fields,
// no names or autocomplete hints (autocomplete="off"), a state <select> that lists names with codes as values, and card
// fields in the same page.
const field = (label, attrs = '') => `<div class="f"><input autocomplete="off" ${attrs}><label>${label}</label></div>`;
const CHECKOUT = `<!doctype html><html><head><meta charset="utf-8"><title>Checkout</title>
<style>body{font:15px system-ui;padding:40px}.f{position:relative;margin:10px 0;width:320px}.f input,.f select{width:100%;padding:18px 8px 6px;box-sizing:border-box}
.f label{position:absolute;left:9px;top:3px;font-size:11px;color:#666;pointer-events:none}</style></head>
<body><form onsubmit="return false"><h3>Billing address</h3>${field('First name', 'id="fn"')}${field('Last name')}${field('Address')}${field('City')}
<div class="f"><select id="st"><option value=""></option><option value="CA">California</option><option value="TX">Texas</option></select><label>State</label></div>
${field('Zip code', 'id="zip"')}<h3>Payment</h3>${field('Card number', 'id="cn"')}${field('MM / YY', 'id="exp"')}${field('CVC', 'id="cvc"')}
<button>Pay</button></form></body></html>`;

// https://login.test/card: an app's sign-in card (as a trusted app renders one) naming another site, adp.example.
const CARD = `<!doctype html><html><head><meta charset="utf-8"><title>App</title></head><body><p>Sign in to ADP for me</p>
<form data-ward-site="adp.example" onsubmit="return false"><input id="cu" type="text" autocomplete="username">
<input id="cp" type="password" autocomplete="current-password"><button>Submit</button></form></body></html>`;

// https://login.test/shadow: a login page whose fields and submit button live inside open shadow DOM web components
// (modeled on aa.com's <adc-text-input> and <adc-button>): autofocus on username, button enables once both fill.
const SHADOW = `<!doctype html><html><head><meta charset="utf-8"><title>Shadow sign in</title></head>
<body style="font:15px system-ui;padding:60px"><div style="width:300px">
<x-field id="username" name="username" label-text="Username" type="text" autofocus></x-field>
<x-field id="password" name="password" label-text="Password" type="password"></x-field>
<x-btn id="submit">Log in</x-btn></div><script>
  const sync = () => {
    const u = document.getElementById('username'), p = document.getElementById('password'), b = document.getElementById('submit');
    b.disabled = !(u.value && p.value);
  };
  customElements.define('x-field', class extends HTMLElement {
    connectedCallback() {
      const r = this.attachShadow({ mode: 'open' });
      const id = 'in-' + this.id;
      const lbl = document.createElement('label'); lbl.htmlFor = id; lbl.textContent = this.getAttribute('label-text') || '';
      const i = document.createElement('input'); i.id = id; i.name = this.getAttribute('name') || ''; i.type = this.getAttribute('type') || 'text';
      i.autocomplete = 'off'; i.style.cssText = 'display:block;width:100%;padding:8px;margin:4px 0 10px';
      i.addEventListener('input', () => { this.value = i.value; sync(); });
      this.value = '';
      r.append(lbl, i);
      if (this.hasAttribute('autofocus')) i.focus();
    }
  });
  customElements.define('x-btn', class extends HTMLElement {
    connectedCallback() {
      const r = this.attachShadow({ mode: 'open' });
      const b = document.createElement('button'); b.textContent = this.textContent; b.disabled = true;
      r.append(b); this._b = b;
    }
    set disabled(v) { if (this._b) this._b.disabled = v; }
    get disabled() { return !!this._b?.disabled; }
  });
</script></body></html>`;

export async function startFront({ upstream = 'http://localhost:8099', port = +(process.env.FRONT_PORT || 8443) } = {}) {
  mkdirSync(join(homedir(), '.cache'), { recursive: true }); // a fresh machine (CI runner) has none
  const work = mkdtempSync(join(homedir(), '.cache', 'ward-front-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=vault.test',
    '-addext', 'subjectAltName=DNS:vault.test,DNS:login.test', '-keyout', join(work, 'key.pem'), '-out', join(work, 'cert.pem')], { stdio: 'ignore' });
  const up = new URL(upstream);
  const server = https({ key: readFileSync(join(work, 'key.pem')), cert: readFileSync(join(work, 'cert.pem')) }, (req, res) => {
    if ((req.headers.host || '').startsWith('login.test')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(req.url === '/passkey' ? PASSKEY : req.url === '/popover' ? POPOVER : req.url === '/checkout' ? CHECKOUT : req.url === '/card' ? CARD : req.url === '/shadow' ? SHADOW : SIGNIN);
    }
    const p = request({ host: up.hostname, port: up.port, path: req.url, method: req.method, headers: { ...req.headers, host: up.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    p.on('error', () => res.destroy());
    req.pipe(p);
  });
  server.on('upgrade', (req, sock, head) => { // WebSocket (Vaultwarden's notification hub): pass the bytes through
    const u = connect(+up.port, up.hostname, () => {
      u.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries({ ...req.headers, host: up.host }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      u.write(head);
      u.pipe(sock).pipe(u);
    });
    u.on('error', () => sock.destroy()); sock.on('error', () => u.destroy());
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    args: ['--ignore-certificate-errors',
      `--host-resolver-rules=MAP vault.test:443 127.0.0.1:${port}, MAP login.test:443 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`],
    close: () => { server.close(); rmSync(work, { recursive: true, force: true }); },
  };
}

export async function register(server, email, password, kdf = { kdf: 0, kdfIterations: 600000 }) {
  const mk = await bw.makeMasterKey(password, email, kdf);
  const userKey = crypto.getRandomValues(new Uint8Array(64));
  const rsa = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' }, true, ['encrypt', 'decrypt']);
  const json = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  const token = await (await fetch(`${server}/identity/accounts/register/send-verification-email`, { ...json, body: JSON.stringify({ email, name: 'test' }) })).text();
  const r = await fetch(`${server}/identity/accounts/register/finish`, { ...json, body: JSON.stringify({
    email, emailVerificationToken: token, masterPasswordHash: await bw.passwordHash(mk, password), masterPasswordHint: null, ...kdf,
    userSymmetricKey: await bw.encrypt(userKey, await bw.stretch(mk)),
    userAsymmetricKeys: { publicKey: bw.b64(new Uint8Array(await crypto.subtle.exportKey('spki', rsa.publicKey))),
      encryptedPrivateKey: await bw.encrypt(new Uint8Array(await crypto.subtle.exportKey('pkcs8', rsa.privateKey)), userKey) },
  }) });
  if (!r.ok) throw new Error(`register: ${r.status} ${await r.text()}`);
  return userKey;
}
