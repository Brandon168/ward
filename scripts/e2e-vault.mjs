// The vault's own screens (More, item actions, offline edits) through the real popup in Chromium, against a throwaway
// Vaultwarden, checked on the server with Ward's own crypto. Run after touching vault-tools.js, attachments.js,
// offline-queue.js or those paths in popup.js:
//   SERVER=http://127.0.0.1:<Vaultwarden port> FRONT_PORT=<free TLS port> node scripts/e2e-vault.mjs
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { register, startFront, VAULT } from './testfront.mjs';
import * as bw from '../bw.js';

const upstream = process.env.SERVER;
assert.match(upstream || '', /^http:\/\/(127\.0\.0\.1|localhost):\d+$/, 'SERVER: a throwaway Vaultwarden only');
const email = crypto.randomUUID() + '@example.org', password = crypto.randomUUID();
await register(upstream, email, password);
const owner = await bw.login(upstream, email, password, crypto.randomUUID());
const session = { server: upstream, tokens: owner.tokens };
const login = (name, extra = {}) => bw.saveCipher(session, owner.userKey, null, { name, username: 'ann', password: 'pw-' + name, totp: '', notes: '', uris: [`https://${name.toLowerCase()}.example`], ...extra });
await login('Alpha');
await login('Bravo');
const locked = await login('Locked');
const me = (await bw.api(session, '/sync')).profile.id;
await bw.api(session, '/ciphers/' + locked.id, 'PUT', { ...locked, attachments: undefined, reprompt: 1, encryptedFor: me });

// an organization with two collections and one item in the first
const rsa = await crypto.subtle.importKey('pkcs8', await bw.decrypt((await bw.api(session, '/sync')).profile.privateKey, owner.userKey), { name: 'RSA-OAEP', hash: 'SHA-1' }, true, ['decrypt']);
const jwk = await crypto.subtle.exportKey('jwk', rsa);
const publicKey = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['encrypt']);
const orgKey = crypto.getRandomValues(new Uint8Array(64));
const org = await bw.api(session, '/organizations', 'POST', { name: 'Org', billingEmail: email, planType: 0,
  key: '4.' + bw.b64(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey, orgKey)), collectionName: await bw.encrypt('Shared', orgKey) });
await bw.api(session, `/organizations/${org.id}/collections`, 'POST', { name: await bw.encrypt('Family', orgKey), groups: [], users: [] });
const cols = (await bw.api(session, `/organizations/${org.id}/collections`)).data;
const first = (await Promise.all(cols.map(async (c) => ({ id: c.id, name: new TextDecoder().decode(await bw.decrypt(c.name, orgKey)) })))).find((c) => c.name === 'Shared');
await bw.api(session, '/ciphers/create', 'POST', { cipher: { type: 1, name: await bw.encrypt('Router', orgKey), organizationId: org.id, encryptedFor: me, login: {} }, collectionIds: [first.id] });

const server = async () => {
  const sync = await bw.api(session, '/sync');
  const live = await bw.decryptVault(sync, owner.userKey, null, true);
  const gone = await bw.decryptVault({ ...sync, ciphers: sync.ciphers.filter((c) => c.deletedDate).map((c) => ({ ...c, deletedDate: null })) }, owner.userKey);
  return { sync, live, gone: gone.map((i) => i.name).sort(), one: (name) => live.find((i) => i.name === name) };
};

