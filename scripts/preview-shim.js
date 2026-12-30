// Preview only (scripts/preview.mjs): a fake extension environment with sample data, no real vault or network.
// Runs inside a sandboxed HTML preview panel (no storage, clipboard or extension APIs), so those are faked.
const key = btoa(String.fromCharCode(...new Uint8Array(64)));
// WARD_VIEW (set by preview.mjs): which window to show, as background.js would open it.
const view = window.WARD_VIEW || 'popup';
const list = [
  { id: 'gh', name: 'GitHub', username: 'brandon@example.com', password: 'pw1', uris: ['https://github.com'], totp: 'JBSWY3DPEHPK3PXP', a: 'v',
    passkeys: [{ rpId: 'github.com', credentialId: '0b6f7c1e-2f4a-4d6b-9c1e-1a2b3c4d5e6f', userName: 'brandon@example.com', creationDate: '2026-06-07T18:11:05Z' }] },
  { id: 'gw', name: 'GitHub (work)', username: 'ann@company.example', password: 'pw2', uris: ['https://github.com'], totp: 'JBSWY3DPEHPK3PXQ', a: 'v' },
  { id: 'am', name: 'Amazon', username: 'ann@example.com', password: 'pw3', uris: ['https://amazon.com'], a: 'v' },
  { id: 've', name: 'Vercel', username: 'brandon@example.com', password: 'pw4', uris: ['https://vercel.com'], a: 'v' },
  { id: 'nf', name: 'Netflix', username: 'family@example.com', password: 'pw5', uris: ['https://netflix.com'], a: 'v', reprompt: true },
  { id: 'px', name: 'Proxmox', username: 'root@pam', password: 'pw6', uris: ['https://192.168.1.10:8006'], a: 'v', folder: 'f-home', fav: true },
  { id: 'sk', type: 5, name: 'Deploy key', uris: [], sshKey: { publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPreviewOnly', keyFingerprint: 'SHA256:previewOnlyFingerprint0000000000000000000' }, a: 'v', folder: 'f-work' },
  { id: 'vi', type: 3, name: 'Visa', uris: [], card: { brand: 'Visa', number: '4111111111111111', code: '123', expMonth: '3', expYear: '2029', cardholderName: 'Ann Lee' }, a: 'v' },
  { id: 'ho', type: 4, name: 'Home', uris: [], identity: { firstName: 'Ann', lastName: 'Lee', city: 'Springfield', email: 'ann@example.com' }, a: 'v' },
  { id: 'wf', type: 2, name: 'Wi-Fi', uris: [], note: true, a: 'v' },
  { id: 'od', name: 'Old Dropbox', username: 'ann@example.com', password: 'pw9', uris: ['https://dropbox.com'], a: 'v', archivedDate: '2026-12-01T10:00:00Z' },
  { id: 'pa', type: 3, name: 'Expired Amex', uris: [], card: { brand: 'Amex', number: '378282246310005', expMonth: '1', expYear: '2024' }, a: 'v', archivedDate: '2026-11-20T10:00:00Z' },
].map((i) => ({ rev: '2026-11-08T00:00:00Z', ...i, ...(['gh', 'wf'].includes(i.id) && { note: true }) })); // the details pane's "Last edited"; items with notes
// The unlock screen's views: every vault is locked (no keys in session storage). 'locked-several' adds a second vault.
const LOCKED = ['locked', 'locked-touch', 'locked-touch-asking', 'locked-pin', 'locked-touch-pin', 'locked-several', 'locked-error', 'locked-busy', 'updated-locked'];
const locked = LOCKED.includes(view);
// Every vault has its KDF (the unlock needs it); the busy view's is slow enough to see the wait.
const kdf = view === 'locked-busy' ? { kdf: 0, kdfIterations: 2000000 } : { kdf: 0, kdfIterations: 600000 };
const accounts = view === 'login' ? [] : [{ id: 'v', server: 'https://bw.example', email: 'me@example.com', label: 'Personal', lastSync: Date.now(), kdf, tokens: { access: 'preview', refresh: 'preview', expires: Date.now() + 864e5 } }];
if (view === 'locked-several') accounts.push({ id: 'w', server: 'https://vault.company.example', email: 'ann@company.example', label: 'Work', lastSync: Date.now() - 3600e3, kdf });
const area = (data) => ({
  get: async (k) => { const keys = k == null ? Object.keys(data) : Array.isArray(k) ? k : typeof k === 'string' ? [k] : Object.keys(k); return Object.fromEntries(keys.filter((x) => x in data).map((x) => [x, data[x]])); },
  set: async (o) => Object.assign(data, o), remove: async (k) => { for (const x of [].concat(k)) delete data[x]; }, clear: async () => { for (const x in data) delete data[x]; },
});
const later = Date.now() + 3600e3;
const handoffs = {
  'passkey': { 'pk:demo': { id: 'r1', kind: 'get', tabId: 1, origin: 'https://github.com', rpId: 'github.com', expires: later,
    options: { challenge: 'Y2hhbGxlbmdl', rpId: 'github.com' } } },
  'passkey-save': { 'pk:demo': { id: 'r1', kind: 'create', tabId: 1, origin: 'https://vercel.com', rpId: 'vercel.com', expires: later,
    options: { challenge: 'Y2hhbGxlbmdl', rp: { id: 'vercel.com', name: 'Vercel' }, user: { id: 'dXNlcg', name: 'brandon@example.com' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } } },
  // the details window the item view's New window button opens (popup.js popOut)
  'item-window': { 'item:demo': { a: 'v', id: 'gh' } },
  // Scan QR code for one-time code (right-click menu): GitHub's edit form, scanning its two-step setup page
  'qr': { 'qr:demo': { a: 'v', id: 'gh', tabId: 1, windowId: 1, url: 'https://github.com/settings/two_factor_authentication/setup' } },
  'save': { 'save:demo': { kind: 'add', tabId: 1, origin: 'https://news.example', username: 'ann@example.com', password: 'pw7', expires: later } },
  'save-update': { 'save:demo': { kind: 'update', tabId: 1, origin: 'https://amazon.com', a: 'v', id: 'am', username: 'ann@example.com', password: 'pw8', expires: later } },
  'save-card': { 'save:demo': { kind: 'form', tabId: 1, origin: 'https://shop.example', expires: later,
    card: { brand: 'Mastercard', number: '5555555555554444', expMonth: '7', expYear: '2030', code: '321', cardholderName: 'Ann Lee' } } },
  // a pulled version waiting to load: the banner's Update now (update-busy clicks it: "Updating…", the reload never comes)
  'update': { updateReady: '0.23.2' },
  'update-busy': { updateReady: '0.23.2' },
  // a login waiting for its second step (popup.js twoStepView); the key is the sample all-zero one
  'twostep': { twostep: { server: 'https://bw.example', email: 'me@example.com', label: 'Personal', kdf: { kdf: 0, kdfIterations: 600000 },
    hash: 'aGFzaA==', key, need: '2fa', provider: 7, expires: later,
    providers: [{ id: 7, data: { challenge: 'Y2g' } }, { id: 0, data: null }, { id: 1, data: { Email: 'm*@example.com' } }] } },
  // the same with an emailed code (emailSent: the code was already asked for, so the preview sends nothing)
  'twostep-email': { twostep: { server: 'https://bw.example', email: 'me@example.com', label: 'Personal', kdf: { kdf: 0, kdfIterations: 600000 },
    hash: 'aGFzaA==', key, need: '2fa', provider: 1, emailSent: true, expires: later,
    providers: [{ id: 1, data: { Email: 'm*@example.com' } }, { id: 7, data: { challenge: 'Y2g' } }, { id: 0, data: null }] } },
}[view] || {};
// Locked views: the vaults are in local storage with their (wrapped) keys, but no key is in session storage.
const touchOn = ['locked-touch', 'locked-touch-asking', 'locked-touch-pin', 'locked-several', 'touch'].includes(view);
const pinOn = ['locked-pin', 'locked-touch-pin'].includes(view);
const pinStub = pinOn && { v: 1, kdf: 'pbkdf2', iterations: 600000, salt: 'AA==', createdAt: Date.now(), persist: false, wrapped: Object.fromEntries(accounts.map((a) => [a.id, {}])) };
const localData = { accounts,
  ...(touchOn && { ...(view === 'locked-touch-asking' && { passwordAt: Date.now() }), touchUnlock: { credId: 'AAAA', salt: 'AAAA', createdAt: Date.now() - 20 * 864e5, wrapped: Object.fromEntries(accounts.map((a) => [a.id, {}])) } }),
  ...(view.startsWith('updated') && { wardUpdated: { to: '0.23.2', at: Date.now() } }), // Update now's marker: the next open says so
  used: { 'v:am': Date.now() - 1000, 'v:vi': Date.now() - 2000, 'v:ho': Date.now() - 3000 } };
// Reads of local storage wait for the sample ciphers below (the item window opens one at once).
let seeded;
const ready = new Promise((r) => (seeded = r));
// The items' stored (encrypted) ciphers, which the details view and edit form open: encrypted here with the sample
// all-zero key by the popup's own bw.js (preview.mjs calls this once the modules load).
window.wardPreviewSeed = async (bw) => {
  const k = new Uint8Array(64), e = (x) => (x ? bw.encrypt(String(x), k) : null);
  const fields = async (list) => Promise.all(list.map(async ([type, name, value, linkedId]) => ({ type, name: await e(name), value: await e(value), linkedId: linkedId ?? null })));
  const extra = {
    gh: { notes: 'Recovery codes are in the safe.', history: [['old-github-pw-2', '2026-10-02T00:00:00Z']], fields: [[0, 'Org', 'acme-inc'], [1, 'API token', 'ghp_preview0123456789abcdefABCDEF'], [2, 'Admin', 'true'], [3, 'Login email', null, 100]] },
    vi: { fields: [[1, 'PIN', '4321']] },
    wf: { notes: 'Network: Home-5G\nPassword: correct-horse-battery' },
  };
  localData['v:profile'] = { privateKey: await e('preview') };
  localData['v:folders'] = [{ id: 'f-home', name: await e('Home lab') }, { id: 'f-work', name: await e('Work') }];
  for (const i of list) {
    const x = extra[i.id] || {};
    const raw = { favorite: !!i.fav, folderId: i.folder || null, id: i.id, type: i.type || 1, archivedDate: i.archivedDate ?? null, revisionDate: '2026-11-08T00:00:00Z', name: await e(i.name), notes: await e(x.notes), reprompt: i.reprompt ? 1 : 0,
      fields: x.fields ? await fields(x.fields) : null,
      passwordHistory: x.history ? await Promise.all(x.history.map(async ([pw, at]) => ({ password: await e(pw), lastUsedDate: at }))) : null };
    if (raw.type === 1) raw.login = { username: await e(i.username), password: await e(i.password), totp: await e(i.totp),
      uris: await Promise.all(i.uris.map(async (u) => ({ uri: await e(u), match: null }))),
      fido2Credentials: i.passkeys && await Promise.all(i.passkeys.map(async (p) => ({ credentialId: await e(p.credentialId), rpId: await e(p.rpId),
        userName: await e(p.userName), creationDate: p.creationDate }))) };
    if (i.card) raw.card = Object.fromEntries(await Promise.all(Object.entries(i.card).map(async ([f, v]) => [f, await e(v)])));
    if (i.identity) raw.identity = Object.fromEntries(await Promise.all(Object.entries(i.identity).map(async ([f, v]) => [f, await e(v)])));
    if (i.sshKey) raw.sshKey = { publicKey: await e(i.sshKey.publicKey), keyFingerprint: await e(i.sshKey.keyFingerprint), privateKey: await e('-----BEGIN OPENSSH PRIVATE KEY-----\npreview only\n-----END OPENSSH PRIVATE KEY-----') };
    localData[`v:c:${i.id}`] = raw;
  }
  localData['v:ids'] = list.map((i) => i.id);
  // Trash reads the server: two sample items, no network
  if (view === 'trash') {
    const gone = await Promise.all([['t1', 'Old router admin', 'admin'], ['t2', 'Closed bank account', 'ann@example.com']].map(async ([id, name, user]) => ({
      id, type: 1, name: await e(name), login: { username: await e(user), uris: [] }, revisionDate: '2026-12-01T00:00:00Z', deletedDate: '2026-12-20T00:00:00Z' })));
    window.fetch = async () => new Response(JSON.stringify({ profile: localData['v:profile'], ciphers: gone }));
  }
  if (view === 'pending') {
    localData['v:queue'] = await e(JSON.stringify([{ qid: '1', op: 'update', id: 'gh', name: 'GitHub', at: 1, conflict: { revision: '2026-12-30T00:00:00Z' }, v: {} },
      { qid: '2', op: 'delete', id: 'am', name: 'Amazon', at: 2 }]));
  }
  // every vault gets a user key wrapped under a key the typed password can't reproduce: a wrong password says so
  for (const a of accounts) a.protectedKey = await e('preview-user-key');
  seeded();
  if (view === 'locked-error' || view === 'locked-busy') { // type a wrong password and press Enter (the real submit)
    for (let n = 0; n < 100 && !document.querySelector('#app input[type=password]'); n++) await new Promise((r) => setTimeout(r, 30));
    const pw = document.querySelector('#app input[type=password]');
    if (pw) (pw.value = 'not-the-password', pw.form.requestSubmit());
    return;
  }
  if (view === 'update-busy') {
    for (let n = 0; n < 50 && !document.querySelector('.update button'); n++) await new Promise((r) => setTimeout(r, 50));
    return document.querySelector('.update button')?.click();
  }
  if (view === 'send') {
    const button = 'button[title="Send"]';
    for (let n = 0; n < 50 && !document.querySelector(button); n++) await new Promise((r) => setTimeout(r, 50));
    document.querySelector(button)?.click();
    for (let n = 0; n < 50 && !document.querySelector('select'); n++) await new Promise((r) => setTimeout(r, 50));
    return [...document.querySelectorAll('button')].find((b) => b.textContent === 'New text')?.click();
  }
  if (view === 'generator') { // the split view's generator panel, over GitHub's details
    for (let n = 0; n < 50 && !document.querySelector('button[title="Generator"]'); n++) await new Promise((r) => setTimeout(r, 50));
    return document.querySelector('button[title="Generator"]')?.click();
  }
  const press = async (label, within = 'button') => { // wait for a button by its text (or title), then click it
    const find = () => [...document.querySelectorAll(within)].find((b) => b.textContent === label || b.querySelector('b')?.textContent === label || b.title === label);
    for (let n = 0; n < 60 && !find(); n++) await new Promise((r) => setTimeout(r, 50));
    find()?.click();
  };
  const MORE = { more: [], archived: ['Archived'], folders: ['Manage folders'], trash: ['Trash'], select: ['Select several items'], health: ['Vault health'],
    import: ['Import'], export: ['Export'], 'ssh-new': ['New SSH key'] };
  if (MORE[view]) {
    await press('More');
    for (const label of MORE[view]) await press(label);
    return;
  }
  if (view === 'pending') return press('Review');
  if (view === 'move' || view === 'ssh') {
    const name = view === 'ssh' ? 'Deploy key' : 'Proxmox';
    for (let n = 0; n < 60 && !document.querySelector('.item'); n++) await new Promise((r) => setTimeout(r, 50));
    [...document.querySelectorAll('.item')].find((el) => el.querySelector('b')?.textContent.startsWith(name))?.click();
    if (view === 'move') return press('Move…');
    return;
  }
  if (view !== 'item') return;
  for (let n = 0; n < 50 && !document.querySelector('.item.sel button[title^="Open"]'); n++) await new Promise((r) => setTimeout(r, 50));
  document.querySelector('.item.sel button[title^="Open"]')?.click();
};
// The Touch ID window waits for the system prompt, which never comes in a preview: it stays on its "waiting" state.
// Scan: the sandbox can't capture a tab or load vendor/jsQR.js, so a blank screenshot "holds" GitHub's setup code.
if (view === 'qr') window.jsQR = () => ({ data: 'otpauth://totp/GitHub:ann?secret=JBSWY3DPEHPK3PXP&issuer=GitHub' });
const blankShot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
if (['touch', 'locked-touch-asking'].includes(view)) Object.defineProperty(navigator, 'credentials', { value: { get: () => new Promise(() => {}), create: () => new Promise(() => {}) } });
window.chrome = {
  storage:{ local: { ...area(localData), get: async (k) => (await ready, area(localData).get(k)) },
    session: area({ ...(!locked && view !== 'touch' && { 'v:key': key, 'v:list': JSON.stringify(list) }), ...(pinStub && { pinUnlock: pinStub }), ...handoffs }), onChanged: { addListener() {} } },
  tabs: { query: async () => [{ id: 1, url: 'https://github.com/login', windowId: 1 }], get: async () => ({ id: 1, url: 'https://github.com/login', windowId: 1 }),
    sendMessage: async () => null, create: async () => ({}), captureVisibleTab: async () => blankShot },
  runtime: { sendMessage: async () => null, getManifest: () => ({ version: view.startsWith('updated') ? '0.23.2' : 'preview' }), reload() {},
    connect: () => ({ postMessage() {}, disconnect() {} }) },
  scripting: { executeScript: async (o) => (o.func?.name === 'passwordFields' ? [{ result: 2 }] : []) }, // the sample page has a sign-up form action: { openPopup: async () => {} },
  windows: { create: async () => {}, update: async () => {}, getCurrent: async () => ({ id: 1 }), getLastFocused: async () => ({ id: 1 }) },
};
// The sandbox has no clipboard, localStorage or Web Locks (which hang there): copies go to the console, the theme
// choice lives in memory, and locks run at once (one popup, nothing to coordinate with).
Object.defineProperty(navigator, 'locks', { value: { request: async (name, opts, fn) => (fn || opts)({ name }) } });
Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => console.log('[preview] copied', t) } });
try { localStorage.length; } catch {
  const mem = {};
  const ls = new Proxy(mem, { get: (o, k) => (k === 'removeItem' ? (x) => delete o[x] : k === 'getItem' ? (x) => o[x] ?? null : o[k]) });
  Object.defineProperty(window, 'localStorage', { value: ls });
}
// Show errors on the page: the preview panel has no console.
const showError = (e) => document.body?.append(Object.assign(document.createElement('pre'), {
  style: 'color:#ff6b6b;white-space:pre-wrap;font-size:11px;margin:8px', textContent: `[preview] ${e?.stack || e}` }));
addEventListener('error', (e) => showError(e.error || e.message));
addEventListener('unhandledrejection', (e) => showError(e.reason));
