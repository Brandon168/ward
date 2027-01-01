#!/usr/bin/env node
// Offline unit tests for send.js, vault-health.js, import-export.js, attachments.js and offline-queue.js.
import assert from 'node:assert/strict';
import * as bw from '../bw.js';
import { prepare, read, changes } from '../send.js';
import { entropy, weakness, audit, renderHealthView } from '../vault-health.js';
import * as ie from '../import-export.js';
import * as att from '../attachments.js';
import * as q from '../offline-queue.js';

const tests = [], test = (name, fn) => tests.push([name, fn]);
const rand = () => crypto.getRandomValues(new Uint8Array(64));
const userKey = rand();
const dec = async (s, k = userKey) => new TextDecoder().decode(await bw.decrypt(s, k));
const UUID = '11111111-2222-3333-4444-555555555555';
const jwt = 'x.' + Buffer.from(JSON.stringify({ sub: 'user-1' })).toString('base64url') + '.y';
const session = { server: 'https://vault.example.com', tokens: { access: jwt, refresh: 'r', expires: Date.now() + 3600e3 } };

// --- Send ------------------------------------------------------------------
const stored = async (opts = {}) => {
  const { body, seed } = await prepare(userKey, { name: 'N', text: 'secret', days: 7, limit: 3, password: '', ...opts });
  return { row: { ...body, id: UUID, accessId: 'A'.repeat(22), revisionDate: '2026-12-01T00:00:00Z', accessCount: 0 }, seed };
};
const open = (row) => read(row, userKey, 'https://vault.example.com');

test('Send: create with notes, expiration, visibility flags', async () => {
  const exp = '2026-12-31T12:00:00.000Z';
  const { row } = await stored({ notes: 'private', hidden: false, hideEmail: false, expiration: exp, disabled: true });
  const item = await open(row);
  assert.deepEqual([item.name, item.text, item.notes], ['N', 'secret', 'private']);
  assert.deepEqual([row.hideEmail, row.text.hidden, row.disabled, row.expirationDate, row.maxAccessCount], [false, false, true, exp, 3]);
  assert.ok(Date.parse(row.deletionDate) - Date.now() > 6.9 * 86400e3);
  const plain = (await stored()).row;
  assert.deepEqual([plain.hideEmail, plain.text.hidden, plain.expirationDate, plain.notes], [true, true, null, null]);
});

test('Send: edit changes only what was asked, keeping key, link and password', async () => {
  const { row } = await stored({ password: 'pw', notes: 'keep' });
  const before = await open(row);
  const toggled = await changes(userKey, row, { disabled: true });
  assert.deepEqual([toggled.disabled, toggled.name, toggled.notes, toggled.text.text], [true, row.name, row.notes, row.text.text]);
  assert.equal(toggled.authType, 1);
  assert.ok(!('password' in toggled), 'the server keeps a password that is not sent');
  assert.equal((await changes(userKey, { ...row, disabled: true }, { disabled: false })).disabled, false);
  const exp = '2027-01-02T00:00:00.000Z';
  const edited = await changes(userKey, row, { name: 'M', text: 'new', notes: '', hidden: false, hideEmail: false,
    limit: 0, expirationDate: exp, deletionDate: '2027-01-05T00:00:00.000Z' });
  const after = await open({ ...row, ...edited, maxAccessCount: edited.maxAccessCount });
  assert.deepEqual([after.name, after.text, after.notes, after.link], ['M', 'new', '', before.link]);
  assert.deepEqual([edited.notes, edited.text.hidden, edited.hideEmail, edited.expirationDate, edited.deletionDate],
    [null, false, false, exp, '2027-01-05T00:00:00.000Z']);
  assert.ok(!('maxAccessCount' in edited));
  await assert.rejects(changes(userKey, row, { password: 'other' }), /Invalid Send/);
});

test('Send: password can be added to an unprotected Send', async () => {
  const { row } = await stored();
  const body = await changes(userKey, row, { password: 'pw' });
  assert.deepEqual([body.authType, body.password.length], [1, 44]);
});

test('Send: email-restricted and unfamiliar Sends are read-only', async () => {
  const { row } = await stored();
  for (const bad of [{ emails: 'a@example.com' }, { authType: 0 }, { emails: [] }, { revisionDate: '' }]) {
    assert.equal((await open({ ...row, ...bad })).editable, false, JSON.stringify(bad));
    await assert.rejects(changes(userKey, { ...row, ...bad }, { disabled: true }));
  }
  assert.equal((await open({ ...row, emails: null, authType: undefined })).editable, true);
});

