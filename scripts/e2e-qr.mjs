#!/usr/bin/env node
// Scan for one-time codes (0.19.0) in a real browser: Ward's own page captures the visible tab of a page showing a TOTP
// setup QR code (captureVisibleTab), loads the vendored jsQR under the extension's CSP and reads the otpauth:// link.
//   xvfb-run -a node scripts/e2e-qr.mjs
// Chrome lets captureVisibleTab run with activeTab (a click on Ward's toolbar icon or right-click menu) or <all_urls>;
// a test can't make those clicks, so it runs a copy of the tree whose manifest adds <all_urls>. Ward itself doesn't.
import { createServer } from 'node:http';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = mkdtempSync(join(tmpdir(), 'ward-qr-'));
cpSync(root, tree, { recursive: true, filter: (f) => !/\/(\.git|node_modules|preview|dist)(\/|$)/.test(f) });
const m = JSON.parse(readFileSync(join(tree, 'manifest.json'), 'utf8'));
m.host_permissions.push('<all_urls>');
writeFileSync(join(tree, 'manifest.json'), JSON.stringify(m));
const URI = 'otpauth://totp/Example:ann?secret=JBSWY3DPEHPK3PXP&issuer=Example';
// the same QR modules as test.mjs (node-qrcode, level L), drawn 5 px a module on a canvas in a settings-like page
const ROWS = ['3x0w1a7', '20n2729', '2vi68v1', '2vdjk2l', '2vq0llp', '20iqe69', '3xbl6yn', 'du03k', '395ip9y', '1kj1pc1', '2rdxsvx',
  '3s8bpsp', '3qetpe1', '3kx8nht', '1mvau72', '6b6aq', '11f7fjn', '2jsxwn8', '2kqab87', 'c0rsew', '30a7jj6', 'tnkwjx', '34b1jjl',
  '1jwwguo', '2td1dyq', 'efket', '3x90wgi', '208nqcb', '2v9ocfn', '2vmtg1q', '2vfp321', '20gqzow', '3xcvghe'];
const page = `<!doctype html><title>Set up two-step</title><body style="font:16px sans-serif;margin:40px">
<h1>Scan this code with your authenticator app</h1><canvas id="c" width="${(33 + 8) * 5}" height="${(33 + 8) * 5}"></canvas>
<p>Then enter the 6-digit code: <input name="code"></p><script>
const g = document.getElementById('c').getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 205, 205); g.fillStyle = '#000';
${JSON.stringify(ROWS)}.forEach((r, y) => { const v = BigInt(parseInt(r, 36)); for (let x = 0; x < 33; x++) if (v >> BigInt(32 - x) & 1n) g.fillRect((x + 4) * 5, (y + 4) * 5, 5, 5); });
</script>`;
// 0.20.0: the same code as an <img> (a data: PNG), as an inline SVG of <rect>s on a transparent background (no quiet
// zone), and on a small canvas, for qrspot.js, which background.js injects after a focus in a one-time code field
const draw = (n) => `${JSON.stringify(ROWS)}.forEach((r, y) => { const v = BigInt(parseInt(r, 36)); for (let x = 0; x < 33; x++) if (v >> BigInt(32 - x) & 1n) ${n}; });`;
const spot = {
  '/spot-img': `<img id="i" width="164" height="164"><script>const c = document.createElement('canvas'); c.width = c.height = 41 * 4;
const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 164, 164); g.fillStyle = '#000'; ${draw('g.fillRect((x + 4) * 4, (y + 4) * 4, 4, 4)')}
document.getElementById('i').src = c.toDataURL();</script>`,
  '/spot-svg': `<svg id="s" viewBox="0 0 33 33" width="132" height="132" shape-rendering="crispEdges"></svg><script>
const s = document.getElementById('s'); let h = ''; ${draw('h += `<rect x="${x}" y="${y}" width="1" height="1"/>`')} s.innerHTML = h;</script>`,
  '/spot-small': `<canvas id="c" width="66" height="66" style="width:66px;height:66px"></canvas><script>
const g = document.getElementById('c').getContext('2d'); g.fillStyle = '#000'; ${draw('g.fillRect(x * 2, y * 2, 2, 2)')}</script>`,
};
const server = createServer((req, res) => res.end(req.url === '/plain' ? '<p>No code here</p>' : spot[req.url]
  ? `<!doctype html><body style="margin:40px"><h1>Two-step</h1>${spot[req.url]}<p><input autocomplete="one-time-code"></p>` : page)).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const site = `http://127.0.0.1:${server.address().port}`;
const b = await launch({ extensions: [tree], headless: false });
let failed = false;
try {
  const ext = new URL((await b.waitTarget((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))).url).host;
  const p = await b.newPage(`${site}/setup`);
  await sleep(500);
  // Ward's page in a window of its own, as the #qr= window is; it scans the browser window holding the setup page
  const w = await b.newPage(`chrome-extension://${ext}/offscreen.html`);
  const scan = (path) => w.eval(`(async () => { const qr = await import('./qr.js');
    const [t] = await chrome.tabs.query({ url: '${site}${path}' });
    try { return await qr.scanTab(t.windowId); } catch (e) { return 'error: ' + e.message; } })()`);
  await b.send('Target.activateTarget', { targetId: p.targetId });
  await sleep(300);
  const got = await scan('/setup');
  console.log(got === URI ? 'scan reads the setup QR code ok' : (failed = true, `FAIL: got ${got}`));
  await p.goto(`${site}/plain`);
  await sleep(300);
  const none = await scan('/plain');
  console.log(/No QR code found/.test(none) ? 'a page without one says so ok' : (failed = true, `FAIL: got ${none}`));
  // qrspot.js reads the page's own images, SVGs and canvases (no screenshot), as background.js injects it
  const spotIn = (path) => w.eval(`(async () => { const [t] = await chrome.tabs.query({ url: '${site}${path}' });
    await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['vendor/jsQR.js', 'qrspot.js'] });
    const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => globalThis.wardQrSpot() });
    return r.result; })()`);
  for (const path of ['/setup', '/spot-img', '/spot-svg', '/spot-small', '/plain']) {
    await p.goto(`${site}${path}`);
    await sleep(400);
    const got = await spotIn(path), want = path === '/plain' ? null : URI;
    console.log(got === want ? `qrspot.js on ${path} ok` : (failed = true, `FAIL: qrspot.js on ${path} got ${got}`));
  }
} finally {
  await b.close();
  server.close();
  rmSync(tree, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