const front = await startFront({ upstream });
const b = await launch({ extensions: [fileURLToPath(new URL('../', import.meta.url))], args: front.args });
try {
  await b.waitTarget((t) => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain'));
  const p = await b.newPage('chrome-extension://nnejaecbmnadljdpinaljbdpfcoocain/popup.html');
  const errors = [];
  await p.send('Runtime.enable');
  p.on('Runtime.exceptionThrown', (e) => errors.push(e.exceptionDetails?.exception?.description || e.exceptionDetails?.text));
  const button = (label) => `[...document.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)} || x.querySelector('b')?.textContent === ${JSON.stringify(label)})`;
  const click = async (label) => {
    await p.waitFor(`!!(${button(label)}) && !(${button(label)}).disabled`, 8000).catch((e) => { throw new Error(`no button "${label}": ${e.message}`); });
    await p.eval(`(${button(label)}).click()`);
  };
  const has = (text, ms = 10000) => p.waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, ms)
    .catch(async () => { throw new Error(`"${text}" never showed: ${(await p.eval('document.body.innerText')).slice(0, 600)}`); });
  const until = async (test, what) => {
    for (let n = 0; n < 80; n++) { if (await test(await server())) return; await sleep(250); }
    throw new Error(`server: ${what}`);
  };
  const row = (name) => `[...document.querySelectorAll('.list .item')].find(x => x.querySelector('b')?.firstChild?.textContent === ${JSON.stringify(name)})`;
  const select = async (name) => {
    await p.waitFor('!!' + row(name), 8000);
    await p.eval(`(${row(name)}).click()`);
    await p.waitFor(`document.querySelector('.detail h1')?.textContent === ${JSON.stringify(name)}`, 8000);
  };
  const tick = (name) => p.eval(`(${row(name)}).querySelector('input').click()`);
  const fill = (selector, value, n = 0) => p.eval(`(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${n}];
    el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const attach = (selector, name, text) => p.eval(`(() => { const f = document.querySelector(${JSON.stringify(selector)}), dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)})); f.files = dt.files; f.dispatchEvent(new Event('change')); })()`);

  await p.waitFor("document.querySelectorAll('form input').length >= 3");
  await fill('form input', VAULT);
  await fill('input[type=email]', email);
  await fill('input[type=password]', password);
  await click('Log in');
  await p.waitFor("!!document.querySelector('#search')", 30000);

  // favorite
  await select('Alpha');
  await click('Favorite');
  await until((s) => s.sync.ciphers.some((c) => c.favorite), 'Alpha is a favorite');
  await has('Favorites'.toUpperCase());
  console.log('favorite ok');

  // folders: add, rename, move an item in, list by folder
  await click('More');
  await click('Add a folder');
  await fill('input[aria-label="New folder name"]', 'Work');
  await click('Add');
  await p.waitFor(`!!document.querySelector('input[aria-label="Name of Work"]')`, 8000);
  await fill('input[aria-label="Name of Work"]', 'Projects');
  await click('Rename');
  await p.waitFor(`!!document.querySelector('input[aria-label="Name of Projects"]')`, 8000);
  await click('Back');
  await click('Back');
  await select('Alpha');
  await click('Move…');
  await p.waitFor(`[...document.querySelectorAll('select option')].some(o => o.textContent === 'Projects')`);
  await p.eval(`(() => { const s = document.querySelector('form select'); s.value = [...s.options].find(o => o.textContent === 'Projects').value; })()`);
  await click('Save');
  await until((s) => s.one('Alpha').folder && s.one('Alpha').fav, 'Alpha is in the folder and still a favorite');
  await click('More');
  await click('Projects');
  await has('PROJECTS · 1');
  await p.eval(`document.querySelector('button[title="Show everything"]').click()`);
  console.log('folders ok');

  // collections: list by one, then add the item to a second
  await click('More');
  await click('Shared');
  await has('SHARED · 1');
  await select('Router');
  await click('Move…');
  await has('Family');
  await p.eval(`[...document.querySelectorAll('form label.check')].find(l => l.textContent === 'Family').querySelector('input').click()`);
  await click('Save');
  await until((s) => s.sync.ciphers.find((c) => c.organizationId)?.collectionIds.length === 2, 'in both collections');
  await p.waitFor(`!!document.querySelector('button[title="Show everything"]')`, 8000);
  await p.eval(`document.querySelector('button[title="Show everything"]').click()`);
  console.log('collections ok');

  // clone
  await select('Alpha');
  await click('Clone');
  await until((s) => s.one('Alpha - Clone')?.password === 'pw-Alpha' && !s.one('Alpha - Clone').fav, 'clone');
  await click('Back');
  console.log('clone ok');

  // several at once: to Trash (a re-prompt item asks for the password), restore, delete forever
  await click('More');
  await click('Select several items');
  for (const n of ['Bravo', 'Alpha - Clone', 'Locked']) await tick(n);
  await click('Trash');
  await has('will move to Trash');
  await fill('input[type=password]', 'wrong');
  await click('Move to Trash');
  await has('Wrong master password');
  assert.deepEqual((await server()).gone, [], 'nothing moved on a wrong password');
  await fill('input[type=password]', password);
  await click('Move to Trash');
  await until((s) => s.gone.join() === 'Alpha - Clone,Bravo,Locked', 'three in Trash');
  await click('More');
  await click('Trash');
  await has('Delete forever');
  await tick('Bravo');
  await click('Restore');
  await until((s) => !!s.one('Bravo') && s.gone.length === 2, 'Bravo restored');
  await click('More');
  await click('Trash');
  await has('Delete forever');
  await tick('Alpha - Clone');
  await click('Delete forever');
  await has('This cannot be undone');
  assert.equal((await server()).gone.length, 2, 'the confirm comes before anything is deleted');
  await click('Cancel');
  await has('Delete forever');
  await tick('Alpha - Clone'); // the list is drawn afresh: pick again
  await click('Delete forever');
  await click('Delete forever');
  await until((s) => s.gone.join() === 'Locked' && !s.sync.ciphers.some((c) => c.id === 'none'), 'deleted forever');
  console.log('bulk trash, restore, delete forever ok');

  // SSH key
  await click('More');
  await click('New SSH key');
  await fill('form input', 'Deploy');
  await click('Generate Ed25519 key');
  await p.waitFor(`document.querySelector('textarea.secret').value.includes('OPENSSH')`);
  await click('Save');
  await until((s) => s.one('Deploy')?.sshKey?.publicKey.startsWith('ssh-ed25519 ') && s.one('Deploy').sshKey.privateKey.includes('OPENSSH')
    && s.one('Deploy').sshKey.keyFingerprint.startsWith('SHA256:'), 'SSH key saved');
  await has('SSH');
  await select('Deploy');
  await has('Public key');
  assert.equal(await p.eval(`document.body.innerText.includes('BEGIN OPENSSH')`), false, 'the private key stays masked');
  console.log('ssh key ok');

  // attachment: add, then read back and decrypt
  await click('All'); // saving a key leaves the list on its own chip, as for cards
  await select('Alpha');
  await click('Attach…');
  await p.waitFor(`!!document.querySelector('.files input[type=file]')`);
  await attach('.files input[type=file]', 'note.txt', 'attached text');
  await until((s) => s.sync.ciphers.some((c) => c.attachments?.length), 'attachment uploaded');
  await select('Alpha');
  await has('note.txt');
  await p.eval(`window.saved = []; window.realUrl = URL.createObjectURL; URL.createObjectURL = (blob) => { window.saved.push(blob); return window.realUrl(blob); };
    HTMLAnchorElement.prototype.click = function () {}; void 0`);
  await click('Download');
  await p.waitFor('window.saved.length === 1', 8000);
  assert.equal(await p.eval('window.saved[0].text()'), 'attached text');
  console.log('attachment ok');

  // export needs the master password; the file holds the vault
  await click('More');
  await click('Export');
  await fill('input[type=password]', 'wrong');
  await click('Export');
  await has('Wrong master password');
  assert.equal(await p.eval('window.saved.length'), 1, 'no file on a wrong password');
  await fill('input[type=password]', password);
  await click('Export');
  await p.waitFor('window.saved.length === 2', 15000);
  const file = JSON.parse(await p.eval('window.saved[1].text()'));
  assert.ok(file.items.some((i) => i.name === 'Alpha' && i.login.password === 'pw-Alpha' && i.favorite && file.folders.some((f) => f.id === i.folderId && f.name === 'Projects')));
  assert.ok(file.items.some((i) => i.type === 5 && i.sshKey.privateKey.includes('OPENSSH')));
  console.log('export ok');

  await click('Back');
  await click('Import');
  await attach('input[type=file]', 'in.csv', 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\r\n,,login,Imported,,,0,https://imported.example,me,secret,\r\n');
  await has('1 login');
  await click('Import');
  await until((s) => s.one('Imported')?.password === 'secret', 'imported');
  console.log('import ok');

  await click('More');
  await click('Vault health');
  await has('Weak passwords (', 8000).catch(() => has('WEAK PASSWORDS ('));
  await click('Back to vault');
  console.log('health ok');

  // offline: the edit waits, shows at once, and goes out on the next sync
  const offline = () => p.eval(`window.realFetch ||= window.fetch; window.fetch = () => Promise.reject(new TypeError('Failed to fetch')); void 0`);
  const online = () => p.eval(`window.fetch = window.realFetch; void 0`);
  const editPassword = async (name, value) => {
    await select(name);
    await p.eval(`document.querySelector('.detail button[title="Edit · ${name}"]').click()`);
    await p.waitFor(`!!document.querySelector('form input[type=password]')`);
    await fill('form input[type=password]', value);
    await click('Save');
    await p.waitFor(`!!document.querySelector('#search')`, 8000);
  };
  const stored = () => p.eval(`chrome.storage.local.get(null).then((s) => Object.entries(s).filter(([k]) => k.endsWith(':queue')).map(([, v]) => v).join())`);
  await offline();
  await editPassword('Bravo', 'offline-1');
  await has('1 change waiting to be sent');
  assert.match(await stored(), /^2\./, 'the queue is stored encrypted');
  assert.equal((await server()).one('Bravo').password, 'pw-Bravo');
  await select('Bravo');
  await p.eval(`document.querySelector('.detail button[title="Edit · Bravo"]').click()`);
  await p.waitFor(`document.querySelector('form input[type=password]')?.value === 'offline-1'`, 8000);
  await click('Cancel');
  await online();
  await p.eval(`document.getElementById('sync').click()`);
  await until((s) => s.one('Bravo').password === 'offline-1', 'the queued edit arrived');
  await p.waitFor(`document.getElementById('pending')?.hidden === true`, 8000);
  assert.equal(await stored(), '');
  console.log('offline edit and replay ok');

  // conflict: changed elsewhere meanwhile, so it waits for an answer
  await offline();
  await editPassword('Bravo', 'mine');
  await sleep(1100); // the server's revision date must differ
  const theirs = (await server()).one('Bravo');
  await bw.saveCipher(session, owner.userKey, theirs, { ...theirs, password: 'theirs' });
  await online();
  await p.eval(`document.getElementById('sync').click()`);
  await has('needs your answer');
  assert.equal((await server()).one('Bravo').password, 'theirs', 'a conflict never overwrites');
  await click('Review');
  await click('Keep mine');
  await until((s) => s.one('Bravo').password === 'mine', 'keep mine');
  await has('Nothing is waiting');
  await click('Back');
  console.log('conflict ok');

  // offline Trash
  await offline();
  await select('Imported');
  await p.eval(`document.querySelector('.detail button[title="Edit · Imported"]').click()`);
  await click('Delete');
  await click('Sure?');
  await has('1 change waiting to be sent');
  assert.equal(await p.eval('!!' + row('Imported')), false);
  await online();
  await p.eval(`document.getElementById('sync').click()`);
  await until((s) => s.gone.includes('Imported'), 'queued delete arrived');
  console.log('offline trash ok');

  assert.deepEqual(errors, []);
  console.log('e2e-vault ok');
} finally {
  await b.close();
  front.close();
}