// --- Vault health ----------------------------------------------------------
const login = (name, password, extra = {}) => ({ id: name, type: 1, name, username: 'ann@example.com', password, uris: [], ...extra });

test('Health: weak passwords', async () => {
  for (const p of ['short', 'Password123!', 'p@ssw0rd', 'aaaaaaaaaaaa', 'abcdefgh1234', '98765432']) assert.ok(weakness(p), p);
  assert.match(weakness('annabel-2026', 'annabel@example.com'), /username/);
  for (const p of ['T7#kq9!Lm2vR', 'correct-horse-battery-staple']) assert.equal(weakness(p), null, p);
  assert.ok(entropy('T7#kq9!Lm2vR') > entropy('tttttttttttt'));
});

test('Health: reused, HTTP and missing codes; logins only', async () => {
  const strong = 'T7#kq9!Lm2vR';
  const r = audit([login('a', strong, { uris: ['http://shop.example.com/x'] }), login('b', strong, { totp: 's' }),
    login('c', 'zQ8$wn4@Xe1p', { uris: ['http://192.168.1.1', 'http://nas.local', 'https://ok.example.com'] }),
    login('h', strong, { viewPassword: false }),
    { id: 'n', type: 2, name: 'note', uris: [] }, login('d', '')]);
  assert.equal(r.logins, 5);
  assert.deepEqual(r.reused.map((g) => g.map((i) => i.id)), [['a', 'b']]);
  assert.deepEqual(r.http.map((x) => x.item.id), ['a']);
  assert.equal(r.weak.length, 0);
  assert.equal(r.noTotp, 3);
});

const h = (tag, props = {}, ...kids) => ({ tag, ...props, kids: kids.flat().filter(Boolean) });
const walk = (node, out = []) => (out.push(node), node.kids?.forEach((k) => walk(k, out)), out);
test('Health: view opens items and never prints a password', async () => {
  const opened = [];
  const view = renderHealthView([login('a', 'short')], { h, onOpen: (i) => opened.push(i.id), onBack: () => opened.push('back') });
  const nodes = walk(view);
  nodes.find((n) => n.tag === 'button' && n.kids[0] === 'Open').onclick();
  nodes.find((n) => n.kids?.[0] === 'Back to vault').onclick();
  assert.deepEqual(opened, ['a', 'back']);
  assert.ok(!nodes.some((n) => typeof n === 'string' && n === 'short'));
});

// --- Import / export -------------------------------------------------------
const source = JSON.stringify({ encrypted: false, folders: [{ id: 'f1', name: 'Work, "A"' }], items: [
  { type: 1, name: 'Site', notes: 'line1\nline2', folderId: 'f1', favorite: true, reprompt: 1,
    fields: [{ name: 'pin', value: '12: 34', type: 1 }], passwordHistory: [{ password: 'old', lastUsedDate: '2026-01-01T00:00:00.000Z' }],
    login: { username: 'ann', password: ' p,"w\n', totp: 'JBSWY3DPEHPK3PXP', uris: [{ uri: 'https://a.example.com', match: 1 }, { uri: 'https://b.example.com' }],
      fido2Credentials: [{ credentialId: 'cred', keyValue: 'kv', rpId: 'a.example.com', counter: '0', creationDate: '2026-02-02T00:00:00.000Z' }] } },
  { type: 2, name: 'Note', notes: '=1+1', secureNote: { type: 0 } },
  { type: 3, name: 'Card', card: { number: '4111111111111111', expMonth: '3', code: '123' } },
  { type: 4, name: 'Me', identity: { firstName: 'Ann', email: 'ann@example.com' } },
  { type: 5, name: 'SSH', sshKey: { privateKey: 'priv', publicKey: 'ssh-ed25519 AAAA', keyFingerprint: 'SHA256:x' } },
  { type: 6, name: 'Bank' }, { type: 1, name: '' },
] });

// What the server would hand back after POST /ciphers/import, read with Ward's own vault decryption.
async function imported(parsed) {
  const body = await ie.encryptImport(parsed, userKey);
  const folders = body.folders.map((f, n) => ({ id: `f${n}`, name: f.name }));
  const folderOf = new Map(body.folderRelationships.map((r) => [r.key, `f${r.value}`]));
  const ciphers = body.ciphers.map((c, n) => ({ ...c, id: `c${n}`, folderId: folderOf.get(n) || null, revisionDate: '2026-01-01T00:00:00Z' }));
  const items = await bw.decryptVault({ profile: {}, ciphers }, userKey, undefined, true);
  return { body, items, folders: await ie.decryptFolders(folders, userKey) };
}

