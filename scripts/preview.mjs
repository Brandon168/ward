#!/usr/bin/env node
// Builds preview/ward-popup.html (the real popup: popup.html/css/js and its modules, with sample data), one file for
// each extension-owned window (passkey and save offers, see VIEWS) and preview/ward-inpage*.html (the in-page menu
// under login, card and address fields, and the save bar). Each is one self-contained file that works in a sandboxed
// HTML preview panel, which allows only inline scripts and blob: modules.
// Usage: node scripts/preview.mjs   (rerun after each UI change; then reopen or refresh the preview)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
// Dependency order: each module's imports are created first, so their blob URLs exist when it is rewritten.
const MODULES = ['vendor/public_suffix_list.js', 'bw.js', 'qr.js', 'coord.js', 'autofill.js', 'touch.js', 'pin.js', 'sync.js', 'vendor/eff_large_wordlist.js', 'gen.js', 'send.js',
  'import-export.js', 'attachments.js', 'offline-queue.js', 'vault-health.js', 'ssh-key.js', 'vault-tools.js', 'popup.js'];
// The popup refuses to run framed (window !== top), and a preview panel is a frame: in these sample-data copies only,
// shadow `top` so the popup takes itself for the top window, and `location` so a copy opens as one of the windows
// background.js opens (#pk=, #save=). The extension itself is unchanged.
const prelude = (hash) => `const top = window; // preview only\n${hash ? `const location = { hash: '${hash}', reload() {} }; // preview only\n` : ''}`;
const modsFor = (hash) => MODULES.map((f) => [f, f === 'popup.js' ? prelude(hash) + read(f) : read(f)]);
for (const [f, src] of modsFor('')) {
  for (const [, dep] of src.matchAll(/from '\.\/([\w/.-]+)'/g)) {
    if (MODULES.indexOf(dep) < 0 || MODULES.indexOf(dep) > MODULES.indexOf(f)) throw new Error(`${f} imports ${dep}: update MODULES`);
  }
}
const inline = (s) => s.replace(/<\/(script|style)/gi, '<\\/$1'); // keep embedded text from closing its tag
// Every window a user can see has a preview file, so none of them drifts from the design system unnoticed.
// [file, title, sample hand-off in preview-shim.js, hash background.js would open]
const VIEWS = [
  ['ward-send.html', 'Ward Send', 'send', ''],
  ['ward-popup.html', 'Ward popup', 'popup', ''],
  ['ward-archived.html', 'Ward: archived items', 'archived', ''], // More > Archived
  ['ward-more.html', 'Ward: More', 'more', ''], // folders, Trash, Archived, tools
  ['ward-folders.html', 'Ward: folders', 'folders', ''],
  ['ward-trash.html', 'Ward: Trash', 'trash', ''],
  ['ward-select.html', 'Ward: select several', 'select', ''],
  ['ward-move.html', 'Ward: move an item', 'move', ''],
  ['ward-health.html', 'Ward: vault health', 'health', ''],
  ['ward-import.html', 'Ward: import', 'import', ''],
  ['ward-export.html', 'Ward: export', 'export', ''],
  ['ward-ssh.html', 'Ward: SSH key', 'ssh', ''],
  ['ward-ssh-new.html', 'Ward: new SSH key', 'ssh-new', ''],
  ['ward-pending.html', 'Ward: offline changes waiting', 'pending', ''], // Review shows the conflict screen
  ['ward-login.html', 'Ward: first sign-in', 'login', ''], // no vault yet (loginView)
  ['ward-locked.html', 'Ward: locked', 'locked', ''], // the unlock screen: one vault
  ['ward-locked-touch.html', 'Ward: locked, Touch ID', 'locked-touch', ''],
  ['ward-locked-touch-asking.html', 'Ward: waiting for Touch ID', 'locked-touch-asking', ''], // the prompt is up; after 4 s it offers a window
  ['ward-locked-pin.html', 'Ward: locked, PIN', 'locked-pin', ''],
  ['ward-locked-touch-pin.html', 'Ward: locked, Touch ID + PIN', 'locked-touch-pin', ''],
  ['ward-locked-several.html', 'Ward: locked, two vaults', 'locked-several', ''], // Vaults: click the footer link
  ['ward-locked-error.html', 'Ward: wrong master password', 'locked-error', ''], // submits a wrong password
  ['ward-locked-busy.html', 'Ward: unlocking', 'locked-busy', ''], // submits; a slow KDF keeps it busy
  ['ward-touch.html', 'Ward: Touch ID window', 'touch', '#touch=unlock'],
  ['ward-passkey.html', 'Ward: sign in with passkey', 'passkey', '#pk=demo'],
  ['ward-passkey-save.html', 'Ward: save passkey', 'passkey-save', '#pk=demo'],
  ['ward-save.html', 'Ward: save login', 'save', '#save=demo'],
  ['ward-save-update.html', 'Ward: update password', 'save-update', '#save=demo'],
  ['ward-save-card.html', 'Ward: save card', 'save-card', '#save=demo'],
  ['ward-twostep.html', 'Ward: two-step login', 'twostep', ''],
  ['ward-twostep-email.html', 'Ward: two-step login, email code', 'twostep-email', ''],
  ['ward-item.html', 'Ward: item details', 'item', ''], // the popup, opened on GitHub's details
  ['ward-item-window.html', 'Ward: item details in a window', 'item-window', '#item=demo'], // its New window button
  ['ward-qr.html', 'Ward: scan a one-time code QR', 'qr', '#qr=demo'], // the right-click menu's Scan QR code for one-time code
  ['ward-update.html', 'Ward: update ready', 'update', ''], // a pulled version waiting: the banner's Update now
  ['ward-update-busy.html', 'Ward: updating', 'update-busy', ''], // Update now clicked, just before the reload
  ['ward-updated.html', 'Ward: updated', 'updated', ''], // the next open after the reload
  ['ward-updated-locked.html', 'Ward: updated, locked', 'updated-locked', ''], // the same with the vaults locked by the reload
  ['ward-generator.html', 'Ward: generator panel', 'generator', ''], // the split view's generator, over the details
];
mkdirSync(join(root, 'preview'), { recursive: true });
for (const [file, name, view, hash] of VIEWS) {
  const json = JSON.stringify(modsFor(hash)).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${name} preview</title>
<!-- Generated by scripts/preview.mjs from the working tree. Sample data only. -->
<style>${inline(read('popup.css'))}</style>
<style>html { min-height: 100%; } body { margin: 12px auto !important; box-shadow: 0 0 0 1px var(--line), 0 8px 30px #0006; border-radius: 10px; } :root:not(.popup) body.window { width: 410px; }</style>
<script>${inline(read('theme.js'))}</script>
<script>window.WARD_VIEW = '${view}';${hash ? '' : ` document.documentElement.classList.add('popup'); // the toolbar popup (theme.js asks chrome.extension)`}</script>
<script>${inline(read('scripts/preview-shim.js'))}</script>
<script type="application/json" id="ward-modules">${json}</script>
<script>
  const urls = {};
  for (const [name, src] of JSON.parse(document.getElementById('ward-modules').textContent)) {
    const code = src.replace(/import\\('\\.\\/([\\w-]+\\.js)'\\)/g, (all, dep) => (urls[dep] ? \`import("\${urls[dep]}")\` : all)).replace(/from '\\.\\/([\\w/.-]+)'/g, (_, dep) => \`from '\${urls[dep]}'\`);
    urls[name] = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  }
  import(urls['popup.js']).catch((e) => (document.body.textContent = 'Preview failed: ' + e));
  import(urls['bw.js']).then((bw) => window.wardPreviewSeed(bw)); // the same module instance the popup uses
</script>
</head>
<body><main id="app"></main></body>
</html>
`;
  writeFileSync(join(root, 'preview', file), html);
  console.log(`wrote preview/${file} (${Math.round(html.length / 1024)} KB)`);
}

// preview/ward-inpage.html: a sample sign-in page running the real inpage.js and menu.js (the menu under login fields and the
// save bar), with a fake chrome.runtime. Click the username or password field to open the menu.
// preview/ward-inpage-passkey.html: the same page asking for passkey autofill, which Ward holds (bridge.js would set
// wardHeld), so the menu lists the site's passkey first and ends with "Use device or security key".
// preview/ward-inpage-locked.html: the same page while Ward is locked: one "Ward is locked" row that opens Ward.
// preview/ward-inpage-review.html: the bar for what needs a look first (a changed password): Review save.
// preview/ward-inpage-hint.html: the page places the cursor in the username itself: "Fill with Ward", which opens the menu.
const inpagePage = (passkey, locked, review, auto) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Ward in-page preview</title>
<!-- Generated by scripts/preview.mjs from the working tree. Sample data only. -->
<style>
  body { margin: 0; min-height: 100vh; font: 15px/1.4 Georgia, serif; background: #f3f1ec; color: #222; }
  form { width: 300px; margin: 90px auto 0; padding: 24px; background: #fff; border: 1px solid #ddd; }
  label { display: block; margin: 12px 0 4px; color: #a3174b; } input { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; }
  button { width: 100%; margin-top: 16px; padding: 10px; border: 0; background: #0062ff; color: #fff; font: inherit; }
  @media (prefers-color-scheme: dark) { body { background: #1c1c1c; color: #ddd; } form { background: #262626; border-color: #333; } }
</style>
<script>
  const logins = [
    { k: 'v:1', name: 'Example Bank', username: 'ann.lee', password: 'pw1' },
    { k: 'v:2', name: 'examplebank.com', username: 'annlee84', password: 'pw2' },
    { k: 'v:3', name: 'Example Bank (business)', username: 'ann@example.com', password: 'pw3' },
  ];
  const listeners = [];${passkey ? `
  window.wardHeld = 'preview';
  logins.splice(0, 1, { k: 'v:1:0', pk: true, name: 'Example Bank', username: 'ann.lee' }); // its login isn't listed twice
  logins.push({ k: 'device', device: true });` : ''}${locked ? `
  logins.splice(0, logins.length, { k: 'locked', locked: true }); // Ward is locked: one row that opens Ward` : ''}
  window.chrome = { runtime: {
    id: 'preview', // inpage.js asks only while the extension is alive (chrome.runtime.id)
    sendMessage: async (m) => m.bwliteMenu ? logins.map(({ password, ...l }) => l)
      : m.bwliteFillKey ? logins.find((l) => l.k === m.bwliteFillKey) : m.wardSaveNow ? { saved: true } : null,
    onMessage: { addListener: (f) => listeners.push(f) },
  } };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });
  addEventListener('load', () => listeners.forEach((f) => f({ bwliteBar: '00000000-0000-0000-0000-000000000000', ${review ? "what: 'login'" : "what: 'new', site: 'examplebank.com', user: 'ann.lee'"} })));
</script>
<script>${inline(read('inpage.js'))}</script>
<script>${inline(read('savebar.js'))}</script>
<script>${inline(read('menu.js'))}</script>
</head>
<body>
<form onsubmit="return false"><label>Username<input name="username" autocomplete="username${passkey ? ' webauthn' : ''}"></label>
<label>Password<input type="password" name="password"></label><button>Sign in</button></form>${auto ? `
<script>document.querySelector('[name=username]').focus()</script>` : ''}
</body>
</html>
`;
const page = inpagePage(false);
writeFileSync(join(root, 'preview', 'ward-inpage.html'), page);
writeFileSync(join(root, 'preview', 'ward-inpage-passkey.html'), inpagePage(true));
writeFileSync(join(root, 'preview', 'ward-inpage-locked.html'), inpagePage(false, true));
writeFileSync(join(root, 'preview', 'ward-inpage-review.html'), inpagePage(false, false, true));
writeFileSync(join(root, 'preview', 'ward-inpage-hint.html'), inpagePage(false, false, false, true));

// preview/ward-inpage-address.html: a checkout page like Skipify's paylink (floating labels, a state select, card
// fields) running the real inpage.js and menu.js. Click a billing field for identities, a card field for cards; a pick fills the
// form (here the fake chrome.runtime fills it; in Ward, background.js and formfill.js do).
const addressPage = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Ward in-page preview: checkout</title>
<!-- Generated by scripts/preview.mjs from the working tree. Sample data only. -->
<style>
  body { margin: 0; min-height: 100vh; font: 15px/1.4 system-ui, sans-serif; background: #f5f6fa; color: #1d2130; }
  form { width: 340px; margin: 40px auto; padding: 24px; background: #fff; border-radius: 14px; box-shadow: 0 2px 14px #0001; }
  h3 { margin: 4px 0 12px; font-size: 16px; } .f { position: relative; margin: 10px 0; } .row { display: flex; gap: 10px; } .row .f { flex: 1; }
  .f input, .f select { width: 100%; box-sizing: border-box; padding: 20px 10px 6px; border: 1px solid #cfd3dc; border-radius: 8px; font: inherit; background: #fff; color: inherit; }
  .f label { position: absolute; left: 11px; top: 4px; font-size: 11px; color: #6b7080; pointer-events: none; }
  button { width: 100%; margin-top: 14px; padding: 12px; border: 0; border-radius: 8px; background: #5b3df5; color: #fff; font: inherit; }
  @media (prefers-color-scheme: dark) { body { background: #15161b; color: #e6e7ec; } form { background: #1e2027; }
    .f input, .f select { background: #262932; border-color: #383c48; } .f label { color: #9aa0ae; } }
</style>
<script>
  const identities = [
    { k: 'v:i1', form: 'identity', name: 'Home', detail: 'Ann Lee · Austin', d: ['Ann', 'Lee', '1 Main St', 'Austin', 'TX', '78701'] },
    { k: 'v:i2', form: 'identity', name: 'Work', detail: 'Ann Lee · ann@work.example', d: ['Ann', 'Lee', '500 Congress Ave', 'Austin', 'TX', '78701'] },
  ];
  const cards = [{ k: 'v:c1', form: 'card', name: 'Chase Sapphire', detail: 'Visa •••• 1111 · 03/29', d: ['4111 1111 1111 1111', '03/29', '123'] }];
  const listeners = [];
  window.chrome = { runtime: {
    id: 'preview',
    sendMessage: async (m) => {
      const card = /^c/.test(document.activeElement?.dataset.k || '');
      if (m.wardFormMenu) return (card ? cards : identities).map(({ d, ...r }) => r);
      const hit = [...identities, ...cards].find((r) => r.k === m.wardFormFill);
      if (hit) document.querySelectorAll(hit.form === 'card' ? '[data-k^=c]' : '[data-k^=i]').forEach((el, i) => (el.value = hit.d[i]));
      return null;
    },
    onMessage: { addListener: (f) => listeners.push(f) },
  } };
</script>
<script>{ const location = { protocol: 'https:' }; // preview only: menu.js offers cards and addresses on https pages
${inline(read('inpage.js'))}
${inline(read('menu.js'))}
}</script>
</head>
<body>
<form onsubmit="return false"><h3>Billing address</h3>
<div class="row"><div class="f"><input data-k="i1" autocomplete="off"><label>First name</label></div><div class="f"><input data-k="i2" autocomplete="off"><label>Last name</label></div></div>
<div class="f"><input data-k="i3" autocomplete="off"><label>Address</label></div><div class="f"><input data-k="i4" autocomplete="off"><label>City</label></div>
<div class="row"><div class="f"><select data-k="i5"><option value=""></option><option>CA</option><option>NY</option><option>TX</option></select><label>State</label></div>
<div class="f"><input data-k="i6" autocomplete="off"><label>Zip code</label></div></div>
<h3>Payment</h3><div class="f"><input data-k="c1" autocomplete="off"><label>Card number</label></div>
<div class="row"><div class="f"><input data-k="c2" autocomplete="off"><label>MM / YY</label></div><div class="f"><input data-k="c3" autocomplete="off"><label>CVC</label></div></div>
<button>Pay</button></form>
</body>
</html>
`;
writeFileSync(join(root, 'preview', 'ward-inpage-address.html'), addressPage);

// preview/ward-inpage-pill.html: a site asking for a passkey (a modal sign-in) while an open vault holds some for it:
// the real pill.js shows Ward's pill at the top of the page. "Use passkey" or a row under "Other logins" signs in, ×
// or Esc hands the request to the browser (here the page just notes the pick).
const pillPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Ward passkey pill preview</title>
<!-- Generated by scripts/preview.mjs from the working tree. Sample data only. -->
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.4 system-ui, sans-serif; background: #f4f4f5; color: #18181b; }
  .card { width: 300px; padding: 28px 24px; text-align: center; background: #fff; border: 1px solid #e4e4e7; border-radius: 12px; }
  h2 { margin: 0 0 6px; font-size: 18px; } p { margin: 0 0 18px; color: #71717a; font-size: 13px; }
  button { width: 100%; margin-top: 8px; padding: 9px; border: 1px solid #d4d4d8; border-radius: 6px; background: #fafafa; font: inherit; }
  @media (prefers-color-scheme: dark) { body { background: #09090b; color: #fafafa; } .card { background: #18181b; border-color: #27272a; }
    button { background: #27272a; border-color: #3f3f46; color: #fafafa; } }
</style>
<script>
  window.chrome = { runtime: { id: 'preview', sendMessage: async (m) => (document.getElementById('picked').textContent = 'Ward: ' + m.pick, null) } };
</script>
<script>${inline(read('pill.js'))}</script>
<script>
  addEventListener('load', () => wardPill({ key: 'preview', site: 'example.com', expires: 3600e3, rows: [
    { k: 'v:1:0', name: 'Example Cloud', username: 'ann.lee' },
    { k: 'v:2:0', name: 'Example Cloud (team)', username: 'ann@example.com' },
    { k: 'v:3:0', name: 'Example Cloud (old)', username: 'annlee84' },
  ] }));
</script></head>
<body><div class="card"><h2>Verify your identity</h2><p>Use a passkey or security key linked to your account.</p>
<button>Use passkey</button><button>Use another method</button><p id="picked" style="margin:12px 0 0"></p></div></body></html>
`;
writeFileSync(join(root, 'preview', 'ward-inpage-pill.html'), pillPage);

// preview/ward-twostep-key.html: the small window Ward opens on the vault server for a security key (twostep.js runs
// there with the browser's own prompt on top). Here the prompt never answers.
const keyPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Ward two-step key window preview</title>
<!-- Generated by scripts/preview.mjs from the working tree. -->
<script>
  Object.defineProperty(navigator, 'credentials', { value: { get: () => new Promise(() => {}) } });
  addEventListener('load', () => (${inline(read('twostep.js')).replace(/^[\s\S]*?export async function securityKeyPrompt/m, 'async function securityKeyPrompt')
    .replace(/\n}\s*$/, '\n}')})({ challenge: 'AA' }, 'bw.example'));
</script></head><body>{"status":"ok"}</body></html>
`;
writeFileSync(join(root, 'preview', 'ward-twostep-key.html'), keyPage);
console.log('wrote preview/ward-twostep-key.html');
console.log(`wrote preview/ward-inpage.html (${Math.round(page.length / 1024)} KB)`);
console.log('wrote preview/ward-inpage-passkey.html');
console.log('wrote preview/ward-inpage-locked.html');
console.log('wrote preview/ward-inpage-address.html');
console.log('wrote preview/ward-inpage-pill.html');