test('Import: dry run summary and validation', async () => {
  const p = ie.parseImport('\uFEFF' + source);
  assert.equal(p.summary.text, '1 login, 1 note, 1 card, 1 identity, 1 SSH key, 1 folder, 2 skipped');
  assert.deepEqual(p.skipped.map((s) => s.reason), ['Unsupported item type', 'No name']);
  assert.throws(() => ie.parseImport('{"encrypted":true,"items":[]}'), /unencrypted/);
  assert.throws(() => ie.parseImport('{"nope":1}'), /not a Bitwarden/);
  assert.throws(() => ie.parseImport('{bad'), /damaged/);
  assert.throws(() => ie.parseImport('a,b\n1,2'), /not a Bitwarden CSV/);
  assert.throws(() => ie.parseImport('type,name\nlogin,"x'), /unclosed/);
  assert.equal(ie.parseImport('type,name\ncard,x\nlogin,y,extra').summary.skipped, 2);
});

test('JSON round trip: parse, encrypt, decrypt, export, parse', async () => {
  const first = ie.parseImport(source), { body, items, folders } = await imported(first);
  assert.ok(!JSON.stringify(body).includes('JBSWY3DPEHPK3PXP') && !JSON.stringify(body).includes('example.com'), 'encrypted');
  const second = ie.parseImport(ie.toBitwardenJSON(items, folders));
  const norm = (p) => p.items.map((i) => ({ ...i, folder: p.folders[i.folder] ?? null,
    login: i.login && { ...i.login, fido2Credentials: i.login.fido2Credentials.map((f) => Object.fromEntries(Object.entries(f).filter(([, v]) => v))) } }))
    .sort((a, b) => a.type - b.type);
  assert.deepEqual(norm(second), norm(first));
});

test('CSV round trip: logins and notes, quoting, folders, fields', async () => {
  const first = ie.parseImport(source), { items, folders } = await imported(first);
  const csv = ie.toBitwardenCSV(items, folders);
  assert.ok(csv.startsWith('folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\r\n'));
  const second = ie.parseImport(csv);
  assert.equal(second.summary.text, '1 login, 1 note, 1 folder');
  const site = second.items.find((i) => i.type === 1);
  assert.deepEqual([second.folders[site.folder], site.favorite, site.reprompt, site.notes], ['Work, "A"', true, true, 'line1\nline2']);
  assert.deepEqual([site.login.password, site.login.totp, site.login.uris.map((u) => u.uri)],
    [' p,"w\n', 'JBSWY3DPEHPK3PXP', ['https://a.example.com', 'https://b.example.com']]);
  assert.deepEqual(site.fields, [{ type: 0, name: 'pin', value: '12: 34' }]);
});

test('Export: refuses list entries that would lose data; leaves out organization items', async () => {
  const item = { id: '1', type: 1, name: 'x', uris: [], raw: { fields: [{}] } };
  assert.throws(() => ie.toBitwardenJSON([item]), /full items/);
  assert.throws(() => ie.toBitwardenCSV([{ ...item, raw: { passwordHistory: [{}] } }]), /full items/);
  assert.equal(JSON.parse(ie.toBitwardenJSON([{ ...item, raw: { organizationId: 'o' } }])).items.length, 0);
});

// --- a small fake server ---------------------------------------------------
const server = { ciphers: new Map(), log: [], offline: false, rev: 0, refuse: null, files: new Map(), attachments: new Map() };
const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++server.rev)).toISOString();
const json = (v, status = 200) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { status });
globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
  if (server.offline) throw new TypeError('fetch failed');
  const path = new URL(url).pathname.replace(/^\/api/, '');
  server.log.push(`${method} ${path}`);
  if (server.refuse?.(method, path)) return json({ message: 'no' }, server.status || 400);
  let m;
  if (method === 'POST' && path === '/ciphers/import') { server.imported = JSON.parse(body); return new Response(''); }
  if (method === 'POST' && path === '/ciphers') {
    const c = { ...JSON.parse(body), id: crypto.randomUUID(), revisionDate: stamp() };
    server.ciphers.set(c.id, c);
    return json(c);
  }
  if ((m = path.match(/^\/ciphers\/([\w-]+)\/attachment\/v2$/))) {
    const info = { id: 'att1', ...JSON.parse(body) };
    server.attachments.set(info.id, info);
    return json({ attachmentId: info.id, fileUploadType: server.uploadType ?? 0, url: 'ignored' });
  }
  if ((m = path.match(/^\/ciphers\/([\w-]+)\/attachment\/(\w+)$/))) {
    const [, cipher, a] = m;
    if (method === 'POST') { server.files.set(a, new Uint8Array(await body.get('data').arrayBuffer())); return json(''); }
    if (method === 'DELETE') { server.attachments.delete(a); server.files.delete(a); return json(''); }
    return json({ ...server.attachments.get(a), url: `http://localhost/attachments/${cipher}/${a}?token=t` });
  }
  if ((m = path.match(/^\/attachments\/[\w-]+\/(\w+)$/))) return new Response(server.files.get(m[1]));
  if ((m = path.match(/^\/ciphers\/([\w-]+)(?:\/(delete|archive|unarchive))?$/))) {
    const c = server.ciphers.get(m[1]);
    if (!c) return json({ message: 'missing' }, 404);
    if (method === 'GET') return json(c);
    if (!m[2]) {
      const next = JSON.parse(body);
      if (next.lastKnownRevisionDate !== c.revisionDate) return json({ message: 'The client copy of this cipher is out of date.' }, 400);
      Object.assign(c, next, { id: c.id, revisionDate: stamp() });
      return json(c);
    }
    if (m[2] === 'delete') { c.deletedDate = c.revisionDate = stamp(); return new Response(''); }
    c.archivedDate = m[2] === 'archive' ? stamp() : null;
    c.revisionDate = stamp();
    return json(c);
  }
  return json({ message: 'unknown' }, 404);
};
const reset = () => Object.assign(server, { log: [], offline: false, refuse: null, status: 0, uploadType: 0 });

// --- Attachments -----------------------------------------------------------
const cipherKey = rand();
const item = { id: UUID, key: cipherKey, raw: {} };

test('Attachments: per-file key wrap and round trip, tamper detected', async () => {
  const bytes = new Uint8Array([0, 255, 1, 2, 3]);
  const sealed = await att.sealAttachment(cipherKey, 'a.bin', bytes);
  const fileKey = await bw.decrypt(sealed.key, cipherKey);
  assert.equal(fileKey.length, 64);
  assert.equal(await dec(sealed.fileName, cipherKey), 'a.bin');
  const data = new Uint8Array(await sealed.data.arrayBuffer());
  assert.equal(data[0], 2);
  assert.deepEqual(await att.openAttachment(cipherKey, sealed.key, data), bytes);
  data[data.length - 1] ^= 1;
  await assert.rejects(att.openAttachment(cipherKey, sealed.key, data), /MAC/);
  const legacy = new Uint8Array(await (await bw.encrypt(bytes, cipherKey, true)).arrayBuffer());
  assert.deepEqual(await att.openAttachment(cipherKey, null, legacy), bytes);
});

test('Attachments: upload, list, download, delete', async () => {
  reset();
  const attId = await att.uploadAttachment(session, item, new File([new Uint8Array([9, 8, 7])], 'r.pdf'));
  const info = server.attachments.get(attId);
  assert.equal(info.fileSize, server.files.get(attId).length);
  const rows = await att.listAttachments({ ...item, raw: { attachments: [{ id: attId, fileName: info.fileName, size: '42' }] } });
  assert.deepEqual(rows, [{ id: attId, size: 42, name: 'r.pdf' }]);
  assert.deepEqual(await att.fetchAttachment(session, item, attId), new Uint8Array([9, 8, 7]));
  await att.deleteAttachment(session, item, attId);
  assert.equal(server.attachments.size, 0);
});

test('Attachments: a failed upload removes its record; other hosts are refused', async () => {
  reset();
  server.refuse = (m, p) => m === 'POST' && p.endsWith('/att1');
  await assert.rejects(att.uploadAttachment(session, item, new File(['x'], 'x')), /Upload failed/);
  assert.equal(server.attachments.size, 0);
  reset();
  server.uploadType = 1;
  await assert.rejects(att.uploadAttachment(session, item, new File(['x'], 'x')), /elsewhere/);
  assert.equal(server.attachments.size, 0);
  await assert.rejects(att.uploadAttachment(session, item, new File([], 'empty')));
  assert.equal(att.downloadUrl('https://v.example.com/sub', 'http://localhost/sub/attachments/c/a?token=1', 'c', 'a'),
    'https://v.example.com/sub/attachments/c/a?token=1');
  assert.equal(att.downloadUrl('https://v.example.com', 'https://evil.example.net/attachments/c/a?t', 'c', 'a'),
    'https://v.example.com/attachments/c/a?t');
  assert.throws(() => att.downloadUrl('https://v.example.com', 'https://evil.example.net/x', 'c', 'a'));
});

test('Import: one request, each cipher naming its user', async () => {
  reset();
  await ie.runImport(session, userKey, ie.parseImport(source));
  assert.deepEqual(server.log, ['POST /ciphers/import']);
  assert.ok(server.imported.ciphers.length === 5 && server.imported.ciphers.every((c) => c.encryptedFor === 'user-1'));
  await assert.rejects(ie.runImport(session, userKey, ie.parseImport('type,name\n')), /Nothing/);
});

// --- Offline queue ---------------------------------------------------------
const memory = () => {
  const data = {};
  return { data, get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async (o) => Object.assign(data, o), remove: async (k) => delete data[k] };
};
const v = (name, password = 'pw') => ({ name, username: 'u', password, totp: '', notes: '', uris: ['https://a.example.com'] });
const onServer = async (name) => {
  const raw = await bw.saveCipher(session, userKey, null, v(name));
  return (await bw.decryptVault({ profile: {}, ciphers: [raw] }, userKey))[0];
};
const names = async () => Promise.all([...server.ciphers.values()].filter((c) => !c.deletedDate).map((c) => dec(c.name)));
const fresh = () => { reset(); server.ciphers.clear(); return memory(); };
const add = (store, change) => q.enqueue(store, 'acc', userKey, change);
const run = (store) => q.replay(store, 'acc', userKey, session);
const list = (store) => q.pending(store, 'acc', userKey);

test('Queue: nothing readable at rest; changes merge; sign-out drops it', async () => {
  const store = fresh();
  const id = await add(store, { op: 'create', v: v('Hidden name', 'hunter2-secret') });
  await add(store, { op: 'update', item: { id }, v: { ...v('Renamed', 'hunter2-secret') } });
  assert.deepEqual((await list(store)).map((e) => [e.op, e.name]), [['create', 'Renamed']]);
  assert.match(store.data['acc:queue'], /^2\./);
  assert.ok(!/hunter2|Hidden|Renamed|example/.test(JSON.stringify(store.data)));
  await assert.rejects(q.pending(store, 'acc', rand()), /MAC/);
  await add(store, { op: 'delete', item: { id } });
  assert.deepEqual(store.data, {});
  await add(store, { op: 'create', v: v('x') });
  await q.clearQueue(store, 'acc');
  assert.deepEqual(store.data, {});
});

test('Queue: offline keeps everything, then replays in order', async () => {
  const store = fresh(), a = await onServer('A'), b = await onServer('B');
  await add(store, { op: 'create', v: v('New') });
  await add(store, { op: 'update', item: a, v: v('A2', 'changed') });
  await add(store, { op: 'archive', item: a });
  await add(store, { op: 'delete', item: b });
  server.offline = true;
  assert.deepEqual(await run(store), { done: 0, conflicts: 0, failed: 0, offline: true, left: 4 });
  server.offline = false;
  server.log = [];
  assert.deepEqual(await run(store), { done: 4, conflicts: 0, failed: 0, offline: false, left: 0 });
  assert.deepEqual(server.log.filter((l) => !l.startsWith('GET')).map((l) => l.replace(/[a-f0-9-]{36}/, ':id')),
    ['POST /ciphers', 'PUT /ciphers/:id', 'PUT /ciphers/:id/archive', 'PUT /ciphers/:id/delete']);
  assert.deepEqual((await names()).sort(), ['A2', 'New']);
  const saved = server.ciphers.get(a.id);
  assert.ok(saved.archivedDate);
  assert.equal(await dec(saved.passwordHistory[0].password), 'pw');
});

test('Queue: a new item edited after an offline attempt lands once, with the edit', async () => {
  const store = fresh(), id = await add(store, { op: 'create', v: v('Draft') });
  server.offline = true;
  await run(store);
  await add(store, { op: 'update', item: { id, uris: [] }, v: v('Final') });
  server.offline = false;
  assert.equal((await run(store)).done, 2);
  assert.deepEqual(await names(), ['Final']);
});

test('Queue: a remote change is a conflict, never overwritten; theirs or mine', async () => {
  for (const choice of ['theirs', 'mine']) {
    const store = fresh(), a = await onServer('A'), b = await onServer('B');
    await add(store, { op: 'update', item: a, v: v('mine') });
    await add(store, { op: 'archive', item: a });
    await add(store, { op: 'delete', item: b });
    await bw.saveCipher(session, userKey, a, v('theirs'));
    const r = await run(store);
    assert.deepEqual([r.done, r.conflicts, r.left], [1, 1, 2]);
    const [first] = await list(store);
    assert.ok(first.conflict.revision);
    assert.equal((await run(store)).done, 0, 'held until answered');
    assert.deepEqual(await names(), ['theirs']);
    await q.resolve(store, 'acc', userKey, first.qid, choice);
    assert.equal((await run(store)).left, 0);
    assert.deepEqual(await names(), [choice]);
  }
});

test('Queue: HTTP 409 and Vaultwarden’s out-of-date 400 are conflicts', async () => {
  // the change lands between the queue's check and its write
  for (const [status, message] of [[409, 'conflict'], [400, 'The client copy of this cipher is out of date.']]) {
    const store = fresh(), a = await onServer('A'), real = globalThis.fetch;
    await add(store, { op: 'update', item: a, v: v('mine') });
    globalThis.fetch = (url, o) => (o?.method === 'PUT' ? Promise.resolve(json({ message }, status)) : real(url, o));
    try { assert.equal((await run(store)).conflicts, 1); } finally { globalThis.fetch = real; }
    assert.ok((await list(store))[0].conflict);
  }
});

test('Queue: deleted elsewhere, refusals and server errors', async () => {
  let store = fresh(), a = await onServer('A');
  await add(store, { op: 'update', item: a, v: v('x') });
  server.ciphers.clear();
  assert.equal((await run(store)).conflicts, 1);
  const [gone] = await list(store);
  await assert.rejects(q.resolve(store, 'acc', userKey, gone.qid, 'mine'), /server/);
  await q.resolve(store, 'acc', userKey, gone.qid, 'theirs');
  assert.deepEqual(store.data, {});

  store = fresh(); a = await onServer('A');
  await add(store, { op: 'update', item: a, v: v('x') });
  await add(store, { op: 'create', v: v('other') });
  server.refuse = (m, p) => m === 'PUT' && p.endsWith(a.id);
  let r = await run(store);
  assert.deepEqual([r.done, r.failed, r.left], [1, 1, 1]);
  assert.match((await list(store))[0].error, /400/);
  server.status = 503;
  r = await run(store);
  assert.deepEqual([r.offline, r.failed, r.left], [true, 0, 1]);
  server.refuse = null;
  assert.equal((await run(store)).done, 1);
  await assert.rejects(add(store, { op: 'delete', item: { id: 'z', raw: { edit: false } } }), /read-only/);
});

test('Queue: discarding a change while it is being sent leaves the others queued', async () => {
  const store = fresh(), a = await onServer('A'), real = globalThis.fetch;
  await add(store, { op: 'update', item: a, v: v('x') });
  const [{ qid }] = await list(store);
  globalThis.fetch = async (url, o) => {
    if (o?.method === 'PUT') {
      await q.resolve(store, 'acc', userKey, qid, 'theirs');
      await add(store, { op: 'create', v: v('unrelated') });
      server.refuse = (m) => m === 'POST'; // keep the new one queued, to see that it still is
    }
    return real(url, o);
  };
  try { await run(store); } finally { globalThis.fetch = real; server.refuse = null; }
  assert.deepEqual((await list(store)).map((e) => e.name), ['unrelated']);
});

test('Attachments: cloud downloads come from Bitwarden only', () => {
  const at = (link) => att.downloadUrl('https://vault.bitwarden.com', link, UUID, 'att1');
  assert.ok(at('https://bitwarden.blob.core.windows.net/attachments/a?sig=1'));
  for (const bad of ['https://192.168.1.1/x', 'https://evilbitwarden.com/x', 'http://bitwarden.blob.core.windows.net/x']) assert.throws(() => at(bad));
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n', e); }
}
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
