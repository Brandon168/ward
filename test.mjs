// Offline checks for bw.js; add --integration to run the optional throwaway Vaultwarden checks:
//   docker run -d --name bwlite-vw -p 127.0.0.1:8099:80 -e I_REALLY_WANT_VOLATILE_STORAGE=true vaultwarden/server
//   node test.mjs --integration
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as bw from './bw.js';
import { mutateAccounts, withStateLock, clearSessionForLock, AUTO_LOCK_CHOICES, autoLockMinutes, shouldAutoLock, lockEverything } from './coord.js';
import { fillTab, formFrameAllowed } from './autofill.js';
import * as touch from './touch.js';
import * as pin from './pin.js';
import { storeSync, strip, hasInvocation, SIGNALR_PING, syncOpenVault } from './sync.js';
import * as gen from './gen.js';
import { securityKeyPrompt } from './twostep.js';

globalThis.hashwasm = createRequire(import.meta.url)('./vendor/argon2.umd.min.js');
const SERVER = process.env.SERVER || 'http://localhost:8099';
const PASSWORD = 'correct horse battery staple';

// Offline checks
assert.equal((await bw.totp('otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8', 59e3)).code, '94287082'); // RFC 6238
assert.equal((await bw.totp('otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&period=60', 59e3)).period, 60);
assert.equal((await bw.totp('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ', 1111111109e3)).code, '081804');
assert.deepEqual(strip({ id: '1', name: 'Org', raw: { edit: false }, key: 'k', notes: 'n', fields: [], history: ['old'] }),
  { id: '1', name: 'Org', note: true, ro: true }, 'sync.js strip preserves ro and drops history');
{
  // SignalR ReceiveMessage invocation frame builder (mirrors Vaultwarden MessagePack layout).
  const encStr = (s) => { const b = new TextEncoder().encode(s); return b.length < 32 ? [0xa0 | b.length, ...b] : [0xd9, b.length, ...b]; };
  const frame = (target, args) => {
    const body = [0x95, 0x01, 0x80, 0xc0, ...encStr(target), 0x90 | args.length, ...args.flat()];
    return body.length < 128 ? [body.length, ...body] : [(body.length & 0x7f) | 0x80, body.length >> 7, ...body];
  };
  const note = (type) => [0x83, ...encStr('ContextId'), 0xc0, ...encStr('Type'), type, ...encStr('Payload'), 0x81, ...encStr('RevisionDate'), 0xd7, 0xff, 0, 0, 0, 0, 0, 0, 0, 0];
  // Exact frame captured from Vaultwarden (Send create Type 12, delete Type 14).
  const realCreate = '9c01950180c0ae526563656976654d6573736167659183a9436f6e746578744964c0a4547970650ca75061796c6f616483a24964d92432663265346530382d353130612d343063622d396665362d373230336133336663393631a6557365724964d92436626664353736612d626334662d343932372d623539642d313933343836303337346331ac5265766973696f6e44617465d7ffb0de94a06b32f8b7';
  const hex = (s) => new Uint8Array(s.match(/../g).map((x) => parseInt(x, 16)));
  assert.equal(hasInvocation(hex(realCreate)), false, 'captured Vaultwarden Send create frame skips /sync');
  assert.equal(hasInvocation(hex(realCreate.replace('547970650c', '547970650e'))), false, 'captured Vaultwarden Send delete frame skips /sync');
  assert.equal(hasInvocation(hex(realCreate.replace('547970650c', '5479706500'))), true, 'captured Vaultwarden cipher update frame triggers /sync');
  for (const t of [12, 13, 14]) assert.equal(hasInvocation(new Uint8Array(frame('ReceiveMessage', [note(t)]))), false, `Send update type ${t} skips /sync`);
  for (const t of [0, 5, 11]) assert.equal(hasInvocation(new Uint8Array(frame('ReceiveMessage', [note(t)]))), true, `vault update type ${t} triggers /sync`);
  assert.equal(hasInvocation(new Uint8Array([...SIGNALR_PING, ...frame('ReceiveMessage', [note(12)])])), false, 'ping + Send skips /sync');
  assert.equal(hasInvocation(new Uint8Array([...frame('ReceiveMessage', [note(12)]), ...frame('ReceiveMessage', [note(0)])])), true, 'Send + vault triggers /sync');
  assert.equal(hasInvocation(new Uint8Array(frame('OtherTarget', [note(12)]))), true, 'unknown target fails safe to /sync');
  assert.equal(hasInvocation(new Uint8Array([0x05, 0x95, 0x01, 0x80, 0xc0, 0xa0])), true, 'minimal/ambiguous invocation fails safe to /sync');
  assert.equal(hasInvocation(new Uint8Array(frame('ReceiveMessage', [note(12), note(0)]))), true, 'mixed args fails safe to /sync');
  // Deeply nested MessagePack arrays (>32 levels) inside an invocation frame must not overflow the call stack (#20)
  const nested = new Uint8Array(202);
  nested[0] = 0x92; nested[1] = 0x01; // invocation frame (type 1) whose second element is nested 200 deep
  nested.fill(0x91, 2, 201);
  nested[201] = 0x01;
  const framedNested = new Uint8Array([202 | 0x80, 1, ...nested]);
  assert.equal(hasInvocation(framedNested), true, 'deeply nested MessagePack frame fails safe without RangeError');
}
await assert.rejects(bw.totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=7'), /digits/i);
await assert.rejects(bw.totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=100000'), /digits/i);
await assert.rejects(bw.totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=-1'), /period/i);
await assert.rejects(bw.totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=999999999'), /period/i);
await assert.rejects(bw.totp('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=MD5'), /algorithm/i);
await assert.rejects(bw.totp('otpauth://totp/x?secret=&digits=6'), /secret/i);
const k = crypto.getRandomValues(new Uint8Array(64));
assert.equal(new TextDecoder().decode(await bw.decrypt(await bw.encrypt('héllo', k), k)), 'héllo');
await assert.rejects(bw.decrypt(await bw.encrypt('x', k), crypto.getRandomValues(new Uint8Array(64))), /MAC mismatch/);
const jwt = `x.${Buffer.from(JSON.stringify({ sub: 'user' })).toString('base64url')}.x`;
const oldFetch = globalThis.fetch;
let savedBody;
globalThis.fetch = async (_url, options) => (savedBody = JSON.parse(options.body), { ok: true, text: async () => JSON.stringify({ id: 'saved' }) });
const rawUnknown = { id: 'raw', revisionDate: '1', type: 1, data: { opaque: 'keep' }, login: {} };
await bw.saveCipher({ server: 'https://vault.example', tokens: { access: jwt, expires: Date.now() + 60e3 } }, k,
  { id: 'raw', raw: rawUnknown, key: k, password: 'old', uris: [] },
  { name: 'Name', username: 'u', password: 'new', totp: '', notes: '', uris: [] });
globalThis.fetch = oldFetch;
assert.deepEqual(savedBody.data, { opaque: 'keep' }, 'unknown cipher fields survive an edit');
assert.equal(savedBody.lastKnownRevisionDate, '1', 'edits keep the revision captured by the form for optimistic concurrency');
{ // custom fields: decrypted only when an item is opened (full), saved from the edit form, kept when the form sends none
  const dec = async (x) => (x ? new TextDecoder().decode(await bw.decrypt(x, k)) : null);
  const raw = { id: 'cf', revisionDate: '2', type: 1, login: {}, fields: [
    { type: 0, name: await bw.encrypt('PIN', k), value: await bw.encrypt('1234', k) },
    { type: 1, name: await bw.encrypt('API key', k), value: await bw.encrypt('sk-secret', k) },
    { type: 3, name: await bw.encrypt('Email', k), value: null, linkedId: 100 }] };
  const sync = { profile: {}, ciphers: [raw] };
  assert.equal((await bw.decryptVault(sync, k))[0].fields, undefined, 'a sync (the list) skips custom fields');
  const full = (await bw.decryptVault(sync, k, null, true))[0];
  assert.deepEqual(full.fields, [{ type: 0, name: 'PIN', value: '1234' }, { type: 1, name: 'API key', value: 'sk-secret' },
    { type: 3, name: 'Email', value: '', linkedId: 100 }]);
  const s = { server: 'https://vault.example', tokens: { access: jwt, expires: Date.now() + 60e3 } };
  const save = async (fields) => {
    globalThis.fetch = async (_url, options) => (savedBody = JSON.parse(options.body), { ok: true, text: async () => '{}' });
    try { await bw.saveCipher(s, k, { ...full, raw }, { name: 'n', username: '', password: '', totp: '', notes: '', uris: [], fields }); } finally { globalThis.fetch = oldFetch; }
    return savedBody.fields;
  };
  assert.equal((await save(undefined)).length, 3, 'without fields from the form the stored ones go back untouched');
  const out = await save([{ type: 1, name: 'API key', value: 'sk-new' }, { type: 2, name: 'Admin', value: 'true' }, { type: 1, name: 'Org', keep: 1 },
    { type: 3, name: 'Email', linkedId: 100 }]);
  assert.deepEqual(await Promise.all(out.map(async (f) => [f.type, await dec(f.name), await dec(f.value), f.linkedId])),
    [[1, 'API key', 'sk-new', null], [2, 'Admin', 'true', null], [1, 'Org', 'sk-secret', null], [3, 'Email', null, 100]]);
  assert.equal(out[2].value, raw.fields[1].value, 'a value the organization hides goes back as stored');
  assert.equal(await save([]), null, 'removing every field clears them');
  await assert.rejects(save([{ type: 3, name: 'x' }]), /linked/i);
}
await assert.rejects(bw.saveCipher({ server: 'https://vault.example', tokens: { access: jwt, expires: Date.now() + 60e3 } }, k,
  { id: 'ro', raw: { edit: false }, key: k }, { name: 'x', username: '', password: '', totp: '', notes: '', uris: [] }), /read-only/i);
await assert.rejects(bw.saveCipher({ server: 'https://vault.example', tokens: { access: jwt, expires: Date.now() + 60e3 } }, k,
  { id: 'missing' }, { name: 'x', username: '', password: '', totp: '', notes: '', uris: [] }), /incomplete/i);
const item = (uris, m) => ({ uris, m });
assert.ok(bw.matches(item(['https://accounts.google.com/login']), 'https://mail.google.com/'));
assert.ok(bw.matches(item(['github.com']), 'https://github.com/login'));
assert.ok(!bw.matches(item(['https://a.co.uk']), 'https://b.co.uk/'));
assert.ok(!bw.matches(item(['http://192.168.1.10']), 'http://10.0.1.10/'));
assert.ok(!bw.matches(item(['androidapp://com.foo']), 'https://evil.com/'));
assert.equal(bw.baseDomain('login.github.io'), 'login.github.io');
assert.equal(bw.baseDomain('foo.pages.dev'), 'foo.pages.dev');
assert.equal(bw.baseDomain('a.co.uk'), 'a.co.uk');
assert.ok(bw.isPublicSuffix('github.io'));
assert.ok(!bw.isPublicSuffix('login.github.io'));
assert.ok(!bw.matches(item(['https://alice.github.io']), 'https://bob.github.io/'));
assert.ok(!bw.matches(item(['https://alice.pages.dev']), 'https://bob.pages.dev/'));
assert.equal(bw.baseDomain('city.kawasaki.jp'), 'city.kawasaki.jp'); // PSL exception
assert.equal(bw.baseDomain('a.b.ck'), 'a.b.ck'); // PSL wildcard
assert.equal(bw.baseDomain('BÜCHER.DE'), 'xn--bcher-kva.de'); // IDNA normalization
assert.ok(bw.matches(item(['https://BÜCHER.DE']), 'https://xn--bcher-kva.de/'));
assert.ok(bw.isPublicSuffix('公司.cn'), 'Unicode PSL rules are normalized to IDNA');
assert.equal(bw.baseDomain('alice.公司.cn'), 'alice.xn--55qx5d.cn');
assert.ok(!bw.matches(item(['https://alice.公司.cn']), 'https://bob.公司.cn/'));
const ror = { origins: ['https://facebook.com', 'https://www.facebook.com', 'not a url', 'https://github.io', 'https://a.messenger.com', 'https://instagram.com', 'https://meta.com', 'https://muse.ai', 'https://sixth.example', 'https://www.instagram.com'] };
assert.ok(bw.relatedOrigin(ror, 'https://www.facebook.com'));
assert.ok(bw.relatedOrigin(ror, 'https://www.instagram.com'), 'a label already seen still counts after the limit');
assert.ok(!bw.relatedOrigin(ror, 'https://sixth.example'), 'only 5 distinct labels count');
assert.ok(!bw.relatedOrigin(ror, 'https://m.facebook.com'));
assert.ok(!bw.relatedOrigin({}, 'https://www.facebook.com'));
assert.ok(!bw.matches({ uris: ['https://old.invalid'], d: ['example.com'] }, 'https://example.com/', null));
// per-URI match types: 1 host, 2 starts with, 3 exact, 4 regex, 5 never
assert.ok(bw.matches(item(['https://a.example.com'], [1]), 'https://a.example.com/x'));
assert.ok(!bw.matches(item(['https://a.example.com'], [1]), 'https://b.example.com/'));
assert.ok(!bw.matches(item(['https://a.example.com:8443'], [1]), 'https://a.example.com/'));
assert.ok(bw.matches(item(['https://example.com/app'], [2]), 'https://example.com/app/login'));
assert.ok(!bw.matches(item(['https://example.com/app'], [2]), 'https://example.com/other'));
assert.ok(bw.matches(item(['https://example.com/login'], [3]), 'https://example.com/login'));
assert.ok(!bw.matches(item(['https://example.com/login'], [3]), 'https://example.com/login?x'));
assert.ok(bw.matches(item(['^https://(www\\.)?example\\.com/'], [4]), 'https://www.example.com/a'));
assert.ok(!bw.matches(item(['(unclosed'], [4]), 'https://example.com/'));
// Non-HTTP(S) schemes must never match HTTPS pages (#6)
for (const u of ['ssh://admin.company.com', 'ftp://company.com', 'postgres://db.company.com:5432/app', 'androidapp://company.com', 'mailto:user@company.com']) {
  assert.equal(bw.domainOf(u), null, `domainOf rejects non-web scheme: ${u}`);
  for (const m of [0, 1, 2]) assert.ok(!bw.matches(item([u], [m]), 'https://company.com/'), `match ${m} rejects ${u} on https page`);
}
assert.equal(bw.domainOf('example.com:8443/login'), 'example.com', 'schemeless host with port still matches');
assert.ok(bw.matches(item(['example.com:8443'], [1]), 'https://example.com:8443/'), 'host match allows schemeless host:port');
// bw.api() and post() enforce redirect: 'error', credentials: 'omit', cache: 'no-store' (#8)
{
  const realFetch = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, text: async () => '{}', json: async () => ({ kdf: 0, kdfIterations: 600000 }) }; };
  try {
    await bw.api({ server: 'https://vault.example.com', tokens: { access: 'tok', expires: Date.now() + 3600e3 } }, '/sync');
    await bw.prelogin('https://vault.example.com', 'a@example.com');
  } finally { globalThis.fetch = realFetch; }
  assert.equal(calls[0].init.redirect, 'error', 'bw.api disables redirects');
  assert.equal(calls[0].init.credentials, 'omit', 'bw.api omits cookies');
  assert.equal(calls[0].init.cache, 'no-store', 'bw.api disables HTTP cache');
  assert.equal(calls[1].init.redirect, 'error', 'post disables redirects');
  assert.equal(calls[1].init.credentials, 'omit', 'post omits cookies');
  assert.equal(calls[1].init.cache, 'no-store', 'post disables HTTP cache');
}
// HOTP URIs are rejected as TOTP (#22)
await assert.rejects(bw.totp('otpauth://hotp/Example:alice?secret=JBSWY3DPEHPK3PXP&counter=1'), /Only TOTP/);
assert.ok((await bw.totp('otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP')).code.length === 6);
assert.ok(!bw.matches(item(['https://example.com'], [5]), 'https://example.com/'));
assert.ok(bw.matches(item(['https://example.com', 'https://x.org'], [5, null]), 'https://x.org/'));
// equivalent domains
const eq = bw.equivalents([['youtube.com', 'google.com', 'google.co.uk']]);
assert.ok(bw.matches(item(['https://accounts.google.com']), 'https://www.youtube.com/', eq));
assert.ok(bw.matches(item(['https://google.co.uk']), 'https://accounts.google.com/', eq));
assert.ok(!bw.matches(item(['https://accounts.google.com']), 'https://www.youtube.com/'));
const transitive = bw.equivalents([['one.example', 'two.example'], ['two.example', 'three.example']]);
assert.ok(bw.matches(item(['https://one.example']), 'https://three.example/', transitive));
assert.ok(!bw.matches({ bad: true }, 'https://example.com/'));
// best first: last used, then vault order
const logins = [{ a: 'v2', id: '1', uris: ['x.com'] }, { a: 'v1', id: '2', uris: ['x.com'] }, { a: 'v1', id: '3', uris: ['y.com'] }];
const rank = (a) => ['v1', 'v2'].indexOf(a);
assert.deepEqual(bw.forSite(logins, 'https://x.com/', null, rank).map((i) => i.id), ['2', '1']);
assert.deepEqual(bw.forSite(logins, 'https://x.com/', null, rank, { 'v2:1': 5 }).map((i) => i.id), ['1', '2']);
const perVaultEq = new Map([
  ['v1', bw.equivalents([['one.example', 'shared.example']])],
  ['v2', bw.equivalents([['two.example', 'other.example']])],
]);
const grouped = [{ a: 'v1', id: 'one', uris: ['https://one.example'] }, { a: 'v2', id: 'two', uris: ['https://two.example'] }];
assert.deepEqual(bw.forSite(grouped, 'https://shared.example/', (i) => perVaultEq.get(i.a), rank).map((i) => i.id), ['one']);
{ // an edited URL keeps the match type of the URL in its place
  const k = crypto.getRandomValues(new Uint8Array(64)), realFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_, o) => ((body = JSON.parse(o.body)), { ok: true, text: async () => '{}' });
  const s = { server: 'https://vault.example', tokens: { access: `x.${btoa('{"sub":"u"}')}.y`, expires: Infinity } };
  const old = { id: 'c', key: k, uris: ['https://old.example'], raw: { id: 'c', login: { uris: [{ uri: '2.x', match: 3 }] } } };
  await bw.saveCipher(s, k, old, { name: 'n', uris: ['https://new.example'] }).finally(() => (globalThis.fetch = realFetch));
  assert.equal(body.login.uris[0].match, 3);
  // match types chosen in the edit form are saved as given; a bad one or a broken regex is refused
  globalThis.fetch = async (_, o) => ((body = JSON.parse(o.body)), { ok: true, text: async () => '{}' });
  await bw.saveCipher(s, k, old, { name: 'n', uris: ['https://a.example', 'https://b.example'], match: [1, null] });
  assert.deepEqual(body.login.uris.map((u) => u.match), [1, null]);
  await assert.rejects(bw.saveCipher(s, k, old, { name: 'n', uris: ['https://a.example'], match: [9] }), /match types/);
  await assert.rejects(bw.saveCipher(s, k, old, { name: 'n', uris: ['(x'], match: [4] }), /regular expression/);
  globalThis.fetch = realFetch;
}
{ // the default match detection (Settings > Matching) applies to URLs without their own
  const gym = item(['https://gym.example.com']);
  assert.ok(bw.matches(gym, 'https://qb.example.com/'), 'base domain by default');
  assert.equal(bw.setDefaultMatch(1), 1);
  assert.ok(!bw.matches(gym, 'https://qb.example.com/'), 'host default keeps a subdomain login on its subdomain');
  assert.ok(bw.matches(gym, 'https://gym.example.com/login'));
  assert.ok(bw.matches(item(['https://gym.example.com'], [0]), 'https://qb.example.com/'), 'an explicit base domain still wins');
  assert.equal(bw.setDefaultMatch(5), 0, 'never and unknown values fall back to base domain');
  assert.equal(bw.setDefaultMatch(undefined), 0);
}

// Two popup-like contexts must merge account patches while one is suspended;
// the second writer must never replace the first writer's latest list.
let accountRows = [{ id: 'a', label: 'A' }];
const accountStorage = {
  async get() { return { accounts: structuredClone(accountRows) }; },
  async set({ accounts }) { await new Promise((resolve) => setTimeout(resolve, 0)); accountRows = structuredClone(accounts); },
};
const oldLocks = globalThis.navigator?.locks;
Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: {
  queue: Promise.resolve(),
  request(_name, _options, fn) { const job = this.queue.catch(() => {}).then(fn); this.queue = job.catch(() => {}); return job; },
} });
await Promise.all([
  mutateAccounts(accountStorage, async (rows) => { await new Promise((resolve) => setTimeout(resolve, 2)); return rows.map((a) => ({ ...a, label: 'renamed' })); }),
  mutateAccounts(accountStorage, (rows) => [...rows, { id: 'b', label: 'B' }]),
]);
assert.deepEqual(accountRows, [{ id: 'a', label: 'renamed' }, { id: 'b', label: 'B' }]);
await mutateAccounts(accountStorage, (rows) => rows.filter((a) => a.id !== 'a'));
await mutateAccounts(accountStorage, (rows) => rows.map((a) => a.id === 'a' ? { ...a, persistKey: 'stale' } : a));
assert.ok(!accountRows.some((a) => a.id === 'a'), 'a removed account cannot be resurrected by a stale patch');
if (oldLocks) Object.defineProperty(globalThis.navigator, 'locks', { configurable: true, value: oldLocks });
else delete globalThis.navigator.locks;
const oldChrome = globalThis.chrome;
let fillCalls = 0;
const fillTargets = [];
globalThis.chrome = { scripting: { executeScript: async ({ target, files, func }) => {
  fillCalls++;
  fillTargets.push(target);
  if (files) return [];
  if (target.allFrames) return frames;
  return [{ result: true }];
} } };
let frames = [{ frameId: 0, result: ['https://example.com/login', 'https://example.com'] }];
let authorized = false;
assert.equal(await fillTab(1, { uris: ['https://example.com'] }, null, null, async () => authorized), false);
assert.equal(fillCalls, 0, 'fill does not inject before the authorization guard');
authorized = true;
assert.equal(await fillTab(1, { uris: ['https://example.com'] }, null, null, async () => authorized), true);
assert.deepEqual(fillTargets, [{ tabId: 1, allFrames: true }, { tabId: 1, allFrames: true }, { tabId: 1, frameIds: [0] }],
  'fill checks every frame and fills only the matching one');
// A trusted app's sign-in card (an app the user trusts): its top frame matches as the site the card names, and only there.
const adp = { uris: ['https://my.adp.com'] }, apps = bw.cardApps(['https://app.example.com']);
assert.deepEqual(bw.cardApps(undefined), [], 'no app is trusted until the user adds one');
assert.deepEqual(apps, ['https://app.example.com'], 'a listed https origin is trusted');
assert.deepEqual(bw.cardApps(['https://a.example', 'http://b.example', 'https://x.example/path', 7]), ['https://a.example'], 'only https origins');
assert.deepEqual(bw.cardApps([]), [], 'an emptied list stays empty');
assert.equal(bw.siteUrl('ADP.com'), 'https://adp.com/');
for (const bad of ['adp', 'adp.com/x', 'https://adp.com', 'a b.com', '', null]) assert.equal(bw.siteUrl(bad), null, `not a site: ${bad}`);
frames = [{ frameId: 0, result: ['https://app.example.com/', 'https://app.example.com'] }];
fillTargets.length = 0;
assert.equal(await fillTab(1, adp, null, null, async () => true), false, 'no card: the app page is not adp.com');
assert.equal(await fillTab(1, adp, null, null, async () => true, { origins: apps, site: 'adp.com' }), true, 'the card names adp.com');
for (const [f, why] of [[{ frameId: 0, result: ['https://evil.example/', 'https://evil.example'] }, 'an untrusted page'],
  [{ frameId: 3, result: ['https://app.example.com/x', 'https://app.example.com'] }, 'a frame inside the app'],
  [{ frameId: 0, result: ['https://app.example.com/', 'null'] }, 'a sandboxed document']]) {
  frames = [f];
  assert.equal(await fillTab(1, adp, null, null, async () => true, { origins: apps, site: 'adp.com' }), false, `${why} can't name a site`);
}
{ // 0.20.0: a fill of a login with a TOTP, with "Fill the one-time code on the next page" on, arms the tab and starts
  // otp.js in the login's frames; without the switch, a TOTP, or on a sign-in card it doesn't
  const sess = new Map(), calls = [];
  globalThis.chrome = {
    storage: { session: { set: async (o) => Object.entries(o).forEach(([k, v]) => sess.set(k, v)) } },
    scripting: { executeScript: async (o) => {
      calls.push(o);
      if (o.files || o.args?.length === 2 && typeof o.args[1] === 'number') return [];
      if (o.target.allFrames) return String(o.func).includes('self.origin') ? [{ frameId: 0, result: ['https://example.com/login', 'https://example.com'] }]
        : [{ frameId: 0, result: 'https://example.com/login' }, { frameId: 2, result: 'https://ads.example/' }];
      return [{ result: true }];
    } },
  };
  const login = { a: 'v', id: 'x', uris: ['https://example.com'], totp: 'JBSWY3DPEHPK3PXP' };
  assert.equal(await fillTab(5, login, null, null, async () => true, null, true), true);
  assert.equal(sess.get('otpNext:5')?.id, 'x', 'the tab is armed');
  assert.deepEqual(calls.filter((c) => c.files?.includes('otp.js')).map((c) => c.target.frameIds), [[0]], 'otp.js only in the login\'s frame');
  sess.clear();
  await fillTab(5, login, null, null, async () => true, null, false);
  await fillTab(5, { ...login, totp: '' }, null, null, async () => true, null, true);
  assert.equal(sess.size, 0, 'switch off, or no TOTP: nothing armed');
  // 0.22.0: the sign-in-after-fill flag reaches bwliteFill only when asked for, and never for a re-prompt login
  const goes = async (item, submit) => {
    calls.length = 0;
    await fillTab(5, item, null, null, async () => true, null, false, submit);
    return calls.find((c) => c.args?.length === 6)?.args[5];
  };
  assert.equal(await goes(login, true), true, 'asked: the page may sign in');
  assert.equal(await goes(login), false, 'by default: fill only');
  assert.equal(await goes({ ...login, reprompt: 1 }, true), false, 'never for a login that asks for the master password');
  // #1906: a per-frame rule: a frame on a "not here" site fills but never signs in
  assert.equal(await goes(login, (href) => !href.startsWith('https://example.com/')), false, 'the frame\'s own URL decides');
  assert.equal(await goes(login, () => true), true);
  // review: on a trusted app's sign-in card the rule sees the claimed site, not the app's own URL
  const seen = [];
  await fillTab(5, { ...login, uris: ['https://site.example'] }, null, null, async () => true, { origins: ['https://example.com'], site: 'site.example' },
    false, (u) => (seen.push(u), true));
  assert.match(seen[0] || '', /^https:\/\/site\.example/, 'the claimed site decides');
}
if (oldChrome) globalThis.chrome = oldChrome;
else delete globalThis.chrome;
console.log('offline checks ok');

// --- Ward hardening -------------------------------------------------------------
assert.throws(() => bw.checkKdf({ kdf: 0, kdfIterations: 1 }), /Refusing PBKDF2/, 'a server cannot ask for 1 PBKDF2 iteration');
assert.throws(() => bw.checkKdf({ kdf: 0, kdfIterations: 5e7 }), /Refusing PBKDF2/, 'nor an absurd count that hangs the popup');
assert.throws(() => bw.checkKdf({ kdf: 1, kdfIterations: 1, kdfMemory: 64, kdfParallelism: 4 }), /Refusing Argon2id/);
assert.throws(() => bw.checkKdf({ kdf: 1, kdfIterations: 3, kdfMemory: 1, kdfParallelism: 4 }), /Refusing Argon2id/);
assert.throws(() => bw.checkKdf({ kdf: 1, kdfIterations: 3, kdfMemory: 64 * 1024, kdfParallelism: 4 }), /Refusing Argon2id/);
assert.throws(() => bw.checkKdf({ kdf: 7 }), /Unsupported KDF/);
bw.checkKdf({ kdf: 0, kdfIterations: 600000 });
bw.checkKdf({ kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 });
await assert.rejects(bw.makeMasterKey('pw', 'a@b.c', { kdf: 0, kdfIterations: 1 }), /Refusing PBKDF2/, 'unlock checks the stored KDF too');
const a2 = { kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 };
assert.ok(bw.kdfWeaker({ kdf: 0, kdfIterations: 600000 }, a2), 'Argon2id to PBKDF2 is a downgrade');
assert.ok(bw.kdfWeaker({ ...a2, kdfMemory: 16 }, a2));
assert.ok(bw.kdfWeaker({ kdf: 0, kdfIterations: 100000 }, { kdf: 0, kdfIterations: 600000 }));
assert.ok(!bw.kdfWeaker({ kdf: 0, kdfIterations: 600000 }, { kdf: 0, kdfIterations: 600000 }));
assert.ok(!bw.kdfWeaker(a2, { kdf: 0, kdfIterations: 600000 }), 'PBKDF2 to Argon2id is fine');
assert.ok(!bw.kdfWeaker(a2, undefined), 'first login: nothing pinned');
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ kdf: 0, kdfIterations: 1 }) });
  await assert.rejects(bw.login('https://vault.example', 'a@b.c', 'pw', 'dev'), /Refusing PBKDF2/, 'login refuses a weak prelogin before sending any hash');
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ kdf: 0, kdfIterations: 600000 }) });
  await assert.rejects(bw.login('https://vault.example', 'a@b.c', 'pw', 'dev', null, null, a2), /weaker key derivation/, 'a re-login cannot be downgraded');
  globalThis.fetch = realFetch;
}
const wi = (uris, m) => ({ uris, m });
assert.ok(!bw.matches(wi(['https://bank.com']), 'http://x.bank.com/'), 'an https login is never offered on an http page');
assert.ok(!bw.matches(wi(['bank.com']), 'http://bank.com/'), 'schemeless public hosts count as https');
assert.ok(bw.matches(wi(['http://legacy.example']), 'http://legacy.example/'), 'explicit http:// still matches http');
assert.ok(bw.matches(wi(['192.168.1.1']), 'http://192.168.1.1/'), 'router by IP');
assert.ok(bw.matches(wi(['nas.local:5000']), 'http://nas.local:5000/'), 'local host with port');
assert.ok(bw.matches(wi(['bank.com']), 'https://www.bank.com/'), 'https base-domain matching unchanged');
assert.ok(!bw.matches(wi(['https://bank.com'], [2]), 'https://bank.com.evil.net/'), 'starts-with compares the origin first');
assert.ok(bw.matches(wi(['https://bank.com/login'], [2]), 'https://bank.com/login?next=1'));
assert.ok(!bw.matches(wi(['https://bank.com/login'], [2]), 'https://bank.com/other'));
assert.equal(autoLockMinutes(undefined), 30);
assert.equal(autoLockMinutes(0), 0);
assert.equal(autoLockMinutes(7), 30, 'unknown choices fall back to the default');
assert.ok(shouldAutoLock('locked', {}), 'screen lock locks by default');
assert.ok(shouldAutoLock('idle', { autoLock: 5 }));
assert.ok(!shouldAutoLock('active', {}));
assert.ok(!shouldAutoLock('locked', { neverLock: true }), 'Never lock overrides auto-lock');
assert.ok(!shouldAutoLock('locked', { autoLock: 0 }), '"when the browser quits" ignores screen lock');
{
  const mem = (init) => { const d = new Map(Object.entries(init)); return { d,
    get: async (k) => { const ks = k == null ? [...d.keys()] : Array.isArray(k) ? k : [k]; return Object.fromEntries(ks.filter((x) => d.has(x)).map((x) => [x, structuredClone(d.get(x))])); },
    set: async (o) => { for (const [x, v] of Object.entries(o)) d.set(x, structuredClone(v)); },
    remove: async (k) => { for (const x of [].concat(k)) d.delete(x); },
    clear: async () => d.clear() }; };
  const pinStub = { v: 1, kdf: 'pbkdf2', iterations: 600000, salt: 'AA==', wrapped: { a: { iv: 'AA==', ct: 'AA==' } }, persist: false };
  const l = mem({ accounts: [{ id: 'a', persistKey: 'k' }, { id: 'b' }] });
  const s = mem({ 'a:key': 'k', 'a:list': '[]', 'pending:3': { password: 'x' }, 'draft:popup': { view: 'edit' }, 'save:1': {}, 'pk:1': {}, pinUnlock: pinStub, pinFails: 2 });
  await lockEverything(l, s);
  assert.deepEqual(l.d.get('accounts'), [{ id: 'a' }, { id: 'b' }], 'auto-lock drops persisted keys');
  assert.deepEqual([...s.d.keys()].sort(), ['pinFails', 'pinUnlock'], 'auto-lock clears keys, lists, drafts and hand-offs while preserving session PIN');
  assert.deepEqual(s.d.get('pinUnlock'), pinStub);
  assert.equal(s.d.get('pinFails'), 2);
}
console.log('ward hardening checks ok');

{ // Touch ID unlock: PRF output -> HKDF -> AES-GCM wrapped user keys; a mock authenticator returns SHA-256(salt).
  const prfOf = async (salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', salt));
  const calls = [];
  const mockCreds = {
    create: async ({ publicKey: o }) => (calls.push(['create', o]), { rawId: new Uint8Array([1, 2, 3]).buffer, authenticatorAttachment: 'platform',
      getClientExtensionResults: () => ({ prf: { enabled: true } }) }),
    get: async ({ publicKey: o }) => {
      calls.push(['get', o]);
      const first = (await prfOf(o.extensions.prf.eval.first)).buffer;
      return { getClientExtensionResults: () => ({ prf: { results: { first } } }) };
    },
  };
  Object.defineProperty(globalThis.navigator, 'credentials', { value: mockCreds, configurable: true });
  const k1 = crypto.getRandomValues(new Uint8Array(64)), k2 = crypto.getRandomValues(new Uint8Array(64));
  const rec = await touch.enroll(null, [['a', k1], ['b', k2]]);
  assert.equal(calls[0][1].rp.id, undefined, 'extension pages leave rp.id to the browser (extension origin)');
  assert.equal(calls[1][1].rpId, undefined);
  assert.equal(calls[0][1].authenticatorSelection.userVerification, 'required');
  assert.equal(calls[1][1].userVerification, 'required', 'every PRF evaluation needs user verification');
  assert.ok(!JSON.stringify(rec).includes(Buffer.from(k1).toString('base64')), 'the raw key is never stored');
  const got = new Map(await touch.unlockKeys(rec, undefined, Date.now()));
  assert.deepEqual(got.get('a'), k1);
  assert.deepEqual(got.get('b'), k2);
  const swapped = { ...rec, wrapped: { a: rec.wrapped.b, b: rec.wrapped.a } };
  await assert.rejects(touch.unlockKeys(swapped, undefined, Date.now()), /no vault key/, 'a wrapped key is bound to its vault id');
  await assert.rejects(touch.unlockKeys(rec, undefined, Date.now() - 15 * 864e5), /every 14 days/);
  await assert.rejects(touch.unlockKeys(rec), /every 14 days/, 'no password ever typed: password first');
  // Ward auto-prompts as it opens only while the password is not due (popup.js start()).
  assert.equal(touch.passwordDue(Date.now()), false, 'typed now: not due');
  assert.equal(touch.passwordDue(Date.now() - 13 * 864e5), false, '13 days: not due');
  assert.equal(touch.passwordDue(Date.now() - 15 * 864e5), true, '15 days: due');
  assert.equal(touch.passwordDue(Date.now() + 60e3), true, 'clock rollback (future passwordAt): due');
  assert.equal(touch.passwordDue(undefined), true, 'never typed: due');
  assert.equal(rec.passwordAt, undefined, 'enrolling cannot reset the password timer');
  mockCreds.get = async () => ({ getClientExtensionResults: () => ({ prf: {} }) });
  await assert.rejects(touch.unlockKeys(rec, undefined, Date.now()), /without a PRF result/);
  mockCreds.create = async () => ({ rawId: new Uint8Array([9]).buffer, getClientExtensionResults: () => ({ prf: { enabled: false } }) });
  await assert.rejects(touch.enroll(null, [['a', k1]]), /does not support the WebAuthn PRF/);
  delete globalThis.navigator.credentials;
}
console.log('touch id checks ok');

{ // PIN unlock: session PBKDF2-SHA256 600k and local Argon2id 64 MiB, AAD-bound AES-256-GCM, 5-strike wipe, 14-day expiry.
  const mem = (init = {}) => { const d = new Map(Object.entries(init)); return { d,
    get: async (k) => { const ks = k == null ? [...d.keys()] : Array.isArray(k) ? k : [k]; return Object.fromEntries(ks.filter((x) => d.has(x)).map((x) => [x, structuredClone(d.get(x))])); },
    set: async (o) => { for (const [x, v] of Object.entries(o)) d.set(x, structuredClone(v)); },
    remove: async (k) => { for (const x of [].concat(k)) d.delete(x); },
    clear: async () => d.clear() }; };
  const k1 = crypto.getRandomValues(new Uint8Array(64)), k2 = crypto.getRandomValues(new Uint8Array(64));
  // Session PIN (default): PBKDF2-SHA256 600k, any non-empty PIN accepted
  const sRec = await pin.createRecord('1234', [['a', k1], ['b', k2]], { persist: false });
  assert.equal(sRec.kdf, 'pbkdf2');
  assert.equal(sRec.iterations, 600_000);
  assert.equal(sRec.persist, false);
  assert.ok(!JSON.stringify(sRec).includes(Buffer.from(k1).toString('base64')), 'raw vault key is never stored');
  const sGot = new Map(await pin.unlockKeys(sRec, '1234', 0)); // session PIN does not expire on passwordAt=0
  assert.deepEqual(sGot.get('a'), k1);
  assert.deepEqual(sGot.get('b'), k2);
  // Single-char PIN works (no arbitrary length rules); KDF bounds enforced (#7)
  const shortRec = await pin.createRecord('7', [['a', k1]], { persist: false, kdfOpts: { iterations: 100_000 } });
  assert.deepEqual((await pin.unlockKeys(shortRec, '7'))[0][1], k1);
  await assert.rejects(pin.createRecord('', [['a', k1]]), /Enter a PIN/);
  await assert.rejects(pin.createRecord('1234', [['a', k1]], { persist: false, kdfOpts: { iterations: 1000 } }), /out of bounds/);
  await assert.rejects(pin.unlockKeys({ ...shortRec, iterations: 1 }, '7'), /not set up|out of bounds/);
  await assert.rejects(pin.unlockKeys({ ...shortRec, iterations: 5_000_000 }, '7'), /not set up|out of bounds/);
  // Wrong PIN and AAD mismatch
  await assert.rejects(pin.unlockKeys(sRec, '9999'), (e) => e.wrongPin === true);
  const swapped = { ...sRec, wrapped: { a: sRec.wrapped.b, b: sRec.wrapped.a } };
  await assert.rejects(pin.unlockKeys(swapped, '1234'), (e) => e.wrongPin === true, 'wrapped key is AAD-bound to accountId');
  // Local PIN: Argon2id 64 MiB / 3 / 4 + 14-day passwordAt cadence
  const lRec = await pin.createRecord('my-passphrase', [['a', k1]], { persist: true });
  assert.equal(lRec.kdf, 'argon2id');
  assert.equal(lRec.memory, 64);
  assert.equal(lRec.iterations, 3);
  assert.equal(lRec.parallelism, 4);
  assert.equal(lRec.persist, true);
  const now = Date.now();
  assert.deepEqual((await pin.unlockKeys(lRec, 'my-passphrase', now))[0][1], k1);
  await assert.rejects(pin.unlockKeys(lRec, 'my-passphrase', now - 15 * 864e5, now), (e) => e.needPassword === true, 'local PIN enforces 14-day master password cadence');
  await assert.rejects(pin.unlockKeys(lRec, 'my-passphrase', 0, now), (e) => e.needPassword === true);
  await assert.rejects(pin.unlockKeys(lRec, 'wrong', now, now), (e) => e.wrongPin === true);
  // Storage placement, cross-store cleanup, 5-strike wipe, and account pruning
  const local = mem(), session = mem();
  await pin.savePin(local, session, sRec);
  assert.ok(session.d.has('pinUnlock') && !local.d.has('pinUnlock'));
  for (let i = 1; i <= 4; i++) {
    const r = await pin.recordPinFail(local, session, false);
    assert.deepEqual(r, { fails: i, remaining: 5 - i, wiped: false });
  }
  const fifth = await pin.recordPinFail(local, session, false);
  assert.deepEqual(fifth, { fails: 5, remaining: 0, wiped: true }, '5th wrong session PIN wipes pinUnlock');
  assert.ok(!session.d.has('pinUnlock') && !session.d.has('pinFails'));
  // Local PIN 5-strike wipe (pinFails in local, survives session clear)
  await pin.savePin(local, session, lRec);
  assert.ok(local.d.has('pinUnlock') && !session.d.has('pinUnlock'));
  for (let i = 1; i <= 4; i++) await pin.recordPinFail(local, session, true);
  assert.equal(local.d.get('pinFails'), 4);
  const fifthLocal = await pin.recordPinFail(local, session, true);
  assert.equal(fifthLocal.wiped, true, '5th wrong local PIN wipes pinUnlock');
  assert.ok(!local.d.has('pinUnlock') && !local.d.has('pinFails'));
  // attemptUnlock counts fails before KDF: concurrent wrong guesses cannot exceed MAX_PIN_FAILS (#7)
  {
    const l2 = mem(), s2 = mem();
    await pin.savePin(l2, s2, shortRec);
    let lock = Promise.resolve();
    const withLock = (fn) => (lock = lock.then(fn, fn));
    const results = await Promise.all(Array.from({ length: 7 }, (_, idx) =>
      pin.attemptUnlock(l2, s2, `bad${idx}`, 0, withLock).then(() => 'ok', (e) => e)));
    assert.ok(results.every((r) => r instanceof Error), 'all concurrent wrong guesses fail');
    assert.ok(results.some((r) => r.wiped === true), 'reaching 5 fails wipes pinUnlock');
    assert.equal(await pin.readPin(l2, s2), null, 'pinUnlock is wiped after concurrent guesses');
    // Aborted 5th attempt (pinFails already at 5 in storage) is rejected immediately by readPin/attemptUnlock
    await pin.savePin(l2, s2, shortRec);
    await s2.set({ pinFails: 5 });
    assert.equal(await pin.readPin(l2, s2), null, 'readPin wipes stale record with pinFails >= 5');
    // 5th attempt with the RIGHT PIN still succeeds and resets pinFails
    await pin.savePin(l2, s2, shortRec);
    await s2.set({ pinFails: 4 });
    const unlocked5 = await pin.attemptUnlock(l2, s2, '7', 0, withLock);
    assert.deepEqual(unlocked5[0][1], k1, '5th attempt with correct PIN succeeds');
    assert.equal(s2.d.get('pinFails'), undefined, 'successful 5th attempt resets pinFails');
  }
  // prunePinAccount
  await pin.savePin(local, session, sRec);
  const afterA = await pin.prunePinAccount(local, session, 'a');
  assert.deepEqual(Object.keys(afterA.wrapped), ['b']);
  const afterB = await pin.prunePinAccount(local, session, 'b');
  assert.equal(afterB, null);
  assert.ok(!session.d.has('pinUnlock'));
}
console.log('pin unlock checks ok');

{ // Cards and identities: field recognition (formfill.js), values, frames, brands
  const ctx = {}; ctx.globalThis = ctx;
  vm.runInNewContext(await readFile('./formfill.js', 'utf8'), ctx);
  const C = (h) => ctx.wardClassify(h, 'card'), I = (h) => ctx.wardClassify(h, 'identity');
  // Stripe Elements and other autocomplete-tagged fields
  assert.equal(C({ ac: 'cc-number', text: 'cardnumber' }), 'cc-number');
  assert.equal(C({ ac: 'cc-exp', text: 'exp-date' }), 'cc-exp');
  assert.equal(C({ ac: 'cc-csc', text: 'cvc' }), 'cc-csc');
  assert.equal(C({ ac: 'billing cc-name' }), 'cc-name');
  assert.equal(I({ ac: 'shipping address-line1' }), 'address-line1');
  assert.equal(I({ ac: 'section-ship shipping postal-code' }), 'postal-code');
  // heuristics on name/id/label
  assert.equal(C({ text: 'card-number Card number' }), 'cc-number');
  assert.equal(C({ text: 'ccExpMonth Expiration month' }), 'cc-exp-month');
  assert.equal(C({ text: 'expYear Expiry year' }), 'cc-exp-year');
  assert.equal(C({ text: 'expiry MM / YY' }), 'cc-exp');
  assert.equal(C({ text: 'cvv Security code' }), 'cc-csc');
  assert.equal(C({ text: 'nameOnCard Name on card' }), 'cc-name');
  assert.equal(C({ text: 'creditCardName' }), 'cc-name');
  assert.equal(I({ text: 'firstName First name' }), 'given-name');
  assert.equal(I({ text: 'last_name' }), 'family-name');
  assert.equal(I({ text: 'zip ZIP code' }), 'postal-code');
  assert.equal(I({ text: 'address2 Apartment, suite, etc.' }), 'address-line2');
  assert.equal(I({ text: 'address1 Street address' }), 'address-line1');
  assert.equal(I({ text: 'city' }), 'address-level2');
  assert.equal(I({ text: 'state State' }), 'address-level1');
  assert.equal(I({ text: 'country Country/Region' }), 'country');
  assert.equal(I({ type: 'email', text: 'contact' }), 'email');
  assert.equal(I({ type: 'tel', text: 'phone' }), 'tel');
  assert.equal(I({ text: 'company Company name' }), 'organization');
  assert.equal(I({ text: 'fullName Full name' }), 'name');
  // a billing form like Skipify's paylink: floating labels only, autocomplete="off", a state <select>
  assert.equal(I({ ac: 'off', text: 'First name' }), 'given-name');
  assert.equal(I({ ac: 'off', text: 'Last name' }), 'family-name');
  assert.equal(I({ ac: 'off', text: 'Address' }), 'address-line1');
  assert.equal(I({ ac: 'off', text: 'City' }), 'address-level2');
  assert.equal(I({ text: 'st State' }), 'address-level1');
  assert.equal(I({ ac: 'off', text: 'Zip code' }), 'postal-code');
  assert.equal(C({ ac: 'off', text: 'First name' }), null, 'and none of them is a card field');
  assert.equal(C({ ac: 'off', text: 'Card number' }), 'cc-number');
  assert.equal(I({ text: 'address[zip]' }), 'postal-code', 'zip before the plain address rule');
  assert.equal(I({ text: 'billing-address-city' }), 'address-level2');
  assert.deepEqual([...ctx.wardValueFor('address-level1', { state: 'TX' })], ['TX', 'TX', 'Texas'], 'a state select may list codes or names');
  assert.deepEqual([...ctx.wardValueFor('address-level1', { state: 'texas' })], ['texas', 'TX', 'Texas']);
  assert.equal(ctx.wardValueFor('address-level1', { state: 'Ontario' }), 'Ontario');
  // never cross-fill: login fields and the other kind
  assert.equal(I({ ac: 'username', text: 'username' }), null, 'login fields are left alone');
  assert.equal(I({ ac: 'current-password' }), null);
  assert.equal(C({ type: 'email', text: 'email' }), null, 'a card never fills the email');
  assert.equal(I({ ac: 'cc-number' }), null, 'an identity never fills a card field');
  assert.equal(C({ text: 'search' }), null);
  // values
  const card = { cardholderName: 'Ann Lee', number: '4111 1111 1111 1111', expMonth: '3', expYear: '2029', code: '123', brand: 'Visa' };
  const V = (k, el) => ctx.wardValueFor(k, card, el);
  assert.equal(V('cc-number'), '4111111111111111');
  assert.equal(V('cc-exp', { placeholder: 'MM / YY' }), '03/29');
  assert.equal(V('cc-exp', { placeholder: 'MM/YYYY' }), '03/2029');
  assert.equal(V('cc-exp', { maxLength: 4 }), '0329');
  assert.deepEqual([...V('cc-exp-month')].slice(0, 4), ['03', '3', 'march', 'mar']);
  assert.equal(V('cc-exp-year', { maxLength: 2 })[0], '29');
  assert.equal(V('cc-exp-year', {})[0], '2029');
  assert.equal(ctx.wardValueFor('name', { firstName: 'Ann', middleName: 'B', lastName: 'Lee' }), 'Ann B Lee');
  assert.equal(ctx.wardValueFor('street-address', { address1: '1 Main St', address2: 'Apt 2' }, { tagName: 'INPUT' }), '1 Main St, Apt 2');
  // frames
  const T = 'https://shop.example.com/checkout';
  assert.ok(formFrameAllowed('card', T, 'https://shop.example.com/pay'));
  assert.ok(formFrameAllowed('card', T, 'https://cdn.example.com/frame'), 'same site');
  assert.ok(formFrameAllowed('card', T, 'https://js.stripe.com/v3/elements-inner-card.html'), 'payment provider');
  assert.ok(formFrameAllowed('card', T, 'https://assets.braintreegateway.com/hosted-fields'));
  assert.ok(!formFrameAllowed('identity', T, 'https://js.stripe.com/v3/'), 'identities stay on the site');
  assert.ok(!formFrameAllowed('card', T, 'https://ads.tracker.net/frame'), 'not any third party');
  assert.ok(!formFrameAllowed('card', T, 'https://evilstripe.com/x'), 'suffix match is on a label boundary');
  assert.ok(!formFrameAllowed('card', 'http://shop.example.com/', 'http://shop.example.com/'), 'https only');
  assert.ok(!formFrameAllowed('card', T, 'http://js.stripe.com/'), 'https frames only');
  assert.equal(bw.cardBrand('4111111111111111'), 'Visa');
  assert.equal(bw.cardBrand('5555 5555 5555 4444'), 'Mastercard');
  assert.equal(bw.cardBrand('2221000000000009'), 'Mastercard');
  assert.equal(bw.cardBrand('378282246310005'), 'Amex');
  assert.equal(bw.cardBrand('6011111111111117'), 'Discover');
  assert.equal(bw.cardBrand(''), '');
  // cards and identities never match a site (no autofill badge, menu or shortcut)
  assert.ok(!bw.matches({ type: 3, uris: [] }, 'https://shop.example.com/'));
}
console.log('cards and identities: recognition, values, frames ok');

// Passkeys: a credential made by passkeyCreate signs assertions its public key verifies
const fromB64u = (s) => Buffer.from(s, 'base64url');
const challenge = bw.b64u(crypto.getRandomValues(new Uint8Array(32)));
const created = await bw.passkeyCreate({ challenge, rp: { name: 'Ex' }, user: { id: 'dXNlcg', name: 'ben' } }, 'https://login.example.com', 'example.com');
const pkReg = created.result.response;
assert.deepEqual(JSON.parse(fromB64u(pkReg.clientDataJSON)), { type: 'webauthn.create', challenge, origin: 'https://login.example.com', crossOrigin: false });
const regAuth = fromB64u(pkReg.authenticatorData);
assert.deepEqual(new Uint8Array(regAuth.subarray(0, 32)), new Uint8Array(nodeCrypto.createHash('sha256').update("example.com").digest()));
assert.equal(regAuth[32], 0x5d);
assert.deepEqual(new Uint8Array(regAuth.subarray(55, 55 + 16)), bw.credIdBytes(created.passkey.credentialId));
assert.ok(fromB64u(pkReg.attestationObject).includes(regAuth), 'attestationObject embeds authData');
async function verifyGet(passkey, publicKeyB64u) {
  const as = (await bw.passkeyGet(passkey, { challenge }, 'https://example.com')).response;
  const signed = Buffer.concat([fromB64u(as.authenticatorData), nodeCrypto.createHash('sha256').update(fromB64u(as.clientDataJSON)).digest()]);
  assert.ok(nodeCrypto.verify('sha256', signed, { key: fromB64u(publicKeyB64u), format: 'der', type: 'spki' }, fromB64u(as.signature)), 'assertion verifies');
  assert.equal(as.userHandle, 'dXNlcg');
}
for (let i = 0; i < 20; i++) await verifyGet(created.passkey, pkReg.publicKey); // DER edge cases (leading zero / high bit) vary per signature
assert.deepEqual(bw.credIdBytes('b64.AAEC'), new Uint8Array([0, 1, 2]));
console.log('passkey create + sign ok');

// The page bridge forwards an allowlist, never the page's arbitrary message object.
const bridgeListeners = {}, bridgePosts = [], bridgeRuntime = [];
const bridgeWindow = {};
const bridgeContext = {
  window: bridgeWindow, top: bridgeWindow, location: { origin: 'https://example.com' },
  addEventListener: (name, fn) => (bridgeListeners[name] = fn),
  postMessage: (m, origin) => bridgePosts.push({ m, origin }),
  chrome: {
    runtime: {
      sendMessage: async (m) => (bridgeRuntime.push(m), { bwliteRes: m.bwliteReq, fallback: true, secret: 'discard' }),
      onMessage: { addListener: (fn) => (bridgeListeners.runtime = fn) },
    },
  },
};
vm.runInNewContext(await readFile('./bridge.js', 'utf8'), bridgeContext);
await bridgeListeners.message({ source: bridgeWindow, data: {
  bwliteReq: 'bridge-1', kind: 'get', options: { challenge: 'c', rpId: 'example.com', evil: 'discard' }, evil: 'discard',
} });
assert.equal(JSON.stringify(bridgeRuntime), JSON.stringify([{ bwliteReq: 'bridge-1', kind: 'get', options: { challenge: 'c', rpId: 'example.com' } }]));
assert.equal(JSON.stringify(bridgePosts[0]), JSON.stringify({ m: { bwliteRes: 'bridge-1', fallback: true }, origin: 'https://example.com' }));
bridgeListeners.runtime({ bwliteRes: 'bridge-1', fallback: true, secret: 'discard' });
assert.equal(bridgePosts.at(-1).m.secret, undefined);
bridgeListeners.runtime({ bwliteRes: 'bridge-1', result: {
  id: 'id', rawId: 'raw', type: 'public-key', clientExtensionResults: { credProps: { rk: true }, secret: 'discard' },
  response: { signature: 's', secret: 'discard' },
} });
assert.equal(bridgePosts.at(-1).m.result.response.secret, undefined);
assert.equal(JSON.stringify(bridgePosts.at(-1).m.result.clientExtensionResults), JSON.stringify({ credProps: { rk: true } }));
await bridgeListeners.message({ source: bridgeWindow, data: {
  bwliteReq: 'bridge-2', kind: 'get', options: { challenge: 'c', allowCredentials: [{ id: 'ok' }, { noId: true }] },
} });
assert.deepEqual(bridgeRuntime.at(-1).options.allowCredentials, [{ id: 'ok' }, { noId: true }], 'bridge does not broaden malformed credential lists');
await bridgeListeners.message({ source: bridgeWindow, data: { bwliteReq: 'bridge-3', kind: 'get', options: null } });
assert.equal(JSON.stringify(bridgePosts.at(-1)), JSON.stringify({ m: { bwliteRes: 'bridge-3', fallback: true }, origin: 'https://example.com' }), 'malformed requests fall back immediately');
await bridgeListeners.message({ source: bridgeWindow, data: {
  bwliteReq: 'bridge-4', kind: 'create', options: { challenge: 'c', authenticatorSelection: { authenticatorAttachment: 'cross-platform' }, evil: 'discard' },
} });
assert.deepEqual(bridgeRuntime.at(-1).options.authenticatorSelection, { authenticatorAttachment: 'cross-platform' }, 'unsupported requirements reach the authoritative validator');
bridgeContext.chrome.runtime.sendMessage = () => { throw new Error('Extension context invalidated.'); }; // extension reloaded under the page
await bridgeListeners.message({ source: bridgeWindow, data: { bwliteReq: 'bridge-5', kind: 'get', options: { challenge: 'c' } } });
assert.equal(JSON.stringify(bridgePosts.at(-1).m), JSON.stringify({ bwliteRes: 'bridge-5', fallback: true }), 'a dead extension context hands the request to the browser');
bridgeContext.chrome.runtime.sendMessage = async (m) => (bridgeRuntime.push(m), { bwliteRes: m.bwliteReq, fallback: true });
await bridgeListeners.message({ source: bridgeWindow, data: { bwliteReq: 'bridge-7', kind: 'create', conditional: true, options: { challenge: 'c' } } });
assert.equal(bridgeRuntime.at(-1).conditional, undefined, 'only sign-in can be passkey autofill');
bridgeContext.chrome.runtime.sendMessage = async (m) => (bridgeRuntime.push(m), { bwliteRes: m.bwliteReq, hold: true, secret: 'discard' });
await bridgeListeners.message({ source: bridgeWindow, data: { bwliteReq: 'bridge-6', kind: 'get', conditional: true, options: { challenge: 'c' } } });
assert.equal(bridgeRuntime.at(-1).conditional, true, 'passkey autofill is marked as such');
assert.equal(JSON.stringify(bridgePosts.at(-1).m), JSON.stringify({ bwliteRes: 'bridge-6', hold: true }));
{ // in a subframe the bridge carries no passkey traffic, only the paste report
  const frameListeners = {};
  vm.runInNewContext(await readFile('./bridge.js', 'utf8'), { window: {}, top: {}, location: { origin: 'https://pay.example' },
    addEventListener: (name, fn) => (frameListeners[name] = fn), chrome: { runtime: { sendMessage: async () => null, onMessage: { addListener: () => (frameListeners.runtime = true) } } } });
  assert.deepEqual(Object.keys(frameListeners), ['paste'], 'a frame listens for pastes only');
}
{ // a trusted paste is reported, with nothing about it
  const before = bridgeRuntime.length;
  bridgeListeners.paste({ isTrusted: false, target: { tagName: 'INPUT' } });
  for (const tagName of ['TEXTAREA', 'DIV', 'BODY']) bridgeListeners.paste({ isTrusted: true, target: { tagName } }); // chat boxes, rich text
  assert.equal(bridgeRuntime.length, before, 'a page-made paste, or one into a textarea or rich text, is not reported');
  bridgeListeners.paste({ isTrusted: true, target: { tagName: 'INPUT', value: 'secret' } });
  assert.equal(JSON.stringify(bridgeRuntime.slice(before)), JSON.stringify([{ wardPaste: true }]));
  bridgeContext.chrome.runtime.sendMessage = () => { throw new Error('Extension context invalidated.'); };
  bridgeListeners.paste({ isTrusted: true, target: { tagName: 'INPUT' } }); // a dead context stays quiet
  bridgeContext.chrome.runtime.sendMessage = async (m) => (bridgeRuntime.push(m), { bwliteRes: m.bwliteReq, hold: true, secret: 'discard' });
  bridgeRuntime.length = before;
}
assert.equal(bridgeContext.wardHeld, 'bridge-6', 'inpage.js can see that Ward holds it');
bridgeListeners.runtime({ bwliteRes: 'bridge-6', fallback: true, device: true, secret: 'discard' });
assert.equal(JSON.stringify(bridgePosts.at(-1).m), JSON.stringify({ bwliteRes: 'bridge-6', fallback: true, device: true }));
assert.equal(bridgeContext.wardHeld, null, 'answered: no longer held');
bridgeContext.wardHeld = 'bridge-8';
await bridgeListeners.message({ source: bridgeWindow, data: { wardCondEnd: 'bridge-8', evil: 'discard' } });
assert.equal(JSON.stringify(bridgeRuntime.at(-1)), JSON.stringify({ wardCondEnd: 'bridge-8' }), 'an abort carries only its id');
assert.equal(bridgeContext.wardHeld, null);
console.log('bridge boundary checks ok');

// Minimal Chrome storage/runtime harness for service-worker regressions; no browser or Docker is needed.
const changesListeners = [], runtimeListeners = [], tabUpdates = [], sentTabs = [], createdWindows = [], installedListeners = [], openedPopups = [];
const menuItems = [], menuClicks = [], offscreenMessages = [], alarmsCreated = [];
const makeArea = (area) => {
  const data = new Map();
  const keyList = (keys) => keys === null ? [...data.keys()] : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
  return {
    data,
    async get(keys) { const out = {}; for (const k of keyList(keys)) if (data.has(k)) out[k] = data.get(k); return out; },
    async set(values) { const changes = {}; for (const [k, v] of Object.entries(values)) { changes[k] = { oldValue: data.get(k), newValue: v }; data.set(k, v); } for (const fn of changesListeners) await fn(changes, area); },
    async remove(keys) { const changes = {}; for (const k of keyList(keys)) if (data.has(k)) { changes[k] = { oldValue: data.get(k) }; data.delete(k); } for (const fn of changesListeners) await fn(changes, area); },
    async clear() { return this.remove([...data.keys()]); },
  };
};
const localStore = makeArea('local'), sessionStore = makeArea('session');
const manifestJson = JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'));
const registered = new Map(); // content scripts background.js registers (Settings > Autofill)
globalThis.chrome = {
  storage: {
    local: localStore, session: sessionStore,
    onChanged: { addListener: (fn) => changesListeners.push(fn) },
  },
  action: { setBadgeBackgroundColor: () => {}, setBadgeText: async () => {}, openPopup: async (o) => { openedPopups.push(o); } },
  commands: { onCommand: { addListener: () => {} } },
  tabs: {
    query: async () => [], get: async (id) => ({ id, url: 'https://two.example/home' }),
    sendMessage: async (...args) => sentTabs.push(args),
    onUpdated: { addListener: (fn) => tabUpdates.push(fn) }, onRemoved: { addListener: () => {} },
  },
  windows: { create: async (o) => createdWindows.push(o), update: async () => {} },
  runtime: { id: 'ward-test', onMessage: { addListener: (fn) => runtimeListeners.push(fn) }, sendMessage: async (m) => (offscreenMessages.push(m), { ok: true }),
    getManifest: () => manifestJson, onInstalled: { addListener: (fn) => installedListeners.push(fn) } },
  scripting: { executeScript: async () => [],
    registerContentScripts: async (list) => list.forEach((x) => { if (registered.has(x.id)) throw new Error(`Duplicate script ID '${x.id}'`); registered.set(x.id, x); }),
    getRegisteredContentScripts: async ({ ids } = {}) => [...registered.values()].filter((x) => !ids || ids.includes(x.id)),
    unregisterContentScripts: async ({ ids } = {}) => ids.forEach((id) => registered.delete(id)) },
  contextMenus: { create: (o) => menuItems.push(o), removeAll: async () => { menuItems.length = 0; }, onClicked: { addListener: (fn) => menuClicks.push(fn) } },
  offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
  alarms: { create: (name, o) => alarmsCreated.push([name, o]) },
};
await import(`./background.js?offline=${Date.now()}`);
// After Update now the reload's onInstalled ('update') opens Ward again where the click was; a stale, automatic or
// other-version marker, or an install, opens nothing.
{
  const v = manifestJson.version, fire = async (reason) => { for (const fn of installedListeners) await fn({ reason }); };
  const windowsBefore = createdWindows.length;
  for (const [u, reason] of [[{ to: v, at: Date.now() - 3 * 60e3, from: 'popup' }, 'update'], [{ to: v, at: Date.now(), auto: true }, 'update'],
    [{ to: '0.0.1', at: Date.now(), from: 'popup' }, 'update'], [{ to: v, at: Date.now(), from: 'popup' }, 'install']]) {
    await localStore.set({ wardUpdated: u });
    await fire(reason);
  }
  assert.equal(openedPopups.length + createdWindows.length - windowsBefore, 0, 'only a fresh Update now marker reopens Ward');
  await localStore.set({ wardUpdated: { to: v, at: Date.now(), from: 'popup' } });
  await fire('update');
  assert.equal(openedPopups.length, 1, 'Update now from the toolbar popup opens the popup again');
  await localStore.set({ wardUpdated: { to: v, at: Date.now(), from: 'popout' } });
  await fire('update');
  assert.match(createdWindows.at(-1)?.url || '', /^popup\.html#popout=/, 'Update now from the pop-out opens a pop-out again');
  await localStore.remove('wardUpdated');
}
const sendRuntime = (message, sender = { tab: { id: 1 }, url: 'https://one.example/' }) => new Promise((resolve) => {
  for (const listener of runtimeListeners) {
    let answered = false;
    const reply = (value) => { answered = true; resolve(value); };
    const ret = listener(message, sender, reply);
    if (ret !== true && !answered) resolve(undefined);
  }
});
const accountA = { id: 'a', label: 'A' }, accountB = { id: 'b', label: 'B' };
await localStore.set({ accounts: [accountA, accountB] });
const testSessionKey = bw.b64(new Uint8Array(64));
await sessionStore.set({ 'a:key': testSessionKey, 'a:list': '{bad', 'b:key': testSessionKey, 'b:list': JSON.stringify([{ id: 'b1', name: 'B', username: 'u', password: 'p', uris: ['https://two.example'] }]) });
const warn = console.warn;
console.warn = () => {};
const menu = await sendRuntime({ bwliteMenu: true }, { tab: { id: 1 }, url: 'https://two.example/login' });
console.warn = warn;
assert.equal(menu[0].username, 'u', 'one corrupt account must not hide another account');
await localStore.set({ accounts: [accountA, accountB, { id: 'c', label: 'C' }] });
await sessionStore.set({ 'c:list': JSON.stringify([{ id: 'c1', name: 'C', username: 'leak', password: 'p', uris: ['https://two.example'] }]) });
const noStaleList = await sendRuntime({ bwliteMenu: true }, { tab: { id: 1 }, url: 'https://two.example/login' });
assert.ok(!noStaleList.some((i) => i.username === 'leak'), 'a list without its session key is never exposed');
// Unlocked (a session key) but the list not written yet (Touch ID unlocks in its own window; the popup writes the list):
// the service worker opens the encrypted cache with that key. A cache the key doesn't open keeps the key (the popup syncs).
{
  const dList = JSON.stringify([{ id: 'd1', name: 'D', username: 'touch', password: 'p', uris: ['https://two.example'] }]);
  await localStore.set({ accounts: [accountA, accountB, { id: 'c', label: 'C' }, { id: 'd', label: 'D' }],
    'd:index4': await bw.encrypt(dList, new Uint8Array(64)) });
  await sessionStore.set({ 'd:key': testSessionKey });
  const touchMenu = await sendRuntime({ bwliteMenu: true }, { tab: { id: 1 }, url: 'https://two.example/login' });
  assert.ok(touchMenu.some((i) => i.username === 'touch'), 'a session key without its list opens the cached list');
  assert.equal((await sessionStore.get('d:list'))['d:list'], dList, 'and publishes it for the popup');
  await sessionStore.remove('d:list');
  await localStore.set({ 'd:index4': await bw.encrypt(dList, new Uint8Array(64).fill(1)) });
  await sendRuntime({ bwliteMenu: true }, { tab: { id: 1 }, url: 'https://two.example/login' });
  assert.equal((await sessionStore.get('d:key'))['d:key'], testSessionKey, 'a cache the session key cannot open leaves the key alone');
  await localStore.remove('d:index4');
  await sessionStore.remove('d:key');
  await localStore.set({ accounts: [accountA, accountB, { id: 'c', label: 'C' }] });
}
await localStore.set({
  'a:eq': [['one.example', 'shared.example']], 'b:eq': [['two.example', 'other.example']],
});
await sessionStore.set({
  'a:key': testSessionKey,
  'a:list': JSON.stringify([{ id: 'a1', name: 'A', username: 'a', password: 'p', uris: ['https://one.example'] }]),
  'b:list': JSON.stringify([{ id: 'b1', name: 'B', username: 'b', password: 'p', uris: ['https://two.example'] }]),
});
const perAccountMenu = await sendRuntime({ bwliteMenu: true }, { tab: { id: 1 }, url: 'https://shared.example/login' });
assert.deepEqual(perAccountMenu.map((i) => i.username), ['a'], 'equivalent domains stay scoped to their account');
{ // Ward: an archived item is kept but never offered or filled.
  const page = { tab: { id: 1 }, url: 'https://two.example/login' };
  await sessionStore.set({ 'b:list': JSON.stringify([{ id: 'b1', name: 'B', username: 'b', password: 'p', uris: ['https://two.example'] },
    { id: 'b9', name: 'Old', username: 'gone', password: 'p', uris: ['https://two.example'], archivedDate: '2026-12-30T12:00:00Z' }]) });
  assert.deepEqual((await sendRuntime({ bwliteMenu: true }, page)).map((i) => i.username), ['b'], 'no archived login in the menu');
  assert.equal(await sendRuntime({ bwliteFillKey: 'b:b9' }, page), null, 'nor a fill of it by key');
  // Oversized/untrusted WebAuthn options are rejected or stripped before storing in chrome.storage.session (#12)
  const pkSender = { tab: { id: 77, url: 'https://two.example/login' }, url: 'https://two.example/login', origin: 'https://two.example', frameId: 0, documentId: 'doc-pk' };
  const hugeAllow = Array.from({ length: 65 }, (_, n) => ({ type: 'public-key', id: `id-${n}` }));
  const overRes = await sendRuntime({ bwliteReq: 'pk-over', kind: 'get', options: { challenge: 'abc', rpId: 'two.example', allowCredentials: hugeAllow } }, pkSender);
  assert.equal(overRes.fallback, true, 'rejects allowCredentials exceeding 64 descriptors');
  const hugeUser = await sendRuntime({ bwliteReq: 'pk-user', kind: 'create', options: { challenge: 'abc', rp: { id: 'two.example', name: 'Two' }, user: { id: 'x'.repeat(200), name: 'u' }, pubKeyCredParams: [{ alg: -7, type: 'public-key' }] } }, pkSender);
  assert.equal(hugeUser.fallback, true, 'rejects oversized user.id');
  const bloated = await sendRuntime({ bwliteReq: 'pk-ext', kind: 'get', conditional: true, options: { challenge: 'abc', rpId: 'two.example', extensions: { credProps: true, junk: 'A'.repeat(200000) } } }, pkSender);
  assert.equal(bloated.hold, true, 'valid request with extra extension blob is sanitized');
  assert.deepEqual(sessionStore.data.get('cpk:77')?.options?.extensions, { credProps: true }, 'extensions stripped to credProps only in session storage');
  await sessionStore.remove('cpk:77');
}
await sessionStore.set({ 'b:list': JSON.stringify([{ id: 'b1', name: 'B', username: 'b', password: 'p', totp: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=7', uris: ['https://two.example'] }]) });
const badTotpFill = await sendRuntime({ bwliteFillKey: 'b:b1' }, { tab: { id: 1 }, url: 'https://two.example/login' });
assert.equal(badTotpFill.password, 'p', 'bad TOTP does not suppress password fill');
assert.equal(badTotpFill.code, null, 'bad TOTP is omitted from the clipboard payload');
// A sign-in card naming two.example: honored in a trusted app's top frame (Chrome's sender.origin), nowhere else.
{
  const sev = { tab: { id: 1 }, frameId: 0, url: 'https://app.example.com/', origin: 'https://app.example.com' };
  assert.ok(!(await sendRuntime({ bwliteMenu: true, site: 'two.example' }, sev)).some((i) => i.username === 'b'), 'no trusted app by default: the card means nothing');
  await localStore.set({ cardApps: ['https://app.example.com'] });
  assert.deepEqual((await sendRuntime({ bwliteMenu: true, site: 'two.example' }, sev)).map((i) => i.username), ['b'], 'the card names two.example');
  assert.equal((await sendRuntime({ bwliteFillKey: 'b:b1', site: 'two.example' }, sev))?.site, 'two.example', 'its fill goes to the card');
  assert.equal(await sendRuntime({ bwliteFillKey: 'b:b1' }, sev), null, 'no card: the app page itself is not two.example');
  for (const [sender, why] of [[{ ...sev, url: 'https://evil.example/', origin: 'https://evil.example' }, 'an untrusted page'],
    [{ ...sev, frameId: 2 }, 'a frame inside the app'], [{ ...sev, origin: 'null' }, 'a sandboxed document'], [{ ...sev, origin: undefined }, 'no origin from Chrome']]) {
    assert.ok(!(await sendRuntime({ bwliteMenu: true, site: 'two.example' }, sender)).some((i) => i.username === 'b'), `${why} can't name a site`);
    assert.equal(await sendRuntime({ bwliteFillKey: 'b:b1', site: 'two.example' }, sender), null, `${why} gets no fill for it`);
  }
  await localStore.set({ cardApps: [] });
  assert.ok(!(await sendRuntime({ bwliteMenu: true, site: 'two.example' }, sev)).some((i) => i.username === 'b'), 'Settings can untrust the app');
  await localStore.remove('cardApps');
  assert.ok(!(await sendRuntime({ bwliteMenu: true, site: 'two.example' }, sev)).some((i) => i.username === 'b'), 'with no setting nothing is trusted');
}
await Promise.all([
  sendRuntime({ bwliteUsed: { a: 'b', id: 'b1' } }, { id: 'ward-test' }),
  sendRuntime({ bwliteUsed: { a: 'b', id: 'b2' } }, { id: 'ward-test' }),
  sendRuntime({ bwliteUsed: { a: 'b', id: 'evil' } }, { id: 'ward-test', tab: { id: 1 }, url: 'https://evil.example/' }),
]);
assert.deepEqual(Object.keys((await localStore.get('used')).used).sort(), ['b:b1', 'b:b2']);
const fallback = await sendRuntime({ bwliteReq: 'rp-1', kind: 'create', options: {
  challenge: 'c', rp: { id: 'github.io', name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
} }, { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.equal(fallback.fallback, true, 'a private public suffix cannot be an RP ID');
const pagesFallback = await sendRuntime({ bwliteReq: 'rp-pages', kind: 'create', options: {
  challenge: 'c', rp: { id: 'pages.dev', name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
} }, { origin: 'https://app.pages.dev', tab: { id: 1 }, url: 'https://app.pages.dev/' });
assert.equal(pagesFallback.fallback, true, 'a private pages.dev suffix cannot be an RP ID');
const malformedAllow = await sendRuntime({ bwliteReq: 'pk-malformed', kind: 'get', options: {
  challenge: 'c', allowCredentials: [{ id: 'ok' }, { noId: true }],
} }, { origin: 'https://app.example', tab: { id: 1 }, url: 'https://app.example/' });
assert.equal(malformedAllow.fallback, true, 'malformed allowCredentials never broaden a restricted request');
await sendRuntime({ bwliteReq: 'rp-2', kind: 'create', options: {
  challenge: 'c', rp: { id: 'login.github.io', name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
} }, { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.ok(createdWindows.length, 'a registrable private suffix may be an RP ID');
const windowsBefore = createdWindows.length;
await sendRuntime({ bwliteReq: 'rp-real', kind: 'create', options: {
  challenge: 'c'.repeat(1670), timeout: 60000, rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, extensions: { appid: 'x' },
} }, { origin: 'https://login.github.io', tab: { id: 2 }, url: 'https://login.github.io/' }); // tab 1 has rp-2 pending
assert.equal(createdWindows.length, windowsBefore + 1, 'everyday options (timeout, UV, residentKey, extensions) open BW Lite');
const securityKey = await sendRuntime({ bwliteReq: 'rp-key', kind: 'create', options: {
  challenge: 'c', rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
  authenticatorSelection: { authenticatorAttachment: 'cross-platform' },
} }, { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.equal(securityKey.fallback, true, 'a request for a security key goes to the browser');
const prfCreate = await sendRuntime({ bwliteReq: 'rp-prf-c', kind: 'create', options: {
  challenge: 'c', rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
  extensions: { prf: { eval: { first: 'AA' } } },
} }, { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.equal(prfCreate.fallback, true, 'a create request with WebAuthn PRF goes to the browser');
const prfGet = await sendRuntime({ bwliteReq: 'rp-prf-g', kind: 'get', options: {
  challenge: 'c', extensions: { prf: { eval: { first: 'AA' } } },
} }, { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.equal(prfGet.fallback, true, 'a get request with WebAuthn PRF goes to the browser');
await sendRuntime({ bwliteReq: 'rp-3', kind: 'create', options: {
  challenge: 'c', rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }],
} }, { origin: 'https://localhost', tab: { id: 3 }, url: 'https://localhost/' });
// One pending request per tab (tab 1 still has rp-2); WebAuthn L3 tolerates unknown transports and empty pubKeyCredParams.
const create = (extra = {}) => ({ challenge: 'c', rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [{ alg: -7 }], ...extra });
const dup = await sendRuntime({ bwliteReq: 'rp-dup', kind: 'create', options: create() },
  { origin: 'https://login.github.io', tab: { id: 1 }, url: 'https://login.github.io/' });
assert.equal(dup.error?.name, 'NotAllowedError', 'a second passkey request from the same tab opens no window');
const windowsBeforeL3 = createdWindows.length;
await sendRuntime({ bwliteReq: 'rp-cable', kind: 'get', options: { challenge: 'c', allowCredentials: [{ id: 'x', transports: ['cable'] }] } },
  { origin: 'https://login.github.io', tab: { id: 4 }, url: 'https://login.github.io/' });
await sendRuntime({ bwliteReq: 'rp-noparams', kind: 'create', options: create({ pubKeyCredParams: [] }) },
  { origin: 'https://login.github.io', tab: { id: 5 }, url: 'https://login.github.io/' });
assert.equal(createdWindows.length, windowsBeforeL3 + 2, 'unknown transports and empty pubKeyCredParams open BW Lite');
for (const k of sessionStore.data.keys()) if (k.startsWith('pk:')) sessionStore.data.delete(k);
const before = sentTabs.length;
await sendRuntime({ bwliteSubmit: { username: 'alice', password: '' } }, { tab: { id: 7 }, url: 'https://one.example/login' });
await sessionStore.set({ 'b:list': JSON.stringify([{ id: 'b1', name: 'B', username: 'bob', password: 'old', uris: ['https://two.example'] }]) });
await sendRuntime({ bwliteSubmit: { username: '', password: 'secret' } }, { tab: { id: 7 }, url: 'https://two.example/login' });
await tabUpdates[0](7, { status: 'complete' }, { id: 7, url: 'https://two.example/home', status: 'complete' });
assert.ok(sentTabs.length > before, 'the current-origin login can create a save offer');
const offerKey = sentTabs.at(-1)[1].bwliteBar;
assert.equal((await sessionStore.get(`save:${offerKey}`))[`save:${offerKey}`].username, 'bob', 'a previous origin username must not leak into the offer');
assert.equal((await sessionStore.get(`save:${offerKey}`))[`save:${offerKey}`].tabId, 7, 'save offer is tied to its tab');
assert.equal((await sendRuntime({ bwliteSaveOpen: offerKey }, { tab: { id: 8 }, frameId: 0, url: 'https://two.example/home' })).fallback, true,
  'a different tab cannot open a save offer');
assert.equal((await sendRuntime({ bwliteSaveOpen: offerKey }, { tab: { id: 7 }, frameId: 2, url: 'https://two.example/home' })).fallback, true,
  'a child frame cannot open a top-frame save offer');
assert.equal((await sendRuntime({ bwliteSaveOpen: offerKey }, { tab: { id: 7 }, frameId: 0, url: 'https://evil.example/home' })).fallback, true,
  'a different origin cannot open a save offer');
const openedSave = await sendRuntime({ bwliteSaveOpen: offerKey }, { tab: { id: 7 }, frameId: 0, url: 'https://two.example/home' });
assert.equal(openedSave.opened, true, 'a trusted page click opens the extension save window');
assert.match(createdWindows.at(-1).url, /^popup\.html#save=/);
assert.equal((await sendRuntime({ bwliteSaveOpen: offerKey }, { tab: { id: 7 }, frameId: 0, url: 'https://two.example/home' })).fallback, true,
  'a save offer is single-use');
await sendRuntime({ bwliteSubmit: { username: 'carol', password: '' } }, { tab: { id: 7 }, url: 'https://login.two.example/' });
assert.equal(sessionStore.data.get('pending:7')?.username, 'carol', 'the username step outlives the service worker');
await sendRuntime({ bwliteSubmit: { username: '', password: 'pw2' } }, { tab: { id: 7 }, url: 'https://login.two.example/password' });
const subBefore = sentTabs.length;
await tabUpdates[0](7, { status: 'complete' }, { id: 7, url: 'https://app.two.example/home', status: 'complete' });
assert.equal(sentTabs.length, subBefore + 1, 'a sign-in that lands on another subdomain is offered');
const subKey = sentTabs.at(-1)[1].bwliteBar;
assert.equal(sessionStore.data.get(`save:${subKey}`).username, 'carol', 'a two-step login keeps its username');
assert.equal(sessionStore.data.get(`save:${subKey}`).origin, 'https://login.two.example', 'the offer saves the sign-in page');
assert.equal(sessionStore.data.has('pending:7'), false, 'a pending login is offered once');
assert.equal((await sendRuntime({ bwliteSaveOpen: subKey }, { tab: { id: 7 }, frameId: 0, url: 'https://two.example/home' })).opened, true,
  'the save offer opens from another page of the same site');

{ // 0.25.0: a new login is saved from the page's bar (wardSaveNow) with one open vault; the checks are openSave's, and the page hears only the outcome
  const realFetch = globalThis.fetch, realGet = chrome.tabs.get, posts = [];
  const savedStore = [new Map(localStore.data), new Map(sessionStore.data)];
  const access = `x.${Buffer.from('{"sub":"user"}').toString('base64url')}.x`;
  const one = { id: 'one', server: 'https://vault.example', email: 'o@x.y', label: 'O', tokens: { access, refresh: 'r', expires: Date.now() + 3600e3 } };
  let status = 200;
  globalThis.fetch = async (url, o = {}) => {
    if (/\/api\/ciphers$/.test(url) && o.method === 'POST') posts.push(JSON.parse(o.body));
    return new Response('{}', { status: /\/api\/ciphers$/.test(url) ? status : 500, headers: { 'content-type': 'application/json' } });
  };
  chrome.tabs.get = async (id) => ({ id, url: 'https://new.example/home', windowId: 3 });
  await localStore.set({ accounts: [one], neverSave: [] });
  await sessionStore.set({ 'one:key': testSessionKey, 'one:list': JSON.stringify([{ id: 'o1', name: 'Old', username: 'old', password: 'old', uris: ['https://old.example'] }]) });
  const from = (extra = {}) => ({ tab: { id: 7, windowId: 3 }, frameId: 0, url: 'https://new.example/home', origin: 'https://new.example', ...extra });
  const offer = async (site = 'new', user = 'zoe') => {
    await sendRuntime({ bwliteSubmit: { username: user, password: 'pw-secret' } }, { tab: { id: 7 }, url: `https://${site}.example/login` });
    await tabUpdates[0](7, { status: 'complete' }, { id: 7, url: `https://${site}.example/home`, status: 'complete' });
    return sentTabs.at(-1)[1];
  };
  const save = (key, sender = from()) => sendRuntime({ wardSaveNow: key }, sender);
  let m = await offer();
  assert.deepEqual([m.what, m.site, m.user], ['new', 'new.example', 'zoe'], 'the bar offers Save, naming the site and user');
  assert.ok(!JSON.stringify(sentTabs).includes('pw-secret'), 'the password never goes back to a page');
  const before = createdWindows.length;
  for (const [why, sender] of [['another tab', from({ tab: { id: 8, windowId: 3 } })], ['a child frame', from({ frameId: 2 })],
    ['another origin', from({ url: 'https://evil.example/', origin: 'https://evil.example' })], ['an opaque origin', from({ origin: 'null' })]]) {
    assert.deepEqual(await save(m.bwliteBar, sender), { failed: true }, `${why} cannot save`);
  }
  assert.equal(posts.length, 0);
  status = 500;
  assert.deepEqual(await save(m.bwliteBar), { failed: true }, 'the server refused');
  assert.ok(sessionStore.data.get(`save:${m.bwliteBar}`) && !sessionStore.data.get(`save:${m.bwliteBar}`).opened, 'Review can still save it');
  status = 200;
  posts.length = 0;
  assert.deepEqual(await save(m.bwliteBar), { saved: true }, 'only the outcome goes back');
  assert.equal(posts.length, 1);
  assert.equal(new TextDecoder().decode(await bw.decrypt(posts[0].login.password, bw.unb64(testSessionKey))), 'pw-secret');
  assert.ok(!JSON.stringify(posts).includes('pw-secret'), 'encrypted before it leaves');
  assert.deepEqual(await save(m.bwliteBar), { failed: true }, 'once');
  assert.equal(createdWindows.length, before, 'no window');
  m = await offer('old', 'old');
  assert.equal(m.what, undefined, 'a changed password goes through Review');
  chrome.tabs.get = async (id) => ({ id, url: 'https://old.example/home', windowId: 3 });
  assert.deepEqual(await save(m.bwliteBar, from({ url: 'https://old.example/home', origin: 'https://old.example' })), { failed: true }, 'an update is never saved from the bar');
  chrome.tabs.get = async (id) => ({ id, url: 'https://new.example/home', windowId: 3 });
  m = await offer();
  await localStore.set({ accounts: [{ ...one, id: 'other' }] });
  await sessionStore.set({ 'other:key': testSessionKey, 'other:list': '[]' });
  assert.deepEqual(await save(m.bwliteBar), { failed: true }, 'the vault was swapped since the login was typed: never saved into the new one');
  assert.equal(posts.length, 1);
  await localStore.set({ accounts: [one, { ...one, id: 'two' }] });
  assert.deepEqual(await save(m.bwliteBar), { failed: true }, 'a second vault: which one is the user\'s choice');
  assert.equal((await offer()).what, undefined, 'two vaults: Review');
  assert.equal(posts.length, 1);
  globalThis.fetch = realFetch;
  chrome.tabs.get = realGet;
  await sessionStore.remove([...sessionStore.data.keys()]);
  await localStore.remove([...localStore.data.keys()]);
  await localStore.set(Object.fromEntries(savedStore[0]));
  await sessionStore.set(Object.fromEntries(savedStore[1]));
}

{ // Ward: card/address drafts from several frames merge into one save offer after a submit
  await localStore.set({ accounts: [{ id: 'w', server: 'https://vault.example', email: 'w@x.y', label: 'W' }], neverSave: [] });
  await sessionStore.set({ 'w:key': testSessionKey, 'w:list': JSON.stringify([
    { id: 'k1', type: 3, name: 'Old', uris: [], card: { number: '5555555555554444' } },
    { id: 'k2', type: 4, name: 'Home', uris: [], identity: { address1: '9 Elm St', postalCode: '10001' } }]) });
  const top = { tab: { id: 9, url: 'https://shop.example/checkout' }, url: 'https://shop.example/checkout', frameId: 0 };
  const stripe = { tab: { id: 9, url: 'https://shop.example/checkout' }, url: 'https://js.stripe.com/v3/elements', frameId: 4 };
  const evil = { tab: { id: 9, url: 'https://shop.example/checkout' }, url: 'https://evil.example/frame', frameId: 5 };
  const offers = () => [...sessionStore.data.entries()].filter(([k, v]) => k.startsWith('save:') && v.kind === 'form').map(([, v]) => v);
  const complete = async (url) => { for (const fn of tabUpdates) await fn(9, { status: 'complete' }, { id: 9, url, status: 'complete' }); await new Promise((r) => setTimeout(r, 20)); };
  await sendRuntime({ wardDraft: { card: { number: '4111111111111111', expMonth: '3', expYear: '2029', code: '123' }, identity: {} } }, stripe);
  await sendRuntime({ wardDraft: { card: { number: '4242424242424242' }, identity: { address1: 'planted' } } }, evil);
  await sendRuntime({ wardDraft: { card: {}, identity: { firstName: 'Ann', lastName: 'Lee', address1: '1 Main St', city: 'Springfield', postalCode: '62701' } } }, top);
  const d = sessionStore.data.get('draft:9');
  assert.equal(d.card.number, '4111111111111111', 'the payment iframe supplies the card');
  assert.equal(d.identity.address1, '1 Main St', 'a third-party frame cannot plant values');
  assert.equal(offers().length, 0, 'nothing is offered before a submit');
  await complete('https://shop.example/checkout');
  assert.equal(offers().length, 0, 'a page load without a submit offers nothing');
  await sendRuntime({ wardDraft: { submit: true } }, top);
  await complete('https://shop.example/thanks');
  const [o] = offers();
  assert.ok(o, 'submit then load offers the card and address');
  assert.equal(o.card.number, '4111111111111111');
  assert.equal(o.card.brand, 'Visa');
  assert.equal(o.identity.city, 'Springfield');
  assert.equal(sentTabs.at(-1)[1].what, 'card and address');
  assert.equal(sessionStore.data.has('draft:9'), false, 'a draft is offered once');
  // already saved card / address, a bad number, a non-https page
  for (const [k] of [...sessionStore.data.entries()].filter(([k]) => k.startsWith('save:'))) sessionStore.data.delete(k);
  await sendRuntime({ wardDraft: { card: { number: '5555555555554444' }, identity: { address1: '9 Elm St', postalCode: '10001', city: 'NYC' }, submit: true } }, top);
  await complete('https://shop.example/thanks');
  assert.equal(offers().length, 0, 'a card or address already in the vault is not offered again');
  await sendRuntime({ wardDraft: { card: { number: '4111111111111112' }, identity: {}, submit: true } }, top);
  await complete('https://shop.example/thanks');
  assert.equal(offers().length, 0, 'a number failing the Luhn check is not a card');
  const plain = { tab: { id: 9, url: 'http://shop.example/checkout' }, url: 'http://shop.example/checkout', frameId: 0 };
  await sendRuntime({ wardDraft: { card: { number: '4111111111111111' }, identity: {}, submit: true } }, plain);
  assert.equal(sessionStore.data.has('draft:9'), false, 'nothing is collected on http pages');
  // Settings: card/address offers off means no watching, no drafts, no offers
  const injected = [];
  const realExec = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async (x) => (injected.push(x), []);
  await sendRuntime({ wardWatch: true }, { ...top, documentId: 'doc-on' });
  assert.equal(injected.length, 2, 'with offers on, a watched frame gets formfill.js and wardWatch');
  await localStore.set({ offerForms: false });
  await sendRuntime({ wardWatch: true }, { ...top, documentId: 'doc-off' });
  assert.equal(injected.length, 2, 'with offers off, nothing is injected into the page');
  await sendRuntime({ wardDraft: { card: { number: '4111111111111111' }, identity: {}, submit: true } }, top);
  assert.equal(sessionStore.data.has('draft:9'), false, 'and nothing is collected');
  chrome.scripting.executeScript = realExec;
  await localStore.set({ offerForms: true });
  // logins: offers off means a submitted password is not kept for an offer
  await sessionStore.set({ 'w:list': JSON.stringify([]) });
  await localStore.set({ offerLogins: false });
  await sendRuntime({ bwliteSubmit: { username: 'ann', password: 'pw' } }, { tab: { id: 12 }, url: 'https://site.example/login' });
  assert.equal(sessionStore.data.has('pending:12'), false, 'login offers off: nothing pending');
  await localStore.set({ offerLogins: true });
  await sendRuntime({ bwliteSubmit: { username: 'ann', password: 'pw' } }, { tab: { id: 12 }, url: 'https://site.example/login' });
  assert.ok(sessionStore.data.get('pending:12')?.offer, 'login offers on: offered as before');
  await sessionStore.remove(['w:key', 'w:list', 'draft:9', 'pending:12']);
  await localStore.set({ accounts: [] });
}

{ // Ward: right-click menu for the active tab's logins, copy through the offscreen document, clipboard clearing
  await localStore.set({ accounts: [{ id: 'm', server: 'https://vault.example', email: 'm@x.y', label: 'M' }] });
  await sessionStore.set({ 'm:key': testSessionKey, 'm:list': JSON.stringify([
    { id: 'l1', name: 'Menu site', username: 'mia', password: 'pw-m', uris: ['https://menu.example'], totp: 'JBSWY3DPEHPK3PXP' },
    { id: 'l2', name: 'Guarded', username: 'g', password: 'pw-g', uris: ['https://menu.example'], reprompt: true },
    { id: 'l3', name: 'Elsewhere', username: 'e', password: 'pw-e', uris: ['https://other.example'] },
    { id: 'l4', name: 'No site', username: 'n', password: 'pw-n', uris: [] },
    { id: 'l5', name: 'Shared', username: 's', password: 'pw-s', uris: ['https://menu.example'], ro: true }]) });
  const realQuery = chrome.tabs.query;
  chrome.tabs.query = async () => [{ id: 21, url: 'https://menu.example/login', active: true }];
  await localStore.set({ used: {} }); // any change rebuilds the menu
  await new Promise((r) => setTimeout(r, 320));
  const titles = menuItems.map((m) => m.title);
  assert.ok(titles.includes('Menu site — mia'), 'the menu lists this site\'s logins');
  assert.ok(!titles.some((t) => /Guarded|Elsewhere/.test(t)), 're-prompt logins and other sites are not in the menu');
  assert.ok(menuItems.every((m) => m.contexts?.includes('editable')), 'the menu appears on page fields');
  assert.ok(['userhere', 'passhere'].every((w) => menuItems.some((m) => m.id === `ward|${w}|m:l1` && m.parentId === 'ward|item|m:l1')), 'Fill username here, Fill password here');
  { // 0.19.0: Scan QR code for one-time code: a hand-off naming the login, the tab and its window, then Ward's #qr= window
    assert.ok(menuItems.some((m) => m.id === 'ward|qr|m:l1' && m.parentId === 'ward|item|m:l1' && m.title === 'Scan QR code for one-time code…'));
    // review: a read-only login (ro, kept by the list) is in the menu without Scan
    assert.ok(menuItems.some((m) => m.id === 'ward|item|m:l5') && !menuItems.some((m) => m.id === 'ward|qr|m:l5'));
    const opened = createdWindows.length;
    await Promise.all(menuClicks.map((fn) => fn({ menuItemId: 'ward|qr|m:l1' }, { id: 21, windowId: 3, url: 'https://menu.example/settings/2fa' })));
    assert.equal(createdWindows.length, opened + 1, 'one window opens');
    const key = createdWindows.at(-1).url.match(/^popup\.html#qr=([\w-]+)$/)?.[1];
    assert.deepEqual(sessionStore.data.get(`qr:${key}`), { a: 'm', id: 'l1', tabId: 21, windowId: 3, url: 'https://menu.example/settings/2fa' });
    await sessionStore.remove(`qr:${key}`);
    await Promise.all(menuClicks.map((fn) => fn({ menuItemId: 'ward|qr|m:l1' }, { id: 21, windowId: 3, url: 'https://evil.example/' })));
    await Promise.all(menuClicks.map((fn) => fn({ menuItemId: 'ward|qr|m:l2' }, { id: 21, windowId: 3, url: 'https://menu.example/' })));
    assert.equal(createdWindows.length, opened + 1, 'a stale menu on another site, or a re-prompt login, opens nothing');
  }
  { // 0.21.0: a two-step setup QR code spotted on the page (a real focus in a code field): jsQR and qrspot.js go into
    // that frame only, a new setup code goes to the save bar, Review save opens the login's edit form with it in
    const realExec = chrome.scripting.executeScript, realGet = chrome.tabs.get, execs = [];
    let found = 'otpauth://totp/Menu:mia?secret=GEZDGNBVGY3TQOJQ&issuer=Menu';
    chrome.scripting.executeScript = async (x) => (execs.push(x), x.files ? [] : [{ result: String(x.func).includes('!!') ? false : found }]);
    chrome.tabs.get = async (id) => ({ id, windowId: 3, url: 'https://menu.example/settings/2fa' });
    const spot = (sender = {}) => sendRuntime({ wardQrSpot: true }, { tab: { id: 21, url: 'https://menu.example/settings/2fa' }, frameId: 0,
      documentId: 'doc1', url: 'https://menu.example/settings/2fa', origin: 'https://menu.example', ...sender });
    const bars = sentTabs.length, opened = createdWindows.length;
    assert.equal(await spot({ frameId: 2 }), true, 'a subframe is never scanned');
    assert.equal(await spot({ url: 'https://other2.example/2fa', tab: { id: 21, url: 'https://other2.example/2fa' } }), true, 'nor a site without a login');
    assert.equal(execs.length, 0);
    assert.equal(await spot(), true);
    assert.deepEqual(execs.find((x) => x.files)?.files, ['vendor/jsQR.js', 'qrspot.js'], 'jsQR and the finder go in on demand');
    const bar0 = execs.filter((x) => x.files?.includes('savebar.js'));
    assert.deepEqual(bar0.map((x) => [x.target, x.files]), [[{ tabId: 21, frameIds: [0] }, ['savebar.js']]], 'the save bar goes into the top frame only to offer');
    assert.ok(execs.filter((x) => !bar0.includes(x)).every((x) => x.target.tabId === 21 && x.target.documentIds?.[0] === 'doc1'), 'into the asking document only');
    // doc1 has had one look; the 'no setup code' looks below use doc3
    const [tabId, bar, opts] = sentTabs.at(-1);
    assert.equal(sentTabs.length, bars + 1);
    assert.deepEqual([tabId, bar.what, opts], [21, 'code', { frameId: 0 }], 'the save bar offers the setup code');
    const offer = sessionStore.data.get(`save:${bar.bwliteBar}`);
    assert.deepEqual([offer.kind, offer.a, offer.id, offer.uri, offer.domain], ['otp', 'm', 'l1', found, 'menu.example'], 'for the login its label names');
    assert.deepEqual(await sendRuntime({ bwliteSaveOpen: bar.bwliteBar }, { tab: { id: 21, windowId: 3 }, frameId: 0, url: 'https://menu.example/settings/2fa', origin: 'https://menu.example' }), { opened: true });
    const key = createdWindows.at(-1).url.match(/^popup\.html#qr=([\w-]+)$/)?.[1];
    assert.equal(createdWindows.length, opened + 1, 'Review save opens the edit form window');
    assert.deepEqual(sessionStore.data.get(`qr:${key}`), { a: 'm', id: 'l1', uri: found, tabId: 21, windowId: 3, url: 'https://menu.example/settings/2fa' });
    await sessionStore.remove([`qr:${key}`, `save:${bar.bwliteBar}`]);
    found = 'otpauth://totp/Menu:mia?secret=JBSWY3DPEHPK3PXP';
    assert.equal(await spot({ documentId: 'doc2' }), true, 'the code the login already holds');
    found = 'https://menu.example/';
    assert.equal(await spot({ documentId: 'doc3' }), null, 'no setup code (yet): look again on the next focus');
    found = 'otpauth://hotp/Menu:mia?secret=GEZDGNBVGY3TQOJQ&counter=1';
    assert.equal(await spot({ documentId: 'doc3' }), null, 'counter-based codes are not offered');
    assert.equal(sentTabs.length, bars + 1, 'no further offers');
    assert.equal(await spot({ documentId: 'doc3' }), null, 'a third look');
    const before3 = execs.length;
    assert.equal(await spot({ documentId: 'doc3' }), true, 'three looks without a setup code: this page is done');
    assert.equal(execs.length, before3, 'without scanning again');
    chrome.scripting.executeScript = realExec;
    chrome.tabs.get = realGet;
  }
  const click = (id, url = 'https://menu.example/login') => Promise.all(menuClicks.map((fn) => fn({ menuItemId: id }, { id: 21, url })));
  await click('ward|pass|m:l1');
  assert.equal(offscreenMessages.at(-1)?.text, 'pw-m', 'Copy password goes through the offscreen document');
  assert.deepEqual(alarmsCreated.at(-1), ['ward-clipboard', { delayInMinutes: 0.5 }], 'and the clipboard is cleared 30 s later');
  const n = offscreenMessages.length, a = alarmsCreated.length;
  await click('ward|user|m:l1');
  assert.equal(offscreenMessages.at(-1)?.text, 'mia');
  assert.equal(alarmsCreated.length, a, 'a username is not cleared');
  await click('ward|pass|m:l1', 'https://evil.example/');
  await click('ward|pass|m:l2');
  assert.equal(offscreenMessages.length, n + 1, 'a stale menu on another site, or a re-prompt login, copies nothing');
  { // Fill username here / Fill password here: into the clicked frame, once its own URL matches the login
    const realExec = chrome.scripting.executeScript, execs = [];
    let frame = 'https://menu.example/embed';
    chrome.scripting.executeScript = async (o) => (execs.push(o), o.files ? [] : o.args ? [{ result: true }] : [{ result: frame, documentId: 'd7' }]);
    const here = async (id, url = 'https://menu.example/login') => { execs.length = 0; await Promise.all(menuClicks.map((fn) => fn({ menuItemId: id, frameId: 7 }, { id: 21, url }))); return execs.filter((o) => o.args).map((o) => [o.target, o.args[1]]); };
    assert.deepEqual(await here('ward|userhere|m:l1'), [[{ tabId: 21, documentIds: ['d7'] }, 'mia']]);
    assert.deepEqual(execs[0].target, { tabId: 21, frameIds: [7] }, 'only the clicked frame');
    assert.deepEqual(await here('ward|passhere|m:l1'), [[{ tabId: 21, documentIds: ['d7'] }, 'pw-m']]);
    assert.deepEqual([await here('ward|passhere|m:l2'), await here('ward|passhere|m:l1', 'https://evil.example/')], [[], []], 'never a re-prompt login, or on another site');
    frame = 'https://ads.example/';
    assert.deepEqual(await here('ward|passhere|m:l1'), [], 'never into another site\'s frame');
    chrome.scripting.executeScript = realExec;
  }
  await localStore.set({ clearClipboard: false });
  await click('ward|pass|m:l1');
  assert.equal(alarmsCreated.length, a, 'clearing off: no alarm');
  await localStore.set({ clearClipboard: true });
  // clear requests: from Ward's popup yes, from a web page no
  await sendRuntime({ wardClipboardClear: true }, { id: 'ward-test', url: 'chrome-extension://ward-test/popup.html' });
  assert.equal(alarmsCreated.length, a + 1, 'the popup can ask for a clear');
  await sendRuntime({ wardClipboardClear: true }, { id: 'ward-test', tab: { id: 21 }, url: 'https://menu.example/' });
  assert.equal(alarmsCreated.length, a + 1, 'a page cannot');
  { // the next value after a paste: username -> password -> one-time code, once, on https pages, never for re-prompt items
    const ward = { id: 'ward-test', url: 'chrome-extension://ward-test/popup.html' }, onPage = { tab: { id: 21, url: 'https://menu.example/login' }, url: 'https://menu.example/login' };
    const arm = (k, sender = ward, url = 'https://menu.example/login') => sendRuntime({ wardPasteArm: k, url }, sender);
    await sessionStore.remove('pasteNext');
    assert.equal((await arm('m:l1', onPage))?.armed, undefined, 'a web page cannot arm it');
    assert.equal((await arm('m:l2'))?.armed, false, 're-prompt logins are not armed');
    assert.equal(sessionStore.data.get('pasteNext'), undefined);
    assert.equal((await arm('m:l1', ward, 'http://menu.example/'))?.armed, false, 'no site to follow on a page that is not https');
    assert.equal((await arm('m:l1', ward, 'chrome://newtab/'))?.armed, false);
    assert.equal((await arm('m:l3')).armed, true, 'any login can follow the page it was copied on, whatever its own URLs say');
    await sessionStore.remove('pasteNext');
    assert.equal((await arm('m:l1')).armed, true);
    assert.equal(sessionStore.data.get('pasteNext').site, 'menu.example');
    assert.ok(!JSON.stringify(sessionStore.data.get('pasteNext')).includes('pw-m'), 'only the item key is kept, not the password');
    const w = offscreenMessages.length, n = alarmsCreated.length;
    await sendRuntime({ wardPaste: true }, { tab: { id: 21, url: 'http://menu.example/' }, url: 'http://menu.example/' });
    assert.equal(offscreenMessages.length, w, 'a paste on an http page does nothing');
    await sendRuntime({ wardPaste: true }, { tab: { id: 22, url: 'https://chat.example/room' }, url: 'https://chat.example/room', frameId: 0 });
    assert.equal(offscreenMessages.length, w, 'a paste in a tab of another site copies nothing');
    assert.equal(sessionStore.data.get('pasteNext')?.stage, 'password', 'and leaves it armed');
    // a secure form in a cross-origin iframe of a tab on the site counts: the tab's address decides, not the frame's
    await sendRuntime({ wardPaste: true }, { tab: { id: 21, url: 'https://www.menu.example/pay' }, url: 'https://secure.payroll.example/form', frameId: 7 });
    assert.equal(offscreenMessages.at(-1).text, 'pw-m', 'the first paste puts the password on the clipboard');
    assert.equal(alarmsCreated.length, n + 1, 'and clears it 30 s later');
    await sendRuntime({ wardPaste: true }, onPage);
    assert.match(offscreenMessages.at(-1).text, /^\d{6}$/, 'the next paste, the one-time code');
    await sendRuntime({ wardPaste: true }, onPage);
    await sendRuntime({ wardPaste: true }, { tab: { id: 22, url: 'https://chat.example/room' }, url: 'https://chat.example/room' });
    assert.equal(offscreenMessages.length, w + 2, 'then nothing');
    assert.equal(sessionStore.data.get('pasteNext'), undefined);
    await arm('m:l1');
    sessionStore.data.set('pasteNext', { ...sessionStore.data.get('pasteNext'), at: Date.now() - 61e3 });
    await sendRuntime({ wardPaste: true }, onPage);
    assert.equal(offscreenMessages.length, w + 2, 'a minute later it has lapsed');
    await localStore.set({ pasteNext: false });
    assert.equal((await arm('m:l1')).armed, false, 'Settings > Copying turns it off');
    await localStore.remove('pasteNext');
    await click('ward|user|m:l1'); // the right-click menu's Copy username arms it too
    assert.equal(sessionStore.data.get('pasteNext')?.k, 'm:l1');
    await sessionStore.remove('pasteNext');
  }
  chrome.tabs.query = realQuery;
  await sessionStore.remove(['m:key', 'm:list']);
  await localStore.set({ accounts: [] });
}
{ // Ward 0.11.0: Settings > Autofill. background.js registers inpage.js and menu.js from the switches, leaving blocked
  // sites out; the menus, the badge, the right-click menu, save offers, passkey prompts and the code copied on fill
  // follow the switches and the blocked sites.
  const page = 'https://menu.example/login', at = (tab, url = page) => ({ tab: { id: tab, url: page, active: true }, url, origin: new URL(url).origin, frameId: 0 });
  await localStore.set({ accounts: [{ id: 'm', server: 'https://vault.example', email: 'm@x.y', label: 'M' }] });
  await sessionStore.set({ 'm:key': testSessionKey, 'm:list': JSON.stringify([
    { id: 'l1', name: 'Menu site', username: 'mia', password: 'pw-m', uris: ['https://menu.example'], totp: 'JBSWY3DPEHPK3PXP' },
    { id: 'l2', name: 'Guarded', username: 'g', password: 'pw-g', uris: ['https://menu.example'], reprompt: true }]) });
  const realQuery = chrome.tabs.query;
  chrome.tabs.query = async () => [{ id: 21, url: page, active: true }];
  const reg = () => registered.get('ward-page');
  assert.deepEqual(reg()?.js, ['inpage.js', 'menu.js'], 'by default every page gets inpage.js and the menu');
  assert.deepEqual([reg().matches, reg().excludeMatches, reg().allFrames, reg().runAt], [['https://*/*', 'http://*/*'], [], true, 'document_start']);
  await localStore.set({ menuLogins: false, menuForms: false });
  assert.deepEqual(reg()?.js, ['inpage.js'], 'both menus off: no menu code on pages, save offers still watched');
  await localStore.set({ offerLogins: false, offerForms: false });
  assert.equal(reg(), undefined, 'menus and save offers off: nothing runs on pages');
  await localStore.remove(['menuLogins', 'menuForms', 'offerLogins', 'offerForms']);
  await localStore.set({ blockedSites: ['okta.com', 'not a host', 'menu.example'] });
  assert.deepEqual(reg()?.excludeMatches, ['*://*.okta.com/*', '*://*.menu.example/*'], 'blocked sites (and their subdomains) get no page scripts');
  assert.ok(bw.siteBlocked(['okta.com'], 'https://acme.okta.com/app') && !bw.siteBlocked(['okta.com'], 'https://notokta.com/'), 'a blocked site covers its subdomains only');

  // blocked: no menu (also for another site's frame in the tab), no save offer, passkeys go to the browser
  assert.deepEqual(await sendRuntime({ bwliteMenu: true }, at(21)), [], 'no menu on a blocked site');
  assert.deepEqual(await sendRuntime({ bwliteMenu: true }, at(21, 'https://other.example/frame')), [], 'nor in a frame of a blocked tab');
  await sendRuntime({ bwliteSubmit: { username: 'neo', password: 'pw-neo' } }, at(22));
  assert.equal((await sessionStore.get('pending:22'))['pending:22'], undefined, 'no save offer on a blocked site');
  const pkGet = { bwliteReq: 'blk-1', kind: 'get', options: { challenge: 'AA' }, conditional: true };
  assert.deepEqual(await sendRuntime(pkGet, at(21)), { bwliteRes: 'blk-1', fallback: true }, 'a blocked site\'s passkey autofill stays with the browser');
  assert.deepEqual(await sendRuntime({ ...pkGet, conditional: false }, at(21)), { bwliteRes: 'blk-1', fallback: true }, 'and so does its passkey sign-in');
  await localStore.remove('blockedSites');
  assert.deepEqual(reg()?.excludeMatches, []);
  assert.deepEqual((await sendRuntime({ bwliteMenu: true }, at(21))).map((r) => r.username), ['mia'], 'unblocked: the menu is back');
  await sendRuntime({ bwliteSubmit: { username: 'neo', password: 'pw-neo' } }, at(22));
  assert.equal((await sessionStore.get('pending:22'))['pending:22']?.offer?.kind, 'add', 'and save offers');
  assert.equal((await sendRuntime(pkGet, at(21))).hold, true, 'and Ward holds passkey autofill for its menu');
  await sessionStore.remove(['pending:22', 'cpk:21']);

  // the menu under sign-in fields off: no rows, and passkey autofill stays with the browser
  await localStore.set({ menuLogins: false });
  assert.deepEqual(await sendRuntime({ bwliteMenu: true }, at(21)), [], 'menu under sign-in fields off');
  assert.equal((await sendRuntime({ ...pkGet, bwliteReq: 'blk-2' }, at(21))).fallback, true, 'no menu to show passkeys in: the browser keeps them');
  // the menu under card and address fields off: Ward doesn't even look at the field
  await localStore.set({ menuForms: false });
  const realExec = chrome.scripting.executeScript, execs = [];
  chrome.scripting.executeScript = async (x) => (execs.push(x), []);
  assert.deepEqual(await sendRuntime({ wardFormMenu: true }, at(31, 'https://menu.example/checkout')), [], 'menu under card and address fields off');
  assert.equal(execs.length, 0);
  chrome.scripting.executeScript = realExec;
  await localStore.remove(['menuLogins', 'menuForms']);

  // the badge, the right-click menu, the code on fill
  const realBadge = chrome.action.setBadgeText, badges = [];
  chrome.action.setBadgeText = async (o) => badges.push(o.text);
  const loaded = async () => { for (const fn of tabUpdates) await fn(21, { status: 'complete' }, { id: 21, url: page, status: 'complete' }); await new Promise((r) => setTimeout(r, 20)); };
  await loaded();
  assert.equal(badges.at(-1), '2', 'the badge counts this site\'s logins');
  await localStore.set({ badgeCount: false });
  await loaded();
  assert.equal(badges.at(-1), '', 'badge count off');
  chrome.action.setBadgeText = realBadge;
  await localStore.set({ contextMenu: false });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(menuItems.length, 0, 'right-click menu off');
  const beforeClear = alarmsCreated.length;
  assert.match((await sendRuntime({ bwliteFillKey: 'm:l1' }, at(21))).code, /^\d{6}$/, 'a fill copies the one-time code');
  assert.ok(alarmsCreated.slice(beforeClear).some(([name]) => name === 'ward-clipboard'), 'a menu fill with a one-time code schedules clipboard clear');
  await localStore.set({ blockedSites: ['menu.example'] });
  assert.equal(await sendRuntime({ bwliteFillKey: 'm:l1' }, at(21)), null, 'fillFromMenu refuses a blocked site');
  await localStore.remove('blockedSites');
  await localStore.set({ copyTotp: false });
  assert.equal((await sendRuntime({ bwliteFillKey: 'm:l1' }, at(21))).code, null, 'unless that is turned off');
  { // 0.22.0: sign in after a fill from the in-page menu, unless off or the site is listed (inpage.js decides the form)
    const fill = async (sender = at(21)) => (await sendRuntime({ bwliteFillKey: 'm:l1' }, sender))?.submit;
    assert.equal(await fill(), true, 'a menu fill signs in by default');
    await localStore.set({ noSignInSites: ['menu.example'] });
    assert.equal(await fill(), false, 'not on a site listed under "no automatic sign-in"');
    await localStore.set({ noSignInSites: ['other.example'] });
    assert.equal(await fill(), true, 'another site listed changes nothing here');
    await localStore.remove('noSignInSites');
    const framed = (top) => ({ ...at(21), frameId: 3, tab: { ...at(21).tab, url: top } });
    assert.equal(await fill(framed('https://evil.example/')), false, "in another site's page: filled, never signed in");
    assert.equal((await sendRuntime({ bwliteFillKey: 'm:l1' }, framed('https://evil.example/'))).password, 'pw-m', 'the fill itself still works there');
    assert.equal(await fill(framed('https://www.menu.example/')), true, "a frame of the page's own site still signs in");
    await localStore.set({ signInAfterFill: false });
    assert.equal(await fill(), false, 'switch off: fill only');
    await localStore.remove('signInAfterFill');
    // 0.23.1: after such a fill, bwliteFill asks for the submit rules: signin.js goes into the asking document only
    const realExec = chrome.scripting.executeScript, execs = [];
    chrome.scripting.executeScript = async (x) => (execs.push(x), []);
    assert.equal(await sendRuntime({ wardSignIn: true }, { ...at(21), documentId: 'd7' }), null);
    assert.equal(await sendRuntime({ wardSignIn: true }, { ...at(21), url: 'chrome://settings/' }), undefined, 'never outside web pages');
    chrome.scripting.executeScript = realExec;
    assert.deepEqual(execs.map((x) => [x.target, x.files]), [[{ tabId: 21, documentIds: ['d7'] }, ['signin.js']]]);
  }
  { // 0.23.5: onInstalled & settings changes inject page scripts into open non-blocked http(s) tabs; unlock notifies active tabs;
    // openUnlock fallback stores unlockTab; wardReopenPopup focuses the browser window and reopens the toolbar popup.
    const realExec = chrome.scripting.executeScript, realOpen = chrome.action.openPopup, realWinUpd = chrome.windows.update;
    const execs = [], winUpdates = [], popupsOpened = [];
    chrome.scripting.executeScript = async (x) => (execs.push(x), []);
    chrome.tabs.query = async (q) => (q?.active
      ? [{ id: 41, url: 'https://bank.example/login', active: true }, { id: 42, url: 'chrome://settings', active: true }]
      : [{ id: 41, url: 'https://bank.example/login' }, { id: 43, url: 'https://okta.com/login' }, { id: 44, url: 'chrome://extensions' }]);
    await localStore.set({ blockedSites: ['okta.com'] });
    execs.length = 0;
    for (const fn of installedListeners) await fn({ reason: 'update' });
    assert.deepEqual(execs.map((x) => [x.target, x.files]), [[{ tabId: 41, allFrames: true }, ['inpage.js', 'menu.js']]],
      'onInstalled (update) injects into open non-blocked http(s) tabs only');
    execs.length = 0;
    for (const fn of installedListeners) await fn({ reason: 'install' });
    assert.deepEqual(execs.map((x) => [x.target, x.files]), [[{ tabId: 41, allFrames: true }, ['inpage.js', 'menu.js']]],
      'onInstalled (install) injects into open non-blocked http(s) tabs only');
    execs.length = 0;
    await localStore.set({ menuLogins: false, menuForms: false });
    assert.deepEqual(execs.map((x) => [x.target, x.files]), [[{ tabId: 41, allFrames: true }, ['inpage.js']]],
      'changing Autofill settings re-injects updated page scripts into open tabs');
    await localStore.remove(['menuLogins', 'menuForms', 'blockedSites']);
    chrome.scripting.executeScript = realExec;

    // Unlocking (:key added) notifies active http(s) tabs; unchanged key or lock does not
    sentTabs.length = 0;
    await sessionStore.set({ 'u1:key': testSessionKey });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sentTabs, [[41, { wardUnlocked: true }]], 'unlock notifies active http(s) tabs only');
    sentTabs.length = 0;
    await sessionStore.set({ 'u1:key': testSessionKey });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sentTabs, [], 'rewriting an existing session key does not re-notify');
    await sessionStore.remove('u1:key');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sentTabs, [], 'locking does not send wardUnlocked');

    // openUnlock fallback saves unlockTab so popup.html keeps the originating site
    const savedMList = sessionStore.data.get('m:list');
    await sessionStore.remove(['m:key', 'unlockTab']);
    const winsBefore = createdWindows.length;
    chrome.action.openPopup = async (o) => { popupsOpened.push(o); throw new Error('no gesture'); };
    await sendRuntime({ wardUnlock: true }, { tab: { id: 55, url: 'https://ally.example/login', windowId: 7 }, url: 'https://ally.example/login' });
    const ut = (await sessionStore.get('unlockTab')).unlockTab;
    assert.equal(ut?.id, 55, 'openUnlock fallback stores originating tab id');
    assert.equal(ut?.url, 'https://ally.example/login', 'openUnlock fallback stores originating tab url');
    assert.equal(ut?.windowId, 7, 'openUnlock fallback stores originating windowId');
    assert.equal(createdWindows.length, winsBefore + 1);
    assert.equal(createdWindows.at(-1).url, 'popup.html');
    await sessionStore.remove('unlockTab');
    await sessionStore.set({ 'm:key': testSessionKey, 'm:list': savedMList });

    // wardReopenPopup: extension-only, focuses windowId and opens the toolbar popup
    popupsOpened.length = 0;
    chrome.action.openPopup = async (o) => { popupsOpened.push(o); };
    chrome.windows.update = async (id, o) => { winUpdates.push([id, o]); };
    chrome.runtime.getURL ||= (f) => `chrome-extension://ward-test/${f}`;
    const fromWard = { id: 'ward-test', url: chrome.runtime.getURL('popup.html'), tab: { id: 77, windowId: 9 } };
    assert.equal(await sendRuntime({ wardReopenPopup: 7 }, { ...fromWard, url: 'https://bank.example/login' }), undefined, 'content scripts cannot reopen the popup');
    assert.deepEqual(await sendRuntime({ wardReopenPopup: 7 }, fromWard), { opened: true }, 'Ward\'s own window (it has a tab) can');
    assert.deepEqual(winUpdates, [[7, { focused: true }]], 'wardReopenPopup focuses the browser window');
    assert.deepEqual(popupsOpened, [{ windowId: 7 }], 'wardReopenPopup reopens the toolbar popup');
    const opens = chrome.action.openPopup;
    chrome.action.openPopup = async () => { throw new Error('no browser window'); };
    assert.equal(await sendRuntime({ wardReopenPopup: 7 }, fromWard), null, 'refused: the window is told, and stays');
    assert.deepEqual(winUpdates.slice(1), [[7, { focused: true }], [9, { focused: true }]], 'and has the focus again');
    chrome.action.openPopup = opens;
    // 0.25.0: wardReturn (an unlock done for a page): back to its tab when its menu will have logins, else null and the window stays
    winUpdates.length = 0;
    const realGet = chrome.tabs.get, realSend = chrome.tabs.sendMessage;
    let answer = ['logins'], at = page, frame = { frameId: 0, url: page };
    chrome.tabs.get = async (id) => { if (id !== 21) throw new Error('No tab'); return { id, url: at, windowId: 3, active: true }; };
    chrome.tabs.sendMessage = async (id, m, o) => (m.wardUnlocked && o.frameId === frame.frameId ? answer : undefined);
    const goBack = (id = 21) => sendRuntime({ wardReturn: { id, url: page, page: frame } }, fromWard);
    assert.deepEqual(await goBack(), { back: true });
    assert.deepEqual(winUpdates, [[3, { focused: true }]], 'the page gets the focus back');
    assert.equal(await goBack(22), null, 'the tab closed');
    frame = { frameId: 4, url: 'https://sso.elsewhere.example/' };
    assert.equal(await goBack(), null, 'the field was in a frame of another site: its logins count, not the tab\'s');
    frame = { frameId: 0, url: page };
    at = `${page}?elsewhere`;
    assert.equal(await goBack(), null, 'the tab navigated');
    at = page;
    answer = undefined;
    assert.equal(await goBack(), null, 'no locked row was showing there');
    answer = ['cards'];
    assert.equal(await goBack(), null, 'nothing to list under that field');
    assert.equal(await sendRuntime({ wardReturn: { id: 21, url: page } }, { ...fromWard, url: page }), undefined, 'a page cannot ask');
    assert.equal(winUpdates.length, 1);
    chrome.tabs.get = realGet;
    chrome.tabs.sendMessage = realSend;
    chrome.action.openPopup = realOpen;
    chrome.windows.update = realWinUpd;
    chrome.tabs.query = async () => [{ id: 21, url: page, active: true }];

    // 0.25.1: extension-internal peek bridge (wardPeekStatus / wardPeekMatches / wardPeekFill)
    {
      const realQuery = chrome.tabs.query, realExec = chrome.scripting.executeScript;
      const peekPage = 'https://menu.example/login', otherPage = 'https://other.example/login';
      const origAccounts = (await localStore.get('accounts')).accounts;
      const origBlocked = (await localStore.get('blockedSites')).blockedSites;
      const origMKey = (await sessionStore.get('m:key'))['m:key'];
      const origMList = (await sessionStore.get('m:list'))['m:list'];
      const peekItems = [
        { id: 'p1', name: 'Primary', username: 'alice', password: 'secret-password-1', totp: 'JBSWY3DPEHPK3PXP', uris: ['https://menu.example'] },
        { id: 'p2', name: 'Reprompt', username: 'bob', password: 'secret-password-2', reprompt: true, uris: ['https://menu.example'] },
        { id: 'p3', name: 'Other', username: 'carol', password: 'secret-password-3', uris: ['https://other.example'] },
      ];
      await localStore.set({ accounts: [{ id: 'm', label: 'Main' }], blockedSites: [] });
      await sessionStore.set({ 'm:key': testSessionKey, 'm:list': JSON.stringify(peekItems) });

      // Origin gate: reject web pages, content scripts (same extension id, http(s) url), and foreign extension IDs
      for (const badSender of [
        { tab: { id: 21 }, url: peekPage },
        { id: 'ward-test', tab: { id: 21 }, url: peekPage },
        { id: 'other-ext', url: 'chrome-extension://other-ext/popup.html' },
        { id: 'ward-test', url: '' },
      ]) {
        assert.equal(await sendRuntime({ wardPeekStatus: true }, badSender), undefined, 'peekStatus rejects non-extension sender');
        assert.equal(await sendRuntime({ wardPeekMatches: true, url: peekPage }, badSender), undefined, 'peekMatches rejects non-extension sender');
        assert.equal(await sendRuntime({ wardPeekFill: true, k: 'm:p1', url: peekPage }, badSender), undefined, 'peekFill rejects non-extension sender');
      }

      // wardPeekStatus: unlocked -> locked -> signedOut
      assert.deepEqual(await sendRuntime({ wardPeekStatus: true }, fromWard), { ok: true, state: 'unlocked', accountCount: 1, openCount: 1 });
      await sessionStore.remove(['m:key', 'm:list']);
      assert.deepEqual(await sendRuntime({ wardPeekStatus: true }, fromWard), { ok: true, state: 'locked', accountCount: 1, openCount: 0 });
      const lockedMatches = await sendRuntime({ wardPeekMatches: true, url: peekPage }, fromWard);
      assert.deepEqual(lockedMatches, { ok: true, state: 'locked', url: peekPage, host: 'menu.example', matches: [] });
      assert.equal((await sendRuntime({ wardPeekFill: true, k: 'm:p1', url: peekPage }, fromWard)).ok, false, 'peekFill refuses when locked');
      await localStore.set({ accounts: [] });
      assert.deepEqual(await sendRuntime({ wardPeekStatus: true }, fromWard), { ok: true, state: 'signedOut', accountCount: 0, openCount: 0 });
      assert.equal((await sendRuntime({ wardPeekFill: true, k: 'm:p1', url: peekPage }, fromWard)).ok, false, 'peekFill refuses when signed out');

      // Restore unlocked state
      await localStore.set({ accounts: [{ id: 'm', label: 'Main' }], blockedSites: [] });
      await sessionStore.set({ 'm:key': testSessionKey, 'm:list': JSON.stringify(peekItems) });

      // wardPeekMatches: active tab lookup, excludes reprompt, never leaks password/totp/keys
      chrome.tabs.query = async (q) => (q?.active ? [{ id: 21, url: peekPage, active: true }] : [{ id: 21, url: peekPage, active: true }, { id: 22, url: otherPage, active: false }]);
      const mRes = await sendRuntime({ wardPeekMatches: true }, fromWard);
      assert.equal(mRes.ok, true);
      assert.equal(mRes.state, 'unlocked');
      assert.equal(mRes.url, peekPage);
      assert.equal(mRes.host, 'menu.example');
      assert.deepEqual(mRes.matches, [{ k: 'm:p1', name: 'Primary', username: 'alice', hasTotp: true }]);
      const serialized = JSON.stringify(mRes);
      assert.ok(!serialized.includes('secret-password-1') && !serialized.includes('JBSWY3DPEHPK3PXP'), 'peekMatches never leaks password or totp secret');

      // blockedSites: matches returns [] and fill refuses
      await localStore.set({ blockedSites: ['menu.example'] });
      assert.deepEqual((await sendRuntime({ wardPeekMatches: true, url: peekPage }, fromWard)).matches, [], 'peekMatches respects blockedSites');
      assert.equal((await sendRuntime({ wardPeekFill: true, k: 'm:p1', url: peekPage }, fromWard)).ok, false, 'peekFill refuses on blockedSites');
      await localStore.set({ blockedSites: [] });

      // wardPeekFill: refuses reprompt, refuses non-matching URL, fills matching tab via fillTab
      assert.equal((await sendRuntime({ wardPeekFill: true, k: 'm:p2', url: peekPage }, fromWard)).ok, false, 'peekFill refuses reprompt item');
      assert.equal((await sendRuntime({ wardPeekFill: true, k: 'm:p3', url: peekPage }, fromWard)).ok, false, 'peekFill refuses item that does not match tab URL');
      const fillCalls = [];
      chrome.scripting.executeScript = async (o) => {
        fillCalls.push(o);
        if (o.files) return [];
        if (o.args) return [{ result: true }];
        return [{ frameId: 0, result: [peekPage, 'https://menu.example'] }];
      };
      const fillRes = await sendRuntime({ wardPeekFill: true, k: 'm:p1', url: peekPage }, fromWard);
      assert.deepEqual(fillRes, { ok: true, filled: true }, 'peekFill invokes fillTab and reports filled');
      assert.ok(fillCalls.some((c) => c.target?.tabId === 21 && c.files?.includes('inpage.js')), 'fillTab injected inpage.js into target tab');
      assert.ok(fillCalls.some((c) => c.target?.tabId === 21 && c.args?.[0] === peekPage && c.args?.[1] === 'alice' && c.args?.[2] === 'secret-password-1'), 'fillTab handed credentials to matching frame');

      chrome.tabs.query = realQuery;
      chrome.scripting.executeScript = realExec;
      await localStore.set({ accounts: origAccounts, blockedSites: origBlocked || [] });
      await sessionStore.set({ 'm:key': origMKey, 'm:list': origMList });
    }
  }
  await localStore.remove(['badgeCount', 'contextMenu', 'copyTotp']);
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(menuItems.length > 0, 'right-click menu back on');
  { // 0.20.0: the one-time code on the site's two-step page after a fill (otp.js asks with wardOtpCode)
    const two = 'https://menu.example/two-step', settle = () => new Promise((r) => setTimeout(r, 20));
    const ask = (sender = at(21, two)) => sendRuntime({ wardOtpCode: true }, sender);
    const arm = (id = 'l1', ago = 0) => sessionStore.set({ 'otpNext:21': { a: 'm', id, at: Date.now() - ago } });
    await sessionStore.remove('otpNext:21');
    assert.equal(await ask(), null, 'no fill: no code');
    await sendRuntime({ bwliteFillKey: 'm:l1' }, at(21));
    await settle();
    assert.equal(sessionStore.data.get('otpNext:21')?.id, 'l1', 'filling a login with a TOTP from the in-page menu arms its tab');
    assert.equal(await ask(at(22, two)), null, 'another tab gets nothing');
    assert.equal(await ask({ ...at(21), url: 'https://evil.example/2fa' }), null, 'a frame of another site gets nothing');
    assert.match((await ask())?.code, /^\d{6}$/, 'a frame of the login\'s site in that tab gets the current code');
    assert.equal(await ask(), null, 'once');
    await arm('l1', 121e3);
    assert.equal(await ask(), null, 'after two minutes, nothing');
    await arm('l2');
    assert.equal(await ask(), null, 'never for a login that asks for the master password');
    await arm('l3');
    assert.equal(await ask(), null, 'never for a login of another site, whatever the record says');
    await arm();
    await localStore.set({ fillTotpNext: false });
    assert.equal(await ask(), null, 'switch off: nothing');
    await sessionStore.remove('otpNext:21');
    await sendRuntime({ bwliteFillKey: 'm:l1' }, at(21));
    await settle();
    assert.equal(sessionStore.data.get('otpNext:21'), undefined, 'switch off: a fill arms nothing');
    await localStore.remove('fillTotpNext');
    await arm();
    await localStore.set({ blockedSites: ['menu.example'] });
    assert.equal(await ask(), null, 'not on a blocked site');
    await localStore.remove('blockedSites');
    // The next page in that tab: otp.js goes into its frames of the login's site only, with the rest of the two minutes
    const realExec = chrome.scripting.executeScript, calls = [];
    chrome.scripting.executeScript = async (o) => (calls.push(o), o.files || o.args ? [] : [{ frameId: 0, result: two }, { frameId: 4, result: 'https://ads.example/x' }]);
    await arm('l1', 30e3);
    for (const fn of tabUpdates) await fn(21, { status: 'complete' }, { id: 21, url: two, status: 'complete' });
    await settle();
    assert.deepEqual(calls.filter((c) => c.files).map((c) => [c.target.frameIds, c.files]), [[[0], ['otp.js']]], 'otp.js only in the site\'s frame');
    const ms = calls.find((c) => c.args)?.args[1];
    assert.ok(ms > 85e3 && ms <= 90e3, 'the watch runs out with the fill\'s two minutes');
    calls.length = 0;
    for (const fn of tabUpdates) await fn(21, { status: 'complete' }, { id: 21, url: 'https://elsewhere.example/', status: 'complete' });
    await settle();
    assert.equal(calls.length, 0, 'a page of another site in that tab is left alone');
    chrome.scripting.executeScript = realExec;
    await sessionStore.remove('otpNext:21');
  }
  chrome.tabs.query = realQuery;
  await sessionStore.remove(['m:key', 'm:list']);
  await localStore.set({ accounts: [] });
}
console.log('autofill settings ok');

{ // Ward: cards and identities from the page: the in-page menu under card/address fields, and the right-click menu
  await localStore.set({ accounts: [{ id: 'f', server: 'https://vault.example', email: 'f@x.y', label: 'F' }], used: { 'f:i2': 5 } });
  await sessionStore.set({ 'f:key': testSessionKey, 'f:list': JSON.stringify([
    { id: 'i1', type: 4, name: 'Home', uris: [], identity: { firstName: 'Ann', lastName: 'Lee', address1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701' } },
    { id: 'i2', type: 4, name: 'Work', uris: [], identity: { firstName: 'Ann', lastName: 'Lee', email: 'ann@work.example' } },
    { id: 'i3', type: 4, name: 'Guarded', uris: [], reprompt: true, identity: { firstName: 'G' } },
    { id: 'c1', type: 3, name: 'Visa', uris: [], card: { brand: 'Visa', number: '4111 1111 1111 1111', expMonth: '3', expYear: '2029', code: '987' } }]) });
  const realExec = chrome.scripting.executeScript, realQuery = chrome.tabs.query;
  const frames = [{ frameId: 0, documentId: 'd0', result: 'https://shop.example/checkout' }, { frameId: 1, documentId: 'd1', result: 'https://js.stripe.com/v3/' },
    { frameId: 2, documentId: 'd2', result: 'https://ads.example/' }];
  let kinds = [], fills = [], injected = 0;
  chrome.scripting.executeScript = async (x) => {
    if (x.files) return (injected++, []);
    if (x.args) return (fills.push([x.target.documentIds[0], x.args[1], x.args[2]]), [{ result: 2 }]);
    if (x.target.allFrames) return frames;
    return [{ result: kinds.length ? kinds.shift() : null }]; // wardFieldKind in the clicked frame (null: formfill.js not there yet)
  };
  const tab = { id: 31, url: 'https://shop.example/checkout', active: true };
  const top = { tab, url: tab.url, frameId: 0, documentId: 'd0' }, stripe = { tab, url: 'https://js.stripe.com/v3/', frameId: 1, documentId: 'd1' };
  kinds = [null, 'identity'];
  let rows = await sendRuntime({ wardFormMenu: true }, top);
  assert.equal(injected, 1, 'the first question in a frame injects formfill.js');
  assert.deepEqual(rows.map((r) => [r.name, r.form, r.detail]), [['Work', 'identity', 'Ann Lee · ann@work.example'], ['Home', 'identity', 'Ann Lee · Austin']],
    'an address field lists identities, most recently used first, never re-prompt ones');
  assert.ok(!/1 Main|78701/.test(JSON.stringify(rows)), 'rows carry names and a detail line, not the address');
  kinds = ['card'];
  rows = await sendRuntime({ wardFormMenu: true }, stripe);
  assert.deepEqual(rows.map((r) => [r.name, r.detail]), [['Visa', 'Visa •••• 1111 · 03/29']], 'a card field in a payment frame lists cards');
  assert.ok(!/4111 1111|987/.test(JSON.stringify(rows)), 'never the number or the code');
  kinds = ['identity'];
  assert.deepEqual(await sendRuntime({ wardFormMenu: true }, stripe), [], 'identities never fill a payment provider\'s frame');
  kinds = [''];
  assert.deepEqual(await sendRuntime({ wardFormMenu: true }, top), [], 'a field that is neither: no menu');
  kinds = ['identity'];
  assert.deepEqual(await sendRuntime({ wardFormMenu: true }, { ...top, url: 'http://shop.example/', tab: { ...tab, url: 'http://shop.example/' } }), [], 'not on http pages');
  // a pick fills the whole form, in the frames that kind may fill
  assert.equal(await sendRuntime({ wardFormFill: 'f:i1' }, top), 2);
  assert.deepEqual(fills.map(([d, k, v]) => [d, k, v.address1]), [['d0', 'identity', '1 Main St']], 'an identity fills the page\'s own site only');
  assert.ok((await localStore.get('used')).used['f:i1'], 'and counts as used');
  fills = [];
  await sendRuntime({ wardFormFill: 'f:c1' }, stripe);
  assert.deepEqual(fills.map(([d, k]) => [d, k]), [['d0', 'card'], ['d1', 'card']], 'a card also fills the payment frame, never another site\'s');
  fills = [];
  assert.equal(await sendRuntime({ wardFormFill: 'f:i3' }, top), 0, 're-prompt items never fill from the page');
  assert.equal(await sendRuntime({ wardFormFill: 'f:c1' }, { ...top, url: 'https://ads.example/', frameId: 2, documentId: 'd2' }), 0, 'nor from another site\'s frame');
  assert.equal(fills.length, 0);
  // right-click menu: identities on https pages; cards on a tab where a card field was clicked (tab 31, above) ...
  chrome.tabs.query = async () => [tab];
  await localStore.set({ used: {} });
  await new Promise((r) => setTimeout(r, 320));
  const entry = (title) => menuItems.find((m) => m.title === title);
  assert.ok(entry('Home — Ann Lee · Austin') && entry('Work — Ann Lee · ann@work.example'), 'the right-click menu lists identities');
  assert.ok(entry('Visa — Visa •••• 1111 · 03/29') && !entry('Visa — Visa •••• 1111 · 03/29').documentUrlPatterns, 'and cards, on a checkout tab');
  assert.ok(!menuItems.some((m) => /Guarded|No logins/.test(m.title || '')), 'no re-prompt items, and no "No logins" when there is something to fill');
  assert.deepEqual(menuItems.filter((m) => m.parentId === 'ward|item|f:i1').map((m) => m.title), ['Fill', 'Copy name', 'Copy address']);
  assert.deepEqual(menuItems.filter((m) => m.parentId === 'ward|item|f:c1').map((m) => m.title), ['Fill', 'Copy card number', 'Copy security code', 'Copy expiry']);
  // ... elsewhere, cards only inside a payment provider's frame
  chrome.tabs.query = async () => [{ id: 32, url: 'https://blog.example/comment', active: true }];
  await localStore.set({ used: {} });
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(entry('Visa — Visa •••• 1111 · 03/29').documentUrlPatterns.includes('https://*.stripe.com/*'), 'cards elsewhere: payment frames only');
  assert.ok(!entry('Home — Ann Lee · Austin').documentUrlPatterns, 'identities on any https page');
  chrome.tabs.query = async () => [{ id: 33, url: 'http://plain.example/', active: true }];
  await localStore.set({ used: {} });
  await new Promise((r) => setTimeout(r, 320));
  assert.ok(entry('No logins for this site') && !entry('Home — Ann Lee · Austin'), 'http pages: nothing to fill');
  const click = (id, url = tab.url) => Promise.all(menuClicks.map((fn) => fn({ menuItemId: id }, { id: 31, url })));
  await click('ward|form|f:i1');
  assert.deepEqual(fills.map(([d, k]) => [d, k]), [['d0', 'identity']], 'Fill from the right-click menu uses the same frame rules');
  const a = alarmsCreated.length;
  await click('ward|iaddr|f:i1');
  assert.equal(offscreenMessages.at(-1)?.text, '1 Main St, Austin, TX 78701', 'Copy address: one line');
  assert.equal(alarmsCreated.length, a, 'an address is not cleared from the clipboard');
  await click('ward|cnum|f:c1');
  assert.equal(offscreenMessages.at(-1)?.text, '4111111111111111');
  assert.equal(alarmsCreated.length, a + 1, 'a card number is');
  const n = offscreenMessages.length;
  fills = [];
  await click('ward|form|f:i3');
  await click('ward|cnum|f:c1', 'http://plain.example/');
  assert.equal(fills.length + offscreenMessages.length, n, 're-prompt items and http pages: nothing');
  { // right-click click-time enforcement: hidden password and read-only QR scan
    await sessionStore.set({ 'f:list': JSON.stringify([
      { id: 'ro1', name: 'Org', username: 'u', password: 'secret', uris: ['https://shop.example/'], viewPassword: false, ro: true },
    ]) });
    const msgs = offscreenMessages.length, wins = createdWindows.length;
    await click('ward|pass|f:ro1', 'https://shop.example/');
    await click('ward|qr|f:ro1', 'https://shop.example/');
    assert.equal(offscreenMessages.length, msgs, 'viewPassword: false blocks right-click Copy password');
    assert.equal(createdWindows.length, wins, 'ro: true blocks right-click Scan QR');
  }
  chrome.scripting.executeScript = realExec;
  chrome.tabs.query = realQuery;
  await sessionStore.remove(['f:key', 'f:list']);
  await localStore.set({ accounts: [], used: {} });
  console.log('cards and identities from the page (in-page and right-click menus) ok');
}
{ // Ward: passkey autofill (mediation: conditional). Held when an open vault has a passkey for it; the menu lists the
  // passkeys first; a pick signs and answers that document only, once; "device", abort, lock and the setting give it back.
  const made = await bw.passkeyCreate({ challenge, rp: { name: 'Pk' }, user: { id: 'dXNlcg', name: 'ben' } }, 'https://pk.example', 'pk.example');
  await localStore.set({ accounts: [{ id: 'p', server: 'https://vault.example', email: 'p@x.y', label: 'P' }], used: {} });
  const list = JSON.stringify([
    { id: 'k1', name: 'Pk site', username: 'ben', password: '', uris: ['https://pk.example'], passkeys: [made.passkey] },
    { id: 'k2', name: 'Pk site', username: 'ann', password: 'pw', uris: ['https://pk.example'] },
    { id: 'k3', name: 'Pw site', username: 'cy', password: 'pw', uris: ['https://pw.example'] }]);
  await sessionStore.set({ 'p:key': testSessionKey, 'p:list': list });
  const page = { origin: 'https://pk.example', url: 'https://pk.example/login', tab: { id: 31 }, frameId: 0, documentId: 'doc-1' };
  const ask = (id, options = { challenge }, sender = page) => sendRuntime({ bwliteReq: id, kind: 'get', conditional: true, options }, sender);
  const windows = createdWindows.length;
  assert.deepEqual(await ask('c-1'), { bwliteRes: 'c-1', hold: true }, 'held: Ward has a passkey for the site');
  assert.equal(createdWindows.length, windows, 'passkey autofill opens no window');
  const rows = await sendRuntime({ bwliteMenu: true, pk: true }, page);
  assert.deepEqual(rows.map((r) => [r.device ? 'device' : r.username, !!r.pk]), [['ben', true], ['ann', false], ['device', false]],
    'passkeys first, their logins not repeated, then "Use device or security key"');
  assert.ok(!(await sendRuntime({ bwliteMenu: true, pk: true }, { ...page, documentId: 'doc-2' })).some((r) => r.pk), 'another document gets no passkey rows');
  assert.ok(!(await sendRuntime({ bwliteMenu: true, pk: true }, { ...page, frameId: 2 })).some((r) => r.pk), 'nor does a child frame');
  assert.equal(await sendRuntime({ wardPasskey: rows[0].k }, { ...page, frameId: 2 }), null, 'a child frame cannot pick');
  assert.equal(await sendRuntime({ wardPasskey: rows[0].k }, { ...page, documentId: 'doc-2' }), null, 'nor can another document');
  assert.equal(await sendRuntime({ wardPasskey: 'p:k2:0' }, page), null, 'a login without that passkey signs nothing');
  assert.equal(await sendRuntime({ wardPasskey: rows[0].k }, page), true);
  const [tabId, res, to] = sentTabs.at(-1);
  assert.deepEqual([tabId, res.bwliteRes, to], [31, 'c-1', { documentId: 'doc-1' }], 'the answer goes to the requesting document');
  const as = res.result.response;
  assert.deepEqual(JSON.parse(fromB64u(as.clientDataJSON)), { type: 'webauthn.get', challenge, origin: 'https://pk.example', crossOrigin: false });
  const signed = Buffer.concat([fromB64u(as.authenticatorData), nodeCrypto.createHash('sha256').update(fromB64u(as.clientDataJSON)).digest()]);
  assert.ok(nodeCrypto.verify('sha256', signed, { key: fromB64u(made.result.response.publicKey), format: 'der', type: 'spki' }, fromB64u(as.signature)), 'the assertion verifies');
  assert.ok((await localStore.get('used')).used['p:k1'], 'a passkey sign-in counts as use');
  assert.equal(await sendRuntime({ wardPasskey: rows[0].k }, page), null, 'answered once');
  assert.ok(!(await sendRuntime({ bwliteMenu: true, pk: true }, page)).some((r) => r.pk), 'and no longer offered');

  await ask('c-2');
  assert.equal(await sendRuntime({ wardPasskey: 'device' }, page), true);
  assert.deepEqual(sentTabs.at(-1)[1], { bwliteRes: 'c-2', fallback: true, device: true }, '"Use device or security key" hands it to the browser');
  await ask('c-3');
  await sendRuntime({ wardCondEnd: 'c-other' }, page);
  assert.equal(sessionStore.data.get('cpk:31')?.id, 'c-3', 'another id cannot end it');
  await sendRuntime({ wardCondEnd: 'c-3' }, { ...page, documentId: 'doc-2' });
  assert.ok(sessionStore.data.has('cpk:31'), 'nor can another document');
  await sendRuntime({ wardCondEnd: 'c-3' }, page);
  assert.equal(sessionStore.data.has('cpk:31'), false, 'the page aborting ends it');
  await ask('c-4');
  await sessionStore.remove(['p:key', 'p:list']);
  const sentBefore = sentTabs.length;
  assert.ok(!(await sendRuntime({ bwliteMenu: true, pk: true }, page)).some((r) => r.pk), 'locked: no passkey rows');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sentTabs.slice(sentBefore).map((x) => x[1]), [{ bwliteRes: 'c-4', fallback: true }], 'locked: the browser takes the request');
  assert.equal((await ask('c-5')).fallback, true, 'locked: not held');
  await sessionStore.set({ 'p:key': testSessionKey, 'p:list': list });
  assert.equal((await ask('c-6', { challenge }, { ...page, frameId: 1 })).fallback, true, 'only the top frame');
  assert.equal((await ask('c-8', { challenge }, { ...page, origin: 'https://none.example', url: 'https://none.example/' })).fallback, true,
    'nothing in Ward for the site: the browser');
  // Only passwords for the site: held all the same, so the browser's list doesn't cover Ward's menu; its passkeys are
  // one click away ("Use device or security key"). Same when the site wants a credential Ward doesn't have.
  const pw = { ...page, origin: 'https://pw.example', url: 'https://pw.example/login' };
  assert.equal((await ask('c-7', { challenge }, pw)).hold, true, 'logins only: held');
  assert.deepEqual((await sendRuntime({ bwliteMenu: true, pk: true }, pw)).map((r) => r.device ? 'device' : r.username), ['cy', 'device']);
  assert.equal((await ask('c-7b', { challenge, allowCredentials: [{ id: 'b3RoZXI', type: 'public-key' }] })).hold, true);
  assert.deepEqual((await sendRuntime({ bwliteMenu: true, pk: true }, page)).map((r) => r.device ? 'device' : r.username), ['ben', 'ann', 'device'],
    'a credential Ward lacks: no passkey rows');
  await localStore.set({ passkeyMenu: false });
  assert.equal((await ask('c-9')).fallback, true, 'setting off: the browser');
  await localStore.set({ passkeyMenu: true });
  assert.equal((await ask('c-10')).hold, true);
  await sessionStore.remove(['p:key', 'p:list', 'cpk:31']);
  await localStore.set({ accounts: [] });
}
console.log('background cache, write, RP, and save-scope checks ok');

// Source-loaded popup harness. It evaluates the production popup code in a
// small VM DOM/storage environment, so these checks exercise the actual event
// handlers and start path instead of test-only helper exports.
const popupSource = await readFile('./popup.js', 'utf8');
const popupProgram = popupSource
  .replace(/^import[^\n]*\n/gm, '')
  .replace(/\nstart\(\)\.catch\([\s\S]*\);\s*$/, '\n')
  + `\nthis.__popup = { start, move, adoptAccounts, closeSave, loginView, settingsView, lockAll, getAccounts: () => accounts, getPk: () => pk, getSv: () => sv, getApp: () => app };\n`;

function popupStorage(name, initial, notify) {
  const data = new Map(Object.entries(initial || {}));
  const keys = (input) => input === null ? [...data.keys()]
    : Array.isArray(input) ? input : typeof input === 'string' ? [input] : Object.keys(input || {});
  return {
    data,
    async get(input) {
      const out = {};
      for (const key of keys(input)) if (data.has(key)) out[key] = data.get(key);
      return out;
    },
    async set(values) {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = { oldValue: data.get(key), newValue: value };
        data.set(key, value);
      }
      await notify(changes, name);
    },
    async remove(input) {
      const changes = {};
      for (const key of keys(input)) if (data.has(key)) {
        changes[key] = { oldValue: data.get(key) };
        data.delete(key);
      }
      if (Object.keys(changes).length) await notify(changes, name);
    },
    async clear() { await this.remove([...data.keys()]); },
  };
}

function popupElement(tag) {
  return new class {
    constructor() {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.listeners = {};
      this.style = { setProperty(k, v) { this[k] = v; } }; this.dataset = {}; this.textContent = ''; this.disabled = false;
      this.className = '';
      const el = this;
      this.classList = {
        has: (c) => el.className.split(/\s+/).includes(c),
        add: (c) => { if (!el.classList.has(c)) el.className = `${el.className} ${c}`.trim(); },
        remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
        toggle: (c, on = !el.classList.has(c)) => (on ? el.classList.add(c) : el.classList.remove(c), on),
        contains: (c) => el.classList.has(c),
      };
      this.hidden = false; this.value = ''; this.checked = false; this.removed = false;
    }
    append(...children) {
      for (const child of children) {
        if (typeof child === 'string') this.textContent += child;
        else if (child) this.children.push(child);
      }
    }
    replaceChildren(...children) { this.children = []; this.textContent = ''; this.append(...children); }
    addEventListener(type, fn) { this.listeners[type] = fn; if (type === 'click') this.onclick = fn; }
    remove() { this.removed = true; }
    focus() { this.focused = true; }
    click() { this.onclick?.({}); }
    select() { this.selected = true; }
    setAttribute(name, value) { this[name] = String(value); }
    get firstChild() { return this.children[0]; }
    get childNodes() { return this.children; }
    scrollIntoView() {}
  }();
}

const popupKey = bw.b64(new Uint8Array(64));
const popupAccount = (id, label = id) => ({ id, server: 'https://vault.example', email: `${id}@example.com`, label });
const popupList = (id, extra = {}) => [{ id: `${id}-item`, name: 'Login', username: 'user', password: 'pass', uris: ['https://example.com'], a: id, ...extra }];

function makePopup(hash, initial = {}, options = {}) {
  const listeners = [];
  const notify = async (changes, area) => { for (const fn of [...listeners]) await fn(changes, area); };
  const local = popupStorage('local', initial.local, notify), session = popupStorage('session', initial.session, notify);
  const sent = [], runtimeMessages = [], parentMessages = [], windowsCreated = [];
  const state = { closed: false };
  const app = popupElement('main');
  const document = {
    activeElement: null,
    body: { scrollHeight: 0, classList: { add() {} } },
    documentElement: { dataset: {}, append(...children) { this.children ||= []; this.children.push(...children); } },
    createElement: (tag) => popupElement(tag),
    createElementNS: (_ns, tag) => popupElement(tag),
    addEventListener: () => {},
    querySelectorAll: () => [],
    getElementById(id) {
      const walk = (node) => {
        if (!node) return null;
        if (node.id === id) return node;
        for (const child of node.children || []) { const found = walk(child); if (found) return found; }
        return null;
      };
      return id === 'app' ? app : walk(app);
    },
  };
  const window = {
    close: () => { state.closed = true; },
    postMessage: (message, origin) => parentMessages.push({ message, origin }),
  };
  window.top = options.framed ? {} : window;
  window.parent = window;
  const bwHarness = { ...bw, ...(options.bw || {}) };
  const chrome = {
    storage: { local, session, onChanged: { addListener: (fn) => listeners.push(fn) } },
    tabs: {
      query: async () => options.tabs || [{ id: 9, url: 'https://example.com/login' }],
      sendMessage: async (...args) => { sent.push(args); },
      get: async (id) => ({ id, windowId: 1 }),
    },
    runtime: {
      getManifest: () => ({ version: options.version || '0.0.0' }), reload: () => { state.reloaded = true; },
      sendMessage: async (message) => {
        runtimeMessages.push(message);
        return options.onRuntime ? options.onRuntime(message) : {};
      },
    },
    windows: { update: async () => {}, getCurrent: async () => ({ id: 1, left: 0, top: 0, width: 1200, height: 800, state: 'normal' }),
      create: async (o) => (windowsCreated.push(o), { id: 2 }) },
  };
  const context = {
    window, top: window.top, parent: window.parent, location: { hash }, document, chrome,
    bw: bwHarness, qr: options.qr || { scanTab: async () => { throw new Error('No QR code found'); } }, fillTab: options.fillTab || (async () => false), withStateLock, mutateAccounts, clearSessionForLock, AUTO_LOCK_CHOICES, autoLockMinutes, touch, pin, storeSync, strip, fillFormTab: async () => 0, formFrameAllowed,
    navigator: { clipboard: { writeText: async () => {} } }, localStorage: {},
    crypto: globalThis.crypto || nodeCrypto.webcrypto, TextEncoder, TextDecoder, URL, Intl, structuredClone, innerWidth: 380,
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    addEventListener: () => {}, ResizeObserver: class { observe() {} }, screen: { availHeight: 900 }, innerHeight: 600,
  };
  vm.runInNewContext(popupProgram, context, { filename: 'popup-harness-popup.js' });
  return { local, session, sent, runtimeMessages, parentMessages, windowsCreated, app, context, api: context.__popup,
    get closed() { return state.closed; }, get reloaded() { return !!state.reloaded; } };
}

const pkRequest = { id: 'request', kind: 'get', options: { challenge: 'c', rpId: 'example.com' },
  origin: 'https://example.com', rpId: 'example.com', tabId: 9, expires: Date.now() + 60e3 };
const listenerPopup = makePopup('#pk=handoff', { session: { 'pk:handoff': pkRequest } });
await listenerPopup.api.start();
await listenerPopup.session.set({ 'unrelated:key': 'still-open' });
assert.equal(listenerPopup.closed, false, 'unrelated session writes do not cancel a passkey window');
assert.ok(listenerPopup.api.getPk(), 'passkey hand-off survives an unrelated storage event');
await listenerPopup.session.remove('pk:handoff');
assert.equal(listenerPopup.closed, true, 'deleting the passkey hand-off cancels the window');
assert.equal(listenerPopup.sent.at(-1)[1].bwliteRes, 'request');

let passkeyCalls = 0;
const passkeyAccount = popupAccount('acct', 'Vault');
const passkeyItem = popupList('acct', { id: 'cipher', passkeys: [{ rpId: 'example.com', credentialId: 'b64.AAEC', userName: 'user' }] });
const passkeyPopup = makePopup('#pk=use', {
  local: { accounts: [passkeyAccount] },
  session: {
    'acct:key': popupKey, 'acct:list': JSON.stringify(passkeyItem), 'pk:use': { ...pkRequest, id: 'use-request' },
  },
}, { bw: { passkeyGet: async () => (passkeyCalls++, { id: 'credential-result' }) } });
await passkeyPopup.api.start();
const findButton = (node, text) => {
  if (node?.tagName === 'BUTTON' && node.textContent === text) return node;
  for (const child of node?.children || []) { const found = findButton(child, text); if (found) return found; }
  return null;
};
const useButton = findButton(passkeyPopup.app, 'Sign in');
assert.ok(useButton?.onclick, 'passkey view renders the real Use handler');
await useButton.onclick({ isTrusted: true });
assert.equal(passkeyCalls, 1, 'Use invokes passkey signing');
assert.equal(passkeyPopup.sent.at(-1)[1].bwliteRes, 'use-request', 'passkey Use answers the originating request');
assert.deepEqual(passkeyPopup.sent.at(-1)[1].result, { id: 'credential-result' });
{ // a re-prompt login: its passkey signs only after the master password, and a request that ended meanwhile is never signed
  let signed = 0;
  const guardedPk = async () => {
    const p = makePopup('#pk=rp', {
      local: { accounts: [passkeyAccount] },
      session: { 'acct:key': popupKey, 'acct:list': JSON.stringify(popupList('acct', { id: 'cipher', reprompt: true, passkeys: [{ rpId: 'example.com', credentialId: 'b64.AAEC', userName: 'user' }] })),
        'pk:rp': { ...pkRequest, id: 'rp-request' } },
    }, { bw: { unlock: async (pw) => new Uint8Array(64).fill(pw === 'right' ? 0 : 1), passkeyGet: async () => (signed++, { id: 'credential-result' }) } });
    await p.api.start();
    await findButton(p.app, 'Sign in').onclick({ isTrusted: true });
    const form = p.app.children.find((c) => c.tagName === 'FORM');
    assert.ok(form, 'a re-prompt passkey asks for the master password in its window');
    const answerWith = async (pw) => { form.children[0].children[0].value = pw; form.listeners.submit({ preventDefault() {} }); await new Promise((r) => setTimeout(r, 15)); };
    return { p, answerWith };
  };
  const a = await guardedPk();
  await a.answerWith('wrong');
  assert.equal(signed, 0, 'a wrong master password signs nothing');
  await a.answerWith('right');
  assert.equal(signed, 1, 'the right one signs');
  assert.deepEqual(a.p.sent.at(-1)[1].result, { id: 'credential-result' });
  const b = await guardedPk();
  await b.p.session.remove('pk:rp');
  await b.answerWith('right');
  assert.equal(signed, 1, 'a request cancelled during the prompt is never signed');
}
const expiryPk = makePopup('#pk=expiry', { session: { 'pk:expiry': { ...pkRequest, id: 'expiry-request', expires: Date.now() + 20 } } });
await expiryPk.api.start();
await new Promise((resolve) => setTimeout(resolve, 40));
assert.equal(expiryPk.closed, true, 'a passkey window closes at its deadline');
assert.equal(expiryPk.sent.at(-1)[1].error.name, 'NotAllowedError', 'the page hears the timeout');
assert.equal(JSON.stringify(expiryPk.sent.at(-1)[2]), '{"frameId":0}','no documentId means no documentId option (Firefox < 153)');
// A create excluded by a BW Lite passkey still offers the security key; a locked second vault offers unlock.
const excludePk = makePopup('#pk=exclude', {
  local: { accounts: [passkeyAccount, popupAccount('locked')] },
  session: { 'acct:key': popupKey, 'acct:list': JSON.stringify(passkeyItem), 'pk:exclude': { ...pkRequest, kind: 'create',
    options: { challenge: 'c', rp: { name: 'x' }, user: { id: 'u', name: 'u' }, pubKeyCredParams: [],
      excludeCredentials: [{ id: bw.b64u(bw.credIdBytes('b64.AAEC')), type: 'public-key' }] } } },
});
await excludePk.api.start();
assert.ok(!excludePk.closed && findButton(excludePk.app, 'Use device or security key'), 'an excluded create is not auto-answered');
assert.equal(findButton(excludePk.app, 'Save as new login'), null, 'an excluded create offers no save');
assert.ok(findButton(excludePk.app, '1 locked'), 'a locked vault can be unlocked from the passkey window');

const textOf = (node) => `${node?.textContent || ''} ${(node?.children || []).map(textOf).join(' ')}`;
const findById = (node, id) => node?.id === id ? node : (node?.children || []).reduce((f, c) => f || findById(c, id), null);
// The first form in a view (the gates wrap their form in a section, so it is not always a direct child of the view).
const formIn = (node) => (node?.tagName === 'FORM' ? node : (node?.children || []).reduce((f, c) => f || formIn(c), null));
// Update now: the button says "Updating…" at once, leaves the marker, then reloads. The next open (the reload loaded
// the marker's version) says "Updated to Ward x" once, with "Unlock to continue." on the unlock gate; a stale marker
// from a click says nothing, the quiet reload's (auto) says it whenever the next open is. Ward's windows for a page leave it.
{
  const open = { 'acct:key': popupKey, 'acct:list': JSON.stringify(popupList('acct')) };
  const ready = makePopup('', { local: { accounts: [popupAccount('acct', 'Vault')] }, session: { ...open, updateReady: '9.9.9' } });
  await ready.api.start();
  assert.match(textOf(ready.app), /Ward 9\.9\.9 is ready\./);
  const btn = findButton(ready.app, 'Update now');
  const clicked = btn.onclick();
  assert.ok(btn.disabled && btn.textContent === 'Updating…', 'the click shows at once');
  await clicked;
  assert.ok(ready.reloaded, 'then Ward reloads');
  const mark = (await ready.local.get('wardUpdated')).wardUpdated;
  assert.equal(mark.to, '9.9.9');
  assert.equal(mark.from, 'popup');
  assert.ok(Date.now() - mark.at < 5e3);
  const cases = [
    [{ ...mark }, open, 'Updated to Ward 9.9.9. '],
    [{ ...mark }, {}, 'Updated to Ward 9.9.9. Unlock to continue.'],
    [{ ...mark, at: Date.now() - 3 * 60e3 }, open, null],
    [{ to: '9.9.9', at: Date.now() - 864e5, auto: true }, open, 'Updated to Ward 9.9.9. '],
    [{ ...mark, to: '9.9.8' }, open, null],
  ];
  for (const [wardUpdated, session, line] of cases) {
    const next = makePopup('', { local: { accounts: [popupAccount('acct', 'Vault')], wardUpdated }, session: { ...session } }, { version: '9.9.9' });
    await next.api.start();
    const text = textOf(next.app);
    if (line) assert.ok(text.includes(line), `says ${line}`);
    else assert.ok(!text.includes('Updated to'), 'a stale or other-version marker says nothing');
    if (line?.endsWith(' ')) assert.ok(!text.includes('Unlock to continue'), 'an open vault is not asked to unlock');
    assert.equal((await next.local.get('wardUpdated')).wardUpdated, undefined, 'the marker is used once');
  }
  const pkWin = makePopup('#pk=gone', { local: { accounts: [popupAccount('acct', 'Vault')], wardUpdated: { ...mark } }, session: { ...open } }, { version: '9.9.9' });
  await pkWin.api.start();
  assert.ok((await pkWin.local.get('wardUpdated')).wardUpdated, 'a window for a page leaves the marker for the popup');
}

// Opening the popup syncs a vault last synced over 5 minutes ago in the background; a recent one is left alone.
for (const [lastSync, expectSync] of [[Date.now() - 6 * 60e3, true], [Date.now() - 60e3, false]]) {
  let syncCalls = 0;
  const fresh = [{ id: 'fresh-item', name: 'Login', username: 'fresh-user', password: 'p', uris: ['https://example.com'] }];
  const popup = makePopup('', {
    local: { accounts: [{ ...popupAccount('acct', 'Vault'), lastSync }] },
    session: { 'acct:key': popupKey, 'acct:list': JSON.stringify(popupList('acct')) },
  }, { bw: { api: async (_, path) => (path === '/sync' && syncCalls++, { ciphers: [], profile: {}, domains: {} }), decryptVault: async () => fresh } });
  await popup.api.start();
  const search = findById(popup.app, 'search');
  search.value = 'fresh'; search.listeners.input(); // typing while the sync runs
  popup.context.document.activeElement = search;
  for (let i = 0; i < 20 && !textOf(popup.app).includes('fresh-user'); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(syncCalls, expectSync ? 1 : 0, expectSync ? 'a stale vault syncs when the popup opens' : 'a recent vault does not sync on open');
  assert.equal(textOf(popup.app).includes('fresh-user'), expectSync, 'the list shows what the background sync brought');
  if (expectSync) {
    const redrawn = findById(popup.app, 'search');
    assert.ok(redrawn !== search && redrawn.focused && redrawn.value === 'fresh', 'the redraw keeps the search text and focus');
  }
}

// An item's details in a window of their own (#item=): a hand-off in session storage, used once; the window shows it with Close instead of Fill and Back, follows changes, and closes on lock or delete.
{
  const k = new Uint8Array(64), e = (x) => bw.encrypt(x, k);
  const cipher = async (username, revisionDate) => ({ id: 'cipher', type: 1, revisionDate, reprompt: 0, name: await e('Bank'),
    login: { username: await e(username), password: await e('pw-secret'), uris: [{ uri: await e('https://bank.example'), match: null }] } });
  const stored = async () => ({ accounts: [popupAccount('acct', 'Vault')], 'acct:profile': { privateKey: await e('x'), organizations: [] },
    'acct:c:cipher': await cipher('first-user', '2026-11-01T00:00:00Z') });
  const listed = JSON.stringify(popupList('acct', { id: 'cipher', name: 'Bank', username: 'first-user', uris: ['https://bank.example'] }));
  const findTitle = (node, re) => node?.tagName === 'BUTTON' && re.test(node.title || '') ? node
    : (node?.children || []).reduce((f, c) => f || findTitle(c, re), null);
  const settle = async (done) => { for (let i = 0; i < 50 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); };

  // 0.16.0: no pop-out button anywhere: the details view and the split pane hold every field (the #item= window stays
  // for hand-offs already made)
  const popup = makePopup('', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed } },
    { tabs: [{ id: 9, url: 'https://bank.example/login' }] }); // its row starts selected, actions built
  await popup.api.start();
  findTitle(popup.app, /^Open · Bank/).onclick({ stopPropagation() {} });
  await settle(() => textOf(popup.app).includes('first-user'));
  assert.equal(findTitle(popup.app, /new window/), null, 'the details view has no New window button');
  const handoff = { a: 'acct', id: 'cipher' };

  const win = makePopup('#item=h1', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed, 'item:h1': handoff } });
  await win.api.start();
  assert.ok(!win.closed && textOf(win.app).includes('first-user'), 'the window shows the item');
  assert.equal(win.context.document.title, 'Bank · Ward', 'its title names the item in the window switcher');
  assert.ok(findButton(win.app, 'Close') && !findButton(win.app, 'Fill') && !findButton(win.app, 'Back'), 'Close, no Fill or Back');
  assert.equal(findTitle(win.app, /new window/), null, 'no New window button inside the window');
  assert.equal((await win.session.get('item:h1'))['item:h1'], undefined, 'the hand-off is used once');
  await win.local.set({ 'acct:c:cipher': await cipher('second-user', '2026-11-02T00:00:00Z') });
  await settle(() => textOf(win.app).includes('second-user'));
  assert.ok(textOf(win.app).includes('second-user'), 'an edit or sync elsewhere redraws the window');
  await win.session.set({ unrelated: 1 });
  assert.equal(win.closed, false, 'unrelated writes leave it open');
  await win.session.remove('acct:key');
  assert.equal(win.closed, true, 'locking its vault closes the window');

  const gone = makePopup('#item=h2', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed, 'item:h2': handoff } });
  await gone.api.start();
  await gone.local.remove('acct:c:cipher');
  assert.equal(gone.closed, true, 'deleting the item closes its window');
  const closing = makePopup('#item=h3', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed, 'item:h3': handoff } });
  await closing.api.start();
  findButton(closing.app, 'Close').onclick();
  assert.equal(closing.closed, true, 'Close closes the window');
  for (const [hash, session, why] of [['#item=none', {}, 'without a hand-off (a reload, a typed address)'],
    ['#item=bad', { 'item:bad': { a: 'acct' } }, 'with a malformed hand-off'],
    ['#item=locked', { 'item:locked': handoff }, 'while its vault is locked']]) {
    const w = makePopup(hash, { local: await stored(), session: { 'acct:list': listed, ...(hash === '#item=locked' ? {} : { 'acct:key': popupKey }), ...session } });
    await w.api.start();
    assert.equal(w.closed, true, `the item window opens nothing ${why}`);
  }

  // 0.19.0: Scan QR code for one-time code (right-click menu) opens #qr=: the login's edit form, which scans the page's
  // window at once and puts the setup link in the one-time code field; nothing is saved until Save.
  const uri = 'otpauth://totp/Example:ann?secret=JBSWY3DPEHPK3PXP&issuer=Example';
  const findPh = (node, ph) => node?.placeholder === ph ? node : (node?.children || []).reduce((f, c) => f || findPh(c, ph), null);
  const scans = [];
  const qrWin = makePopup('#qr=q1', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed,
    'qr:q1': { ...handoff, tabId: 9, windowId: 4, url: 'https://bank.example/settings/2fa' } } },
  { qr: { scanTab: async (w) => (scans.push(w), uri) } });
  await qrWin.api.start();
  const qrTotp = findPh(qrWin.app, 'Secret or otpauth:// URI');
  await settle(() => qrTotp?.value === uri);
  assert.deepEqual(scans, [4], 'the window scans the page\'s browser window once, as it opens');
  assert.equal(qrTotp.value, uri, 'the setup link lands in the one-time code field');
  assert.ok(textOf(qrWin.app).includes('Edit login') && findButton(qrWin.app, 'Save'), 'it is the login\'s edit form, saved by hand');
  assert.equal((await qrWin.session.get('qr:q1'))['qr:q1'], undefined, 'the hand-off is used once');
  findButton(qrWin.app, 'Cancel').onclick();
  assert.equal(qrWin.closed, true, 'Cancel closes the window');
  const qrBad = makePopup('#qr=q2', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed, 'qr:q2': handoff } });
  await qrBad.api.start();
  assert.equal(qrBad.closed, true, 'a hand-off without the page\'s tab and window opens nothing');
  const failing = makePopup('#qr=q3', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed,
    'qr:q3': { ...handoff, tabId: 9, windowId: 4, url: 'https://bank.example/' } } });
  await failing.api.start();
  await settle(() => textOf(failing.app).includes('No QR code found'));
  assert.ok(textOf(failing.app).includes('No QR code found') && !failing.closed, 'a failed scan says so under the form');
  // 0.21.0: the save bar's Review save for a setup code spotted on the page: the link is already found, no scan
  const spotScans = [];
  const spotted = makePopup('#qr=q4', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed,
    'qr:q4': { ...handoff, uri, tabId: 9, windowId: 4, url: 'https://bank.example/settings/2fa' } } },
  { qr: { scanTab: async (w) => (spotScans.push(w), 'otpauth://totp/x?secret=GEZDGNBV'), otpUri: async (t) => t } });
  await spotted.api.start();
  const spotTotp = findPh(spotted.app, 'Secret or otpauth:// URI');
  await settle(() => spotTotp?.value === uri);
  assert.equal(spotTotp.value, uri, 'the spotted setup link is in the one-time code field');
  assert.deepEqual(spotScans, [], 'without capturing the tab');
  assert.ok(findButton(spotted.app, 'Save') && !spotted.closed, 'saved only by Save');

  // The toolbar popup's edit form scans the window of the tab it was opened on.
  const tbScans = [];
  const tb = makePopup('', { local: await stored(), session: { 'acct:key': popupKey, 'acct:list': listed } },
    { tabs: [{ id: 9, windowId: 7, url: 'https://bank.example/login' }], qr: { scanTab: async (w, page) => (tbScans.push(w, page), uri) } });
  await tb.api.start();
  findTitle(tb.app, /^Open · Bank/).onclick({ stopPropagation() {} });
  await settle(() => findTitle(tb.app, /^Edit · Bank/));
  findTitle(tb.app, /^Edit · Bank/).onclick({ stopPropagation() {} });
  await settle(() => findTitle(tb.app, /setup QR code/));
  const scanBtn = findTitle(tb.app, /setup QR code on bank\.example/);
  assert.ok(scanBtn, 'the edit form has Scan, naming the page\'s site');
  await scanBtn.onclick({});
  await settle(() => findPh(tb.app, 'Secret or otpauth:// URI')?.value === uri);
  assert.deepEqual(JSON.parse(JSON.stringify(tbScans)), [7, { tabId: 9, url: 'https://bank.example/login' }], 'Scan captures the browser window the popup was opened on, that tab only (#1916)');
  // #1918: a read-only login's form has no Scan and the #qr= window doesn't capture the tab for it
  const roScans = [];
  const roLocal = await stored();
  roLocal['acct:c:cipher'] = { ...roLocal['acct:c:cipher'], edit: false };
  const ro = makePopup('#qr=q5', { local: roLocal, session: { 'acct:key': popupKey, 'acct:list': listed,
    'qr:q5': { ...handoff, tabId: 9, windowId: 4, url: 'https://bank.example/settings/2fa' } } },
  { qr: { scanTab: async (w) => (roScans.push(w), uri) } });
  await ro.api.start();
  await settle(() => findButton(ro.app, 'Read-only'));
  assert.ok(findButton(ro.app, 'Read-only'), 'the read-only form opens');
  assert.equal(findTitle(ro.app, /setup QR code/), null, 'no Scan on a read-only login');
  assert.deepEqual(roScans, [], 'and no capture');
  assert.equal(findPh(tb.app, 'Secret or otpauth:// URI').value, uri);
}

const staleAccount = popupAccount('stale');
const adoptPopup = makePopup('', { local: { accounts: [staleAccount] } });
adoptPopup.api.adoptAccounts([{ ...staleAccount, persistKey: popupKey }]);
adoptPopup.api.adoptAccounts([{ ...staleAccount }]);
assert.equal(adoptPopup.api.getAccounts()[0].persistKey, undefined, 'an omitted persisted key is removed from the existing account object');
await adoptPopup.api.start();
assert.equal(adoptPopup.api.getAccounts()[0].persistKey, undefined, 'adopting current storage removes a stale persisted key');

const moveA = popupAccount('move-a'), moveB = popupAccount('move-b'), moveC = popupAccount('move-c');
const movePopup = makePopup('', { local: { accounts: [moveA, moveB, moveC] } });
movePopup.api.adoptAccounts([moveA, moveB]);
await movePopup.api.move(0, 1);
assert.equal(JSON.stringify((await movePopup.local.get('accounts')).accounts.map((a) => a.id)), JSON.stringify(['move-b', 'move-a', 'move-c']),
  'moving a stale account snapshot preserves a concurrently added account');

const saveBase = {
  kind: 'add', username: 'user', password: 'new', origin: 'https://example.com', tabId: 9,
};
const listenerSave = makePopup('#save=listener', {
  local: { accounts: [popupAccount('save')] },
  session: { 'save:listener': { ...saveBase, expires: Date.now() + 10_000 }, 'save:key': popupKey,
    'save:list': JSON.stringify(popupList('save')) },
}, { tabs: [{ id: 99, url: 'chrome-extension://other/popup.html' }] });
await listenerSave.api.start();
await listenerSave.session.set({ 'unrelated:key': 'still-open' });
assert.ok(listenerSave.api.getSv() && !listenerSave.closed, 'unrelated session writes preserve a save window');
await listenerSave.session.remove('save:listener');
assert.equal(listenerSave.closed, true, 'deleting a save hand-off closes the save window');
assert.equal(listenerSave.parentMessages.length, 0, 'save windows never use page postMessage');

const expirySave = makePopup('#save=expiry', {
  local: { accounts: [popupAccount('expiry')] },
  session: { 'save:expiry': { ...saveBase, tabId: 9, expires: Date.now() + 15 }, 'expiry:key': popupKey,
    'expiry:list': JSON.stringify(popupList('expiry')) },
}, { tabs: [{ id: 99, url: 'chrome-extension://other/popup.html' }] });
await expirySave.api.start();
await new Promise((resolve) => setTimeout(resolve, 35));
assert.equal(expirySave.closed, true, 'an open save offer closes when its expiry timer fires');
assert.equal(expirySave.app.children.length, 0, 'expired save UI is cleared');

{ // Ward: a card + address offer saves each ticked item; the security code only when ticked
  const saves = [];
  const findText = (node, t) => (node?.textContent === t ? node : (node?.children || []).reduce((f, c) => f || findText(c, t), null));
  const checks = (node) => (node?.tagName === 'INPUT' && node.type === 'checkbox' ? [node] : []).concat(...(node?.children || []).map(checks));
  const formSave = makePopup('#save=form', {
    local: { accounts: [popupAccount('form')], 'form:profile': { privateKey: 'x', organizations: [] } },
    session: { 'save:form': { kind: 'form', origin: 'https://shop.example', domain: 'shop.example', tabId: 9, expires: Date.now() + 10_000,
      card: { number: '4111111111111111', expMonth: '3', expYear: '2029', code: '123', brand: 'Visa' },
      identity: { firstName: 'Ann', lastName: 'Lee', address1: '1 Main St', city: 'Springfield' } },
    'form:key': popupKey, 'form:list': JSON.stringify(popupList('form')) },
  }, { tabs: [{ id: 99, url: 'chrome-extension://other/popup.html' }], bw: {
    saveCipher: async (_s, _k, item, v) => (saves.push(v), { id: `new-${saves.length}`, type: v.type }),
    decryptVault: async (sync) => sync.ciphers.map((c) => ({ id: c.id, type: c.type, name: 'x', uris: [] })) } });
  await formSave.api.start();
  assert.match(textOf(formSave.app), /Visa •••• 1111 · 03\/29/);
  assert.match(textOf(formSave.app), /1 Main St/);
  const [cardBox, codeBox, idBox] = checks(formSave.app);
  assert.deepEqual([cardBox.checked, codeBox.checked, idBox.checked], [true, false, true], 'card and address ticked, security code not');
  await findText(formSave.app, 'Save').onclick();
  for (let i = 0; i < 50 && saves.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(saves.length, 2);
  assert.equal(saves[0].type, 3);
  assert.equal(saves[0].card.code, '', 'the security code is left out unless ticked');
  assert.equal(saves[0].name, 'Visa 1111');
  assert.equal(saves[1].type, 4);
  assert.equal(saves[1].name, 'Ann Lee');
}

{ // Ward: Settings switches save to local storage; the never-offer list can be edited
  const sp = makePopup('', { local: { accounts: [popupAccount('set')], neverSave: ['a.example', 'b.example'] },
    session: { 'set:key': popupKey, 'set:list': JSON.stringify(popupList('set')) } });
  await sp.api.start();
  sp.api.settingsView();
  const find = (pred) => (function walk(n) { return pred(n) ? n : (n?.children || []).reduce((f, c) => f || walk(c), null); })(sp.app);
  const box = (text) => find((n) => n?.tagName === 'LABEL' && textOf(n).includes(text))?.children.find((c) => c.tagName === 'INPUT');
  const [logins, forms] = [box('Offer to save new and changed logins'), box('Offer to save cards and addresses')];
  assert.deepEqual([logins.checked, forms.checked], [true, true], 'both offers are on by default');
  const autofill = ['Show Ward\'s menu on sign-in fields', 'Show Ward\'s menu on card and address fields', 'Show the number of logins on the toolbar icon',
    'Show Ward in the right-click menu', 'Copy the one-time code when filling a login'].map(box);
  assert.ok(autofill.every((b) => b?.checked === true), 'Settings > Autofill: every switch is on by default');
  autofill[0].checked = false;
  await autofill[0].listeners.change();
  assert.equal((await sp.local.get('menuLogins')).menuLogins, false);
  // Block the popup's page (example.com, makePopup's tab)
  const block = find((n) => n?.tagName === 'BUTTON' && n.textContent === 'Block example.com');
  await block.onclick();
  assert.deepEqual([...(await sp.local.get('blockedSites')).blockedSites], ['example.com'], 'Block adds the page\'s host');
  assert.match(textOf(sp.app), /example\.com/);
  await find((n) => n?.title === 'Show Ward\'s menu and save offers on example.com again').onclick();
  assert.deepEqual([...(await sp.local.get('blockedSites')).blockedSites], [], 'and remove takes it off');
  forms.checked = false;
  await forms.listeners.change();
  assert.equal((await sp.local.get('offerForms')).offerForms, false);
  logins.checked = false;
  await logins.listeners.change();
  assert.equal((await sp.local.get('offerLogins')).offerLogins, false);
  assert.match(textOf(sp.app), /a\.example/);
  const removeA = (function find(n) { return n?.title === 'Offer to save on a.example again' ? n : (n?.children || []).reduce((f, c) => f || find(c), null); })(sp.app);
  await removeA.onclick();
  assert.deepEqual((await sp.local.get('neverSave')).neverSave, ['b.example']);
}

const framedSave = makePopup('#save=framed', {
  session: { 'save:framed': { ...saveBase, expires: Date.now() + 10_000 } },
}, { framed: true });
await framedSave.api.start();
assert.equal(framedSave.closed, true, 'a web frame cannot render the save confirmation');
assert.equal(framedSave.parentMessages.length, 0);

// Logging in to a vault that is already added (master password changed elsewhere) updates it in place.
const loginCalls = [];
const reloginPopup = makePopup('', { local: { accounts: [{ ...popupAccount('acct', 'Vault'), protectedKey: 'old-pk' }], deviceId: 'dev' } }, { bw: {
  loginKeys: async () => ({ kdf: { kdf: 0, kdfIterations: 1 }, hash: 'hash', key: new Uint8Array(64) }),
  loginWith: async (...args) => (loginCalls.push(args), { kdf: { kdf: 0, kdfIterations: 1 }, protectedKey: 'new-pk', userKey: new Uint8Array(64),
    tokens: { access: 't', refresh: 'r', expires: Date.now() + 3600e3 }, twoFactorToken: loginCalls.length === 1 ? 'remember-me' : undefined }),
  api: async () => ({ ciphers: [], profile: {}, domains: {} }), decryptVault: async () => [] } });
const relogin = async () => {
  reloginPopup.api.loginView();
  const form = formIn(reloginPopup.app);
  form.children[1].children[0].value = 'ACCT@example.com';
  form.children[2].children[0].value = 'new password';
  form.listeners.submit({ preventDefault() {} });
  for (let i = 0; i < 50 && !findById(reloginPopup.app, 'search'); i++) await new Promise((r) => setTimeout(r, 5));
};
await reloginPopup.api.start();
await relogin();
await relogin();
const [patched, ...added] = (await reloginPopup.local.get('accounts')).accounts;
assert.equal(added.length, 0, 'logging in to an added vault does not add it twice');
assert.deepEqual([patched.id, patched.label, patched.protectedKey, patched.twoFactorToken], ['acct', 'Vault', 'new-pk', 'remember-me']);
assert.equal(loginCalls[1][5], 'remember-me', 'the next login sends the remembered 2FA token');
assert.equal(reloginPopup.session.data.get('acct:key'), popupKey, 'the vault opens with the new key');

{ // Two-step login: the half-done login waits in session storage, a reopened popup resumes it, the code goes with
  // the chosen method, email asks the server to send the code, and success clears the pending login.
  const calls = [], sent = [];
  const twoStepBw = {
    loginKeys: async () => ({ kdf: { kdf: 0, kdfIterations: 1 }, hash: 'hash', key: new Uint8Array(64).fill(7) }),
    loginWith: async (...args) => {
      calls.push(args);
      if (!args[4]) throw Object.assign(new Error('Two-step login'), { need: '2fa', providers: [{ id: 0, data: null }, { id: 1, data: { Email: 'a***@example.com' } }] });
      if (args[4].value !== '123456') throw new Error('Invalid TOTP code');
      return { kdf: { kdf: 0, kdfIterations: 1 }, protectedKey: 'pk2', userKey: new Uint8Array(64), tokens: { access: 't', refresh: 'r', expires: Date.now() + 3600e3 } };
    },
    sendEmailCode: async (...args) => { sent.push(args); },
    api: async () => ({ ciphers: [], profile: {}, domains: {} }), decryptVault: async () => [],
  };
  const tp = makePopup('', { local: { deviceId: 'dev' } }, { bw: twoStepBw });
  await tp.api.start();
  const lf = formIn(tp.app);
  lf.children[0].children[0].value = 'https://vault.example.com';
  lf.children[1].children[0].value = 'a@example.com';
  lf.children[2].children[0].value = 'pw';
  lf.listeners.submit({ preventDefault() {} });
  for (let i = 0; i < 50 && !tp.session.data.get('twostep'); i++) await new Promise((r) => setTimeout(r, 5));
  const pending = tp.session.data.get('twostep');
  assert.equal(pending.provider, 0, 'the authenticator app comes before email');
  assert.equal(pending.hash, 'hash');
  assert.equal(pending.key, bw.b64(new Uint8Array(64).fill(7)), 'the derived key waits in session storage, not the password');
  assert.ok(!JSON.stringify(pending).includes('"pw"'), 'the master password itself is not kept');
  assert.match(textOf(tp.app), /Two-step login/);
  // the popup closes and reopens: it resumes on the second step
  const tp2 = makePopup('', { local: { deviceId: 'dev' }, session: { twostep: pending } }, { bw: twoStepBw });
  await tp2.api.start();
  assert.match(textOf(tp2.app), /authenticator app/);
  const cf = formIn(tp2.app);
  cf.children[1].children[0].value = '000000';
  cf.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.match(textOf(tp2.app), /Invalid TOTP code/, 'a wrong code stays on the step with the error');
  assert.ok(tp2.session.data.get('twostep'), 'and keeps the pending login');
  cf.children[1].children[0].value = '123456';
  cf.listeners.submit({ preventDefault() {} });
  for (let i = 0; i < 50 && !findById(tp2.app, 'search'); i++) await new Promise((r) => setTimeout(r, 5));
  const plain = (o) => JSON.parse(JSON.stringify(o, (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v))); // objects from the popup's realm
  assert.deepEqual(plain(calls.at(-1)[4]), { kind: '2fa', provider: 0, value: '123456' });
  assert.deepEqual(plain(calls.at(-1)[2]), plain({ kdf: { kdf: 0, kdfIterations: 1 }, hash: 'hash', key: new Uint8Array(64).fill(7) }), 'the stored keys are used');
  assert.equal(tp2.session.data.get('twostep'), undefined, 'success clears the pending login');
  const added = (await tp2.local.get('accounts')).accounts;
  assert.deepEqual([added.length, added[0].email, added[0].twoFactorProvider], [1, 'a@example.com', 0], 'the vault is added and remembers the method');
  // email: switching to it sends the code once
  const tp3 = makePopup('', { local: { deviceId: 'dev' }, session: { twostep: { ...pending, provider: 1 } } }, { bw: twoStepBw });
  await tp3.api.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(textOf(tp3.app), /a\*\*\*@example\.com/);
  assert.equal(sent.length, 1, 'the server is asked to email the code');
  assert.equal(tp3.session.data.get('twostep').emailSent, true);
  // expired: back to the login form
  const tp4 = makePopup('', { local: { deviceId: 'dev' }, session: { twostep: { ...pending, expires: Date.now() - 1 } } }, { bw: twoStepBw });
  await tp4.api.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(textOf(tp4.app), /timed out/);
  assert.equal(tp4.session.data.get('twostep'), undefined);
  console.log('two-step login (popup) ok');
}

// Re-prompt logins ask for the master password before the password is copied; a policy-hidden password has no copy button.
const buttonsOf = (node, text) => [...(node?.tagName === 'BUTTON' && node.textContent === text ? [node] : []), ...(node?.children || []).flatMap((c) => buttonsOf(c, text))];
const rpItems = [{ ...popupList('rp')[0], id: 'r', username: 'ruser', reprompt: true }, { ...popupList('rp')[0], id: 'v', username: 'vuser', viewPassword: false }];
const rpPopup = makePopup('', { local: { accounts: [{ ...popupAccount('rp'), lastSync: Date.now() }] }, session: { 'rp:key': popupKey, 'rp:list': JSON.stringify(rpItems) } },
  { bw: { unlock: async (pw) => new Uint8Array(64).fill(pw === 'right' ? 0 : 1) } });
await rpPopup.api.start();
const copied = [];
rpPopup.context.navigator.clipboard.writeText = async (t) => { copied.push(t); };
const byTitle = (node, prefix) => [...(node?.tagName === 'BUTTON' && String(node.title || '').startsWith(prefix) ? [node] : []), ...(node?.children || []).flatMap((c) => byTitle(c, prefix))];
// a row's buttons are built when it is hovered or selected (popup.js withActions): hover every row, as a user would
const hoverRows = (node) => { if (node?.listeners?.pointerenter) node.listeners.pointerenter(); for (const c of node?.children || []) hoverRows(c); };
hoverRows(rpPopup.app);
const passButtons = byTitle(rpPopup.app, 'Copy password');
assert.equal(passButtons.length, 1, 'viewPassword: false hides the copy button');
passButtons[0].onclick({ target: passButtons[0], stopPropagation() {} });
const rpForm = rpPopup.app.children[1];
for (const pw of ['wrong', 'right']) {
  rpForm.children[0].children[0].value = pw;
  rpForm.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(copied, pw === 'right' ? ['pass'] : [], `copies only after the right master password (${pw})`);
}
{ // Split-view detail pane must not decrypt/render a reprompt Secure Note or persist/restore reprompt edit drafts (#5)
  const textOf = (n) => (n?.textContent || '') + (n?.children || []).map(textOf).join('');
  let decrypts = 0;
  const rawNote = { id: 'sn', type: 2, reprompt: 1 };
  const fullNote = { id: 'sn', type: 2, name: 'Secret Note', reprompt: true, notes: 'top-secret-body', fields: [{ name: 'Hint', type: 0, value: 'secret-field' }], uris: [], raw: { edit: true, reprompt: 1, attachments: [{ id: 'f1', fileName: 'secret.pdf' }] } };
  const noteList = [{ id: 'sn', type: 2, name: 'Secret Note', reprompt: true, note: true, uris: [], a: 'rp' }];
  const snPop = makePopup('', {
    local: { accounts: [{ ...popupAccount('rp'), lastSync: Date.now() }], 'rp:profile': { privateKey: 'x', organizations: [] }, 'rp:c:sn': rawNote },
    session: { 'rp:key': popupKey, 'rp:list': JSON.stringify(noteList) },
  }, { bw: { unlock: async (pw) => new Uint8Array(64).fill(pw === 'right' ? 0 : 1), decryptVault: async () => (decrypts++, [fullNote]) } });
  snPop.context.chrome.tabs.getCurrent = async () => undefined;
  snPop.context.document.documentElement.classList = { add() {}, contains() { return false; } };
  await snPop.api.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(decrypts, 0, 'reprompt item in split-view does not decrypt before master password');
  assert.equal(textOf(snPop.app).includes('••••••••••'), true, 'reprompt Secure Note renders masked placeholder in split-view');
  assert.equal(textOf(snPop.app).includes('top-secret-body'), false, 'reprompt Secure Note body stays hidden');
  assert.equal(textOf(snPop.app).includes('secret-field'), false, 'reprompt text custom field stays hidden');
  const editBtn = byTitle(snPop.app, 'Edit · Secret Note')[0];
  assert.ok(editBtn, 'Edit button present for reprompt note');
  editBtn.onclick();
  const form = snPop.app.children.find((c) => c.tagName === 'FORM');
  form.children[0].children[0].value = 'right';
  form.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(!snPop.app.children.some((c) => textOf(c).includes('Wrong master password')), 'the right password opens the editor');
  // A draft of a reprompt item comes back only after the master password
  const draftPop = makePopup('', {
    local: { accounts: [{ ...popupAccount('rp'), lastSync: Date.now() }], 'rp:profile': { privateKey: 'x', organizations: [] }, 'rp:c:sn': rawNote },
    session: { 'rp:key': popupKey, 'rp:list': JSON.stringify(noteList), 'draft:popup': { view: 'edit', type: 2, item: { a: 'rp', id: 'sn' }, name: 'Secret Note', notes: 'leaked', at: Date.now() } },
  }, { bw: { unlock: async (pw) => new Uint8Array(64).fill(pw === 'right' ? 0 : 1), decryptVault: async () => [fullNote] } });
  const draftForm = () => draftPop.app.children.find((c) => c.tagName === 'FORM');
  const values = (n) => [n?.value, ...(n?.children || []).flatMap(values)];
  await draftPop.api.start();
  assert.ok(textOf(draftPop.app).includes('Master password for Secret Note'), 'a reprompt draft asks first');
  assert.ok(!values(draftPop.app).includes('leaked'), 'and shows nothing of it');
  draftForm().children[0].children[0].value = 'right';
  draftForm().listeners.submit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(values(draftPop.app).includes('leaked'), 'then the draft is back, nothing typed is lost');
}
{ // Ward UI (option E): selection, Fill only where it can work, one-click copy, clipboard clear for secrets only
  const listItems = [
    { id: 'gh', name: 'GitHub', username: 'ann', password: 'pw1', uris: ['https://example.com'], totp: 'JBSWY3DPEHPK3PXP', a: 'ui' },
    { id: 'gw', name: 'GitHub work', username: 'bre', password: 'pw2', uris: ['https://example.com'], a: 'ui' },
    { id: 'am', name: 'Amazon', username: 'amy', password: 'pw3', uris: ['https://amazon.com'], a: 'ui' },
    { id: 'vc', type: 3, name: 'Visa', uris: [], card: { number: '4111111111111111', code: '123', expMonth: '3', expYear: '2029' }, a: 'ui' },
  ];
  const up = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] }, session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems) } });
  await up.api.start();
  const copied = [];
  up.context.navigator.clipboard.writeText = async (t) => { copied.push(t); };
  const items = (node) => [...(node?.className === 'item' || String(node?.className).startsWith('item ') ? [node] : []), ...(node?.children || []).flatMap(items)];
  const rowsNow = () => items(up.app);
  const sel = () => rowsNow().filter((r) => r.classList.contains('sel')).map((r) => r.dataset.key);
  assert.deepEqual(sel(), ['ui:gh'], "this site's best match is selected when Ward opens");
  assert.equal(byTitle(up.app, 'Fill · GitHub').length, 1, 'the selected row has its buttons at once');
  assert.equal(byTitle(up.app, 'Copy username · Amazon').length, 0, 'other rows build theirs on first hover');
  const titled = (node, prefix) => (hoverRows(node), byTitle(node, prefix));
  assert.equal(titled(up.app, 'Fill · GitHub').length >= 1, true, 'site logins can be filled');
  assert.equal(titled(up.app, 'Fill · Amazon').length, 0, 'a login for another site has no Fill');
  assert.equal(titled(up.app, 'Fill · Visa').length, 1, 'a card can be filled on an https page');
  const amazon = rowsNow().find((r) => r.dataset.key === 'ui:am');
  amazon.listeners.click();
  assert.deepEqual(sel(), ['ui:am'], 'clicking a row only selects it');
  assert.equal(up.sent.length, 0, 'and fills nothing');
  const before = up.runtimeMessages.length;
  await titled(up.app, 'Copy username · Amazon')[0].onclick({ stopPropagation() {} });
  assert.deepEqual(copied, ['amy']);
  assert.equal(up.runtimeMessages.slice(before).some((m) => m.wardClipboardClear), false, 'a username is not cleared later');
  await titled(up.app, 'Copy password · Amazon')[0].onclick({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(copied, ['amy', 'pw3']);
  assert.equal(up.runtimeMessages.slice(before).some((m) => m.wardClipboardClear), true, 'a password is cleared 30 s later');
  await titled(up.app, 'Copy card number · Visa')[0].onclick({ stopPropagation() {} });
  assert.equal(copied.at(-1), '4111111111111111');
  { // the arming message goes with a username copy only, and the last search comes back for a minute on the same site
    const armed = up.runtimeMessages.slice(before).filter((m) => m.wardPasteArm);
    assert.deepEqual(armed.map((m) => m.wardPasteArm), ['ui:am'], 'copying a username asks background.js to copy the password at the next paste');
    assert.equal(armed[0].url, 'https://example.com/login', 'with the page it was copied on');
    { // Amazon isn't this page's login: the status offers to add the page to it, one tap
      const saves = [];
      const rawAm = { id: 'am', type: 1 }, plainAm = { id: 'am', type: 1, name: 'Amazon', username: 'amy', password: 'pw3', uris: ['https://amazon.com'], raw: { edit: true } };
      const ap = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }], 'ui:profile': { privateKey: 'x', organizations: [] }, 'ui:c:am': rawAm },
        session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems) } },
      { bw: { decryptVault: async () => [plainAm], saveCipher: async (_s, _k, item, v) => (saves.push(v), rawAm) } });
      await ap.api.start();
      ap.context.navigator.clipboard.writeText = async () => {};
      hoverRows(ap.app);
      await byTitle(ap.app, 'Copy username · Amazon')[0].onclick({ stopPropagation() {} });
      const line = findById(ap.app, 'status'), add = buttonsOf(line, 'Add example.com to this login')[0];
      assert.ok(add, 'a login that does not match the page offers to add it');
      add.onclick();
      for (let i = 0; i < 50 && !saves.length; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(JSON.stringify(saves[0]?.uris), JSON.stringify(['https://amazon.com', 'https://example.com']), "the page's origin is added to the login's URLs");
      for (let i = 0; i < 50 && !/^Added/.test(findById(ap.app, 'status').textContent); i++) await new Promise((r) => setTimeout(r, 5));
      assert.match(findById(ap.app, 'status').textContent, /^Added example.com to Amazon/);
      await byTitle(ap.app, 'Copy username · GitHub')[0].onclick({ stopPropagation() {} });
      assert.equal(buttonsOf(findById(ap.app, 'status'), 'Add example.com to this login').length, 0, 'a login that matches does not');
    }
    const typed = findById(up.app, 'search');
    typed.value = 'ama';
    typed.listeners.input();
    const saved = up.session.data.get('lastSearch');
    assert.deepEqual([saved.query, saved.kind, saved.host], ['ama', 0, 'example.com'], 'the search is remembered as it changes');
    const reopen = async (last) => {
      const p = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] }, session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems), ...(last && { lastSearch: last }) } });
      await p.api.start();
      return p;
    };
    const fresh = await reopen({ ...saved, at: Date.now() - 4 * 60e3 });
    assert.equal(findById(fresh.app, 'search').value, 'ama', 'under 5 minutes old: the search is back');
    assert.equal(findById(fresh.app, 'search').selected, true, 'with its text selected, so typing replaces it');
    const old = await reopen({ ...saved, at: Date.now() - 5 * 60e3 - 1000 });
    assert.equal(findById(old.app, 'search').value, '', '5 minutes later: the usual view');
    const other = await reopen({ ...saved, host: 'other.example' });
    assert.equal(findById(other.app, 'search').value, '', 'another site: the usual view');
    const cards = await reopen({ query: '', kind: 3, selectedKey: null, host: 'example.com', at: Date.now() });
    assert.deepEqual(items(cards.app).map((r) => r.dataset.key), ['ui:vc'], 'the type chip comes back too');

    // Open Add/Edit view survives closing and reopening the popup (even on another tab/site), and clears on Cancel.
    const inputs = (node) => (node?.tagName === 'INPUT' || node?.tagName === 'TEXTAREA' ? [node] : []).concat(...(node?.children || []).map(inputs));
    const addPop = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] }, session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems) } },
      { tabs: [{ id: 1, url: 'https://newsite.example/signup' }] });
    addPop.context.chrome.tabs.getCurrent = async () => undefined; // toolbar popup (no tab of its own)
    addPop.context.document.documentElement.classList = { add() {}, contains() { return false; } };
    await addPop.api.start();
    assert.ok(byTitle(addPop.app, 'Open in a new window')[0], 'toolbar popup vault bar has Open in a new window');
    const newBtn = byTitle(addPop.app, 'New item')[0];
    assert.ok(newBtn, 'toolbar has New item');
    newBtn.onclick();
    const form = addPop.app.children.find((c) => c.tagName === 'FORM');
    assert.ok(form, 'Add login form opened');
    const fInputs = inputs(form);
    fInputs[0].value = 'My New Site';
    fInputs[1].value = 'alice@example.com';
    fInputs[2].value = 's3cr3t!';
    fInputs[3].value = 'JBSWY3DPEHPK3PXP';
    form.listeners.input();
    const savedDraft = addPop.session.data.get('draft:popup');
    assert.equal(savedDraft?.view, 'edit', 'opening and typing in Add login saves a session draft');
    assert.equal(savedDraft?.name, 'My New Site');
    assert.equal(savedDraft?.username, 'alice@example.com');
    // Reopen on a different tab/host (user flipped to another tab to copy something): draft still restores
    const resumed = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] },
      session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems), 'draft:popup': savedDraft } },
      { tabs: [{ id: 2, url: 'https://mail.example/inbox' }] });
    await resumed.api.start();
    const rForm = resumed.app.children.find((c) => c.tagName === 'FORM');
    assert.ok(rForm, 'reopening Ward restores the open Add login form');
    const rInputs = inputs(rForm);
    assert.equal(rInputs[0].value, 'My New Site', 'draft name restored');
    assert.equal(rInputs[1].value, 'alice@example.com', 'draft username restored');
    assert.equal(rInputs[2].value, 's3cr3t!', 'draft password restored');
    assert.equal(rInputs[3].value, 'JBSWY3DPEHPK3PXP', 'draft totp restored');
    // Cancel clears the draft
    buttonsOf(rForm, 'Cancel')[0].onclick();
    assert.equal(resumed.session.data.get('draft:popup'), undefined, 'Cancel clears the draft');
    // Expired draft (>30 min) is ignored
    const expired = makePopup('', { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] },
      session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems), 'draft:popup': { ...savedDraft, at: Date.now() - 31 * 60e3 } } });
    await expired.api.start();
    assert.ok(findById(expired.app, 'search'), 'an expired draft falls back to the vault view');

    // Pop-out mini window (#popout=): button on toolbar popup and edit view; hands off site context & draft; no Fill or second pop-out inside.
    const popBtn = byTitle(addPop.app, 'Open in a new window')[0];
    assert.ok(popBtn, 'Add login in toolbar popup has Open in a new window');
    await popBtn.onclick();
    assert.equal(addPop.windowsCreated.length, 1, 'clicking Open in a new window creates a popup window');
    assert.match(addPop.windowsCreated[0].url, /^popup\.html#popout=/, 'opens #popout=<key>');
    assert.equal(addPop.closed, true, 'toolbar popup closes after popping out');
    const popKey = addPop.windowsCreated[0].url.split('=')[1];
    const popHandoff = addPop.session.data.get(`popout:${popKey}`);
    assert.equal(popHandoff?.host, 'newsite.example', 'popout hand-off carries the originating site');
    // Open the popped-out window with the hand-off and draft
    const mini = makePopup(`#popout=${popKey}`, { local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] },
      session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(listItems), [`popout:${popKey}`]: popHandoff, 'draft:popup': savedDraft } });
    await mini.api.start();
    assert.equal(mini.session.data.get(`popout:${popKey}`), undefined, 'popout hand-off is used once');
    assert.ok(mini.app.children.find((c) => c.tagName === 'FORM'), 'popout window restores the open Add login form');
    assert.equal(byTitle(mini.app, 'Open in a new window').length, 0, 'no nested Open in a new window button inside the mini window');
    // Cancel in the mini window returns to the vault view with no Fill button
    buttonsOf(mini.app.children.find((c) => c.tagName === 'FORM'), 'Cancel')[0].onclick();
    assert.ok(findById(mini.app, 'search'), 'Cancel in mini window returns to the vault view');
    assert.equal(byTitle(mini.app, 'Open in a new window').length, 0, 'mini window vault bar has no Open in a new window button');
    assert.equal(buttonsOf(mini.app, 'Fill').length, 0, 'mini window hides Fill (the active tab may be another site)');

    // 0.23.5: unlockTab hand-off in fallback unlock window and #touch=password; entered() loads equivalent domains before vaultView.
    const allyItems = [{ id: 'a1', type: 1, name: 'Ally', username: 'brandon', password: 'pw', uris: ['https://ally.example/'] }];
    const fallbackPop = makePopup('', {
      local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] },
      session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(allyItems),
        unlockTab: { id: 55, url: 'https://ally.example/login', windowId: 7, at: Date.now() } },
    }, { tabs: [{ id: 99, url: 'chrome-extension://id/popup.html' }] });
    await fallbackPop.api.start();
    assert.ok(buttonsOf(fallbackPop.app, 'Fill').length > 0, 'fallback unlock window adopts unlockTab and shows Fill');
    assert.equal(fallbackPop.session.data.get('unlockTab'), undefined, 'unlockTab is cleared once unlocked');

    const touchPwPop = makePopup('#touch=password', {
      local: { accounts: [{ ...popupAccount('ui'), lastSync: Date.now() }] },
      session: { 'ui:key': popupKey, 'ui:list': JSON.stringify(allyItems),
        unlockTab: { id: 55, url: 'https://ally.example/login', windowId: 7, at: Date.now() } },
    }, { tabs: [{ id: 99, url: 'chrome-extension://id/popup.html#touch=password' }] });
    await touchPwPop.api.start();
    assert.ok(buttonsOf(touchPwPop.app, 'Fill').length > 0, '#touch=password adopts unlockTab and shows Fill');

    // Unlocking from locked state awaits loadEquiv() so equivalent domains match immediately
    const equivKey = new Uint8Array(64).fill(7);
    const equivEnc = await bw.encrypt(JSON.stringify(allyItems.map((i) => ({ ...i, a: 'eq' }))), equivKey);
    const equivPop = makePopup('', {
      local: {
        accounts: [{ ...popupAccount('eq'), lastSync: Date.now(), protectedKey: 'enc' }],
        'eq:index4': equivEnc,
        'eq:eq': [['ally.example', 'ally-mobile.example']],
      },
      session: { unlockTab: { id: 55, url: 'https://ally-mobile.example/login', windowId: 7, at: Date.now() } },
    }, {
      tabs: [{ id: 99, url: 'chrome-extension://id/popup.html' }],
      bw: { unlock: async () => equivKey },
    });
    await equivPop.api.start();
    const findTag = (n, t) => (n?.tagName === t ? n : (n?.children || []).reduce((r, c) => r || findTag(c, t), null));
    const uForm = findTag(equivPop.app, 'FORM');
    assert.ok(uForm, 'locked popup shows unlock form');
    inputs(uForm)[0].value = 'master-pw';
    await uForm.listeners.submit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(buttonsOf(equivPop.app, 'Fill').length > 0, 'entered() awaits loadEquiv() so equivalent domains match and Fill appears immediately');
    assert.equal(equivPop.session.data.get('unlockTab'), undefined, 'entered() clears unlockTab');

    // 0.25.0: a window opened from a page (unlockTab.page) closes once open when background.js took the page back; else it stays.
    for (const back of [true, false]) {
      const forPage = makePopup('', {
        local: { accounts: [{ ...popupAccount('eq'), lastSync: Date.now(), protectedKey: 'enc' }], 'eq:index4': equivEnc },
        session: { unlockTab: { id: 55, url: 'https://ally.example/login', windowId: 7, at: Date.now(), page: { frameId: 0, url: 'https://ally.example/login' } } },
      }, { tabs: [{ id: 99, url: 'chrome-extension://id/popup.html' }], bw: { unlock: async () => equivKey }, onRuntime: (m) => (m.wardReturn ? back && { back } : {}) });
      await forPage.api.start();
      const f = findTag(forPage.app, 'FORM');
      inputs(f)[0].value = 'master-pw';
      await f.listeners.submit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(forPage.runtimeMessages.filter((m) => m.wardReturn?.id === 55).length, 1);
      assert.equal(forPage.closed, back);
      assert.equal(!!findById(forPage.app, 'search'), !back, 'the list shows only when Ward stays');
    }

    // 0.24.0: PIN unlock gate, 5-strike wipe, lockAll preserving session PIN, and local PIN 14-day expiry.
    const pinKey = new Uint8Array(64).fill(9);
    const pinEnc = await bw.encrypt(JSON.stringify(allyItems.map((i) => ({ ...i, a: 'p1' }))), pinKey);
    const fastSessionPin = await pin.createRecord('4242', [['p1', pinKey]], { persist: false, kdfOpts: { iterations: 100_000 } });
    const oldPwAt = Date.now() - 20 * 864e5;
    const pinPop = makePopup('', {
      local: { accounts: [{ ...popupAccount('p1'), lastSync: Date.now(), protectedKey: 'enc' }], 'p1:index4': pinEnc, passwordAt: oldPwAt },
      session: { pinUnlock: fastSessionPin, pinFails: 2, unlockTab: { id: 55, url: 'https://ally.example/login', windowId: 7, at: Date.now() } },
    }, { tabs: [{ id: 99, url: 'chrome-extension://id/popup.html' }] });
    await pinPop.api.start();
    const pForm = findTag(pinPop.app, 'FORM');
    assert.ok(pForm && textOf(pForm).includes('PIN'), 'locked popup with PIN shows PIN form first');
    assert.ok(buttonsOf(pinPop.app, 'Use master password').length > 0, 'Use master password toggle is shown');
    // Wrong PIN increments pinFails and shows attempts left
    inputs(pForm)[0].value = '0000';
    await pForm.listeners.submit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pinPop.session.data.get('pinFails'), 3, 'wrong PIN increments pinFails');
    assert.ok(textOf(pinPop.app).includes('2 attempts left'), 'shows remaining attempts');
    // Correct PIN unlocks vault, resets pinFails, does NOT reset passwordAt, and renders vaultView with Fill
    inputs(pForm)[0].value = '4242';
    await pForm.listeners.submit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pinPop.session.data.get('p1:key'), bw.b64(pinKey), 'PIN unlock publishes vault key to session');
    assert.equal(pinPop.session.data.get('pinFails'), undefined, 'successful PIN unlock resets pinFails');
    assert.equal(pinPop.local.data.get('passwordAt'), oldPwAt, 'PIN unlock never resets passwordAt');
    assert.ok(buttonsOf(pinPop.app, 'Fill').length > 0, 'PIN unlock runs entered() and shows Fill');
    // lockAll preserves session pinUnlock while clearing vault key and drafts
    await pinPop.session.set({ 'draft:popup': { view: 'edit', at: Date.now() } });
    await pinPop.api.lockAll();
    assert.equal(pinPop.session.data.get('p1:key'), undefined, 'lockAll clears vault key');
    assert.equal(pinPop.session.data.get('draft:popup'), undefined, 'lockAll clears drafts');
    assert.ok(pinPop.session.data.get('pinUnlock'), 'lockAll preserves session pinUnlock');
    // 5-strike wipe falls back to master password form
    const wipePop = makePopup('', {
      local: { accounts: [{ ...popupAccount('p1'), lastSync: Date.now(), protectedKey: 'enc' }], 'p1:index4': pinEnc },
      session: { pinUnlock: fastSessionPin, pinFails: 4 },
    });
    await wipePop.api.start();
    const wForm = findTag(wipePop.app, 'FORM');
    inputs(wForm)[0].value = 'wrong';
    await wForm.listeners.submit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wipePop.session.data.get('pinUnlock'), undefined, '5th wrong PIN wipes session pinUnlock');
    assert.equal(wipePop.session.data.get('pinFails'), undefined, '5th wrong PIN wipes pinFails');
    assert.ok(textOf(wipePop.app).includes('Master password'), 'falls back to master password form');
    assert.ok(textOf(wipePop.app).includes('Too many wrong PINs'), 'shows clear wipe message');
    // Local PIN past 14-day passwordAt falls back directly to master password form
    const expiredLocalPin = { ...fastSessionPin, persist: true };
    const expPop = makePopup('', {
      local: { accounts: [{ ...popupAccount('p1'), lastSync: Date.now(), protectedKey: 'enc' }], pinUnlock: expiredLocalPin, passwordAt: Date.now() - 15 * 864e5 },
    });
    await expPop.api.start();
    assert.ok(textOf(expPop.app).includes('Master password') && textOf(expPop.app).includes('every 14 days'), 'expired local PIN shows master password form');
    // Removing a locked vault wipes its offline queue even when queued was never loaded (#16)
    const rmPop = makePopup('', {
      local: { accounts: [{ ...popupAccount('q1'), lastSync: Date.now(), protectedKey: 'enc' }], 'q1:queue': [{ id: 'op1', enc: '2.iv|ct|mac' }] },
    });
    await rmPop.api.start();
    buttonsOf(rmPop.app, 'Vaults')[0].onclick();
    const rmBtn = buttonsOf(rmPop.app, 'Remove')[0];
    assert.ok(rmBtn, 'locked Vaults screen shows Remove button');
    rmBtn.onclick();
    await rmBtn.onclick();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(rmPop.local.data.get('q1:queue'), undefined, 'removing a locked vault wipes its offline queue');
  }
  // Settings: clearing off means no clear request
  up.api.settingsView();
  const boxes = (node) => (node?.tagName === 'INPUT' && node.type === 'checkbox' ? [node] : []).concat(...(node?.children || []).map(boxes));
  const clearBox = boxes(up.app)[11]; // after Autofill (6, with the one-time code on the next page and signing in after a fill), the two save offers, passkey autofill, copying the code on fill and the password after a username
  clearBox.checked = false;
  await clearBox.listeners.change();
  assert.equal((await up.local.get('clearClipboard')).clearClipboard, false);
  assert.ok(titled(up.app, 'Removes this vault').length === 1 || textOf(up.app).includes('Log out'), 'Settings has Log out');
}
console.log('popup storage, passkey, account, save-window, and move checks ok');

// Design system (docs/design/SYSTEM.md): the in-page UI copies the popup's colour tokens and avatar palette, since a
// page's shadow root can't load popup.css. Both copies must match, in dark and light.
{
  const css = await readFile(new URL('./popup.css', import.meta.url), 'utf8');
  const inpage = await readFile(new URL('./inpage.js', import.meta.url), 'utf8');
  const menuJs = await readFile(new URL('./menu.js', import.meta.url), 'utf8');
  const popupJs = await readFile(new URL('./popup.js', import.meta.url), 'utf8');
  const vars = (block) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
  const dark = vars(css.match(/:root \{([^}]*)\}/)[1]), light = { ...dark, ...vars(css.match(/:root\[data-theme="light"\] \{([^}]*)\}/)[1]) };
  const theme = inpage.match(/const THEME = `([\s\S]*?)`;/)[1];
  const pageDark = vars(theme.match(/\.box \{([^}]*)\}/)[1]), pageLight = { ...pageDark, ...vars(theme.match(/prefers-color-scheme: light\) \{ \.box \{([^}]*)\}/)[1]) };
  assert.ok(Object.keys(pageDark).length >= 7, 'inpage.js THEME tokens found');
  for (const k of Object.keys(pageDark)) {
    assert.equal(pageDark[k], dark[k], `inpage.js --${k} (dark) matches popup.css`);
    assert.equal(pageLight[k], light[k], `inpage.js --${k} (light) matches popup.css`);
  }
  const palette = (src) => src.match(/const PALETTE = (\[[^\]]*\])/)[1].replace(/'/g, '"');
  assert.deepEqual(JSON.parse(palette(menuJs)), JSON.parse(palette(popupJs)), 'menu.js avatar palette matches popup.js');
  const savebarJs = await readFile('./savebar.js', 'utf8');
  for (const [set, scheme] of [[dark, 'dark'], [light, 'light']]) assert.ok(savebarJs.includes(`--ok: ${set.ok};`), `savebar.js --ok (${scheme}) matches popup.css`);
  // pill.js (the passkey pill) is injected on its own, so it carries the same copy of the tokens, palette and icons
  const pillJs = await readFile(new URL('./pill.js', import.meta.url), 'utf8');
  assert.equal(pillJs.match(/const THEME = `([\s\S]*?)`;/)[1], theme, 'pill.js THEME matches inpage.js');
  // motion (0.23.0, SYSTEM.md "Motion"): 100-160 ms, transform and opacity only, none with reduced motion
  assert.match(theme, /\.box \{ animation: ward-in \.14s[^}]*\}\s*@keyframes ward-in \{ from \{ opacity: 0; transform: [^;]*; \} \}/, 'in-page boxes enter on opacity and transform');
  assert.match(theme, /prefers-reduced-motion: reduce\) \{ \.box \{ animation: none; \}/, 'in-page motion honours reduced motion');
  assert.match(css, /prefers-reduced-motion: reduce\) \{ \*, ::before, ::after \{ transition: none !important; animation: none !important; \} \}/, 'popup motion honours reduced motion');
  for (const [, props] of (css + theme).matchAll(/transition: ([^;]+);/g)) {
    for (const p of props.replace(/\([^)]*\)/g, '').split(',')) assert.match(p.trim(), /^((background-color|border-color|color|filter|box-shadow|transform|opacity) \.\d+s|none( !important)?$)/, `transitions animate paint-only properties: ${p}`);
  }
  for (const [file, src] of [['inpage.js', inpage], ['pill.js', pillJs], ['popup.js', popupJs]]) {
    assert.match(src, /prefers-reduced-motion: reduce/, `${file} skips its motion with reduced motion`);
    for (const [, kf] of src.matchAll(/\.animate\?*\.?\(\{ ([a-z]+):/g)) assert.ok(['opacity', 'transform'].includes(kf), `${file} animates ${kf}`);
  }
  assert.deepEqual(JSON.parse(palette(pillJs)), JSON.parse(palette(popupJs)), 'pill.js avatar palette matches popup.js');
  // a page can define any custom tag and read its closed root through ElementInternals.shadowRoot: the host is a plain div
  assert.match(pillJs, /host = document\.createElement\('div'\)/, 'the pill host is a built-in element, never a custom one');
  for (const [, name, d] of pillJs.matchAll(/(\w+): '(M[^']+)'/g)) {
    if (popupJs.includes(`  ${name}: '`)) assert.ok(popupJs.includes(`  ${name}: '${d}'`), `pill.js icon ${name} matches popup.js`);
  }
}
console.log('design tokens in step ok');
// page.js: the credential it hands the page takes the toJSON that @github/webauthn-json assigns (in strict mode).
{
  const listeners = [];
  const ctx = {
    btoa, atob, crypto, setTimeout, clearTimeout, DOMException,
    PublicKeyCredential: class { static async getClientCapabilities() { return { conditionalGet: true }; } },
    AuthenticatorAssertionResponse: class {}, AuthenticatorAttestationResponse: class {},
    navigator: { credentials: { create: async () => null, get: async () => null } },
    addEventListener: (_, f) => listeners.push(f), removeEventListener: () => {},
    postMessage: (m) => queueMicrotask(() => listeners.forEach((f) => f({ source: vm.runInContext('window', ctx), data: { bwliteRes: m.bwliteReq, result: {
      id: 'aWQ', rawId: 'aWQ', type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA', userHandle: null } } } }))),
  };
  ctx.window = ctx;
  vm.runInNewContext(await readFile('./page.js', 'utf8'), ctx);
  const cred = await ctx.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1]) } });
  assert.doesNotThrow(() => { 'use strict'; cred.toJSON = () => 'mine'; }, 'credential.toJSON is assignable');
  assert.equal(cred.toJSON(), 'mine');
  assert.equal(await ctx.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true, 'sites see a platform authenticator');
  assert.equal(JSON.stringify(await ctx.PublicKeyCredential.getClientCapabilities()), '{"conditionalGet":true,"userVerifyingPlatformAuthenticator":true}',
    'client capabilities keep the native fields and add the platform authenticator');
  console.log('page credential checks ok');
}
{ // page.js passkey autofill: Ward holds it and answers, or the browser gets it (no passkey, "device", no answer);
  // the page's AbortSignal ends it; cancelling the browser's prompt after "device" goes back to Ward.
  const listeners = new Set(), posted = [], native = [], timers = [];
  let ward = () => {}, nativeAnswer = async () => 'native';
  const ctx = {
    btoa, atob, crypto, clearTimeout, DOMException, AbortController,
    setTimeout: (f, ms) => (ms === 5e3 ? timers.push(f) : setTimeout(f, ms)),
    PublicKeyCredential: class {}, AuthenticatorAssertionResponse: class {}, AuthenticatorAttestationResponse: class {},
    navigator: { credentials: { create: async () => null, get: (o) => (native.push(o), nativeAnswer(o)) } },
    addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f),
    postMessage: (m) => (posted.push(m), queueMicrotask(() => ward(m))),
  };
  ctx.window = ctx;
  vm.runInNewContext(await readFile('./page.js', 'utf8'), ctx);
  const win = vm.runInContext('window', ctx);
  const say = (data) => [...listeners].forEach((f) => f({ source: win, data }));
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const get = (extra) => ctx.navigator.credentials.get({ mediation: 'conditional', publicKey: { challenge: new Uint8Array([1]) }, ...extra });
  const result = { id: 'aWQ', rawId: 'aWQ', type: 'public-key', clientExtensionResults: {},
    response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA', userHandle: null } };

  ward = (m) => m.bwliteReq && say({ bwliteRes: m.bwliteReq, fallback: true });
  assert.equal(await get(), 'native', 'no passkey in Ward: the browser takes it');
  assert.equal(native.at(-1).mediation, 'conditional');
  assert.equal(posted.at(-1).conditional, true, 'asked as passkey autofill');

  ward = (m) => m.bwliteReq && say({ bwliteRes: m.bwliteReq, hold: true });
  let p = get(), done = false;
  p.then(() => (done = true));
  await tick();
  assert.equal(done, false, 'held: pending until a pick');
  const n = native.length;
  say({ bwliteRes: posted.at(-1).bwliteReq, result });
  assert.equal((await p).id, 'aWQ', 'a pick in Ward\'s menu answers it');
  assert.equal(native.length, n, 'without the browser');

  p = get();
  await tick();
  nativeAnswer = async () => { throw new DOMException('cancelled', 'NotAllowedError'); };
  const first = posted.at(-1).bwliteReq;
  say({ bwliteRes: first, fallback: true, device: true });
  await tick();
  assert.equal(native.at(-1).mediation, 'optional', '"Use device or security key" opens the browser\'s prompt');
  assert.ok(posted.at(-1).bwliteReq && posted.at(-1).bwliteReq !== first, 'cancelling it goes back to Ward');
  nativeAnswer = async () => 'native';
  say({ bwliteRes: posted.at(-1).bwliteReq, result });
  assert.equal((await p).id, 'aWQ');

  const ac = new AbortController();
  p = get({ signal: ac.signal });
  await tick();
  const held = posted.at(-1).bwliteReq;
  ac.abort();
  await assert.rejects(p, (e) => e.name === 'AbortError', 'the page can abort it');
  assert.equal(posted.at(-1).wardCondEnd, held, 'and Ward drops it');
  say({ bwliteRes: held, result }); // a late pick changes nothing
  await assert.rejects(get({ signal: AbortSignal.abort() }), (e) => e.name === 'AbortError', 'an aborted signal fails at once');

  ward = () => {};
  p = get();
  await tick();
  const silent = posted.at(-1).bwliteReq;
  timers.at(-1)();
  assert.equal(await p, 'native', 'no answer from Ward: the browser takes it');
  assert.equal(posted.at(-1).wardCondEnd, silent, 'and Ward drops it');

  // WebAuthn PRF requests bypass Ward synchronously so the platform authenticator (Touch ID / Face ID) answers directly.
  const postedBeforePrf = posted.length;
  const nativeCreate = [];
  ctx.navigator.credentials.create = async () => 'wrong';
  const ctxPrf = {
    btoa, atob, crypto, clearTimeout, setTimeout, DOMException, AbortController,
    PublicKeyCredential: class {}, AuthenticatorAssertionResponse: class {}, AuthenticatorAttestationResponse: class {},
    navigator: { credentials: {
      create: (o) => (nativeCreate.push(o), Promise.resolve('native-create')),
      get: (o) => (native.push(o), Promise.resolve('native-get')),
    } },
    addEventListener: () => {}, removeEventListener: () => {},
    postMessage: (m) => posted.push(m),
  };
  ctxPrf.window = ctxPrf;
  vm.runInNewContext(await readFile('./page.js', 'utf8'), ctxPrf);
  assert.equal(await ctxPrf.navigator.credentials.create({ publicKey: { challenge: new Uint8Array([1]), extensions: { prf: { eval: { first: new Uint8Array([2]) } } } } }), 'native-create');
  assert.equal(await ctxPrf.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1]), extensions: { prf: { eval: { first: new Uint8Array([2]) } } } } }), 'native-get');
  assert.equal(posted.length, postedBeforePrf, 'PRF requests never message Ward');
  assert.equal(nativeCreate.length, 1);
  console.log('page passkey autofill checks ok');
}
const inpageSource = await readFile('./inpage.js', 'utf8'), menuSource = await readFile('./menu.js', 'utf8'), savebarSource = await readFile('./savebar.js', 'utf8');
{ // a click on a page with no password field and no single username-like field (Google's OAuth consent page) used to
  // throw in capture(): loginFields gave user = false and `false?.value.trim()` failed
  const on = {}, sent = [];
  class El { closest() { return null; } }
  const input = (name) => Object.assign(new HTMLInput(), { name, id: '', autocomplete: '', type: 'text', value: 'x' });
  class HTMLInput extends El { getBoundingClientRect() { return { width: 100, right: 100, bottom: 10 }; } }
  const button = Object.assign(new El(), { closest: (s) => (s.includes('button') ? button : null) });
  for (const inputs of [[], [input('q'), input('code')]]) {
    const ctx = {
      HTMLInputElement: HTMLInput, HTMLSelectElement: class {}, HTMLTextAreaElement: class {}, Node: El, performance, scrollX: 0, scrollY: 0,
      getComputedStyle: () => ({ visibility: 'visible' }), location: { protocol: 'https:' }, navigator: {}, addEventListener() {},
      document: { activeElement: null, querySelectorAll: () => inputs, addEventListener: (t, f) => (on[t] ||= []).push(f) },
      chrome: { runtime: { sendMessage: async (m) => (sent.push(m), null), onMessage: { addListener() {} } } },
    };
    ctx.globalThis = ctx;
    for (const k in on) delete on[k];
    vm.runInNewContext(inpageSource, ctx);
    for (const f of on.click) assert.doesNotThrow(() => f({ isTrusted: true, target: button }), 'a click on a page without login fields');
  }
  assert.ok(!sent.some((m) => m.bwliteSubmit), 'no login to offer when there is no username or password');
  // Ward reloaded or updated under an open page: the old copy loses chrome.runtime (or sendMessage throws).
  // A submit there used to throw "Cannot read properties of undefined (reading 'sendMessage')".
  const pw = Object.assign(input('password'), { type: 'password', value: 'typed' });
  for (const cutOff of [(c) => (c.chrome.runtime = undefined), (c) => (c.chrome.runtime = { get id() { throw new Error('Extension context invalidated.'); } })]) {
    const ctx = {
      HTMLInputElement: HTMLInput, HTMLSelectElement: class {}, HTMLTextAreaElement: class {}, Node: El, performance, scrollX: 0, scrollY: 0,
      getComputedStyle: () => ({ visibility: 'visible' }), location: { protocol: 'https:' }, navigator: {}, addEventListener() {},
      document: { activeElement: null, querySelectorAll: () => [input('user'), pw], addEventListener: (t, f) => (on[t] ||= []).push(f) },
      chrome: { runtime: { id: 'x', sendMessage: async (m) => (sent.push(m), null), onMessage: { addListener() {} } } },
    };
    ctx.globalThis = ctx;
    for (const k in on) delete on[k];
    vm.runInNewContext(inpageSource, ctx);
    cutOff(ctx);
    for (const f of [...on.click, ...on.submit]) assert.doesNotThrow(() => f({ isTrusted: true, target: button }), 'no error once Ward is cut off');
  }
}
{ // Shadow DOM inputs (e.g. web components like <adc-text-input> on aa.com): login fill, document order, closed
  // custom-element roots, two-step host hints, save capture via composedPath, and formfill.js card/address fill.
  const on = {}, sent = [];
  class Ev { constructor(type, opts = {}) { this.type = type; this.bubbles = !!opts.bubbles; this.composed = !!opts.composed; } }
  class El {
    constructor(tag = 'DIV', attrs = {}) { this.tagName = tag; this.id = attrs.id || ''; this._attrs = attrs; this._root = null; this._form = null; }
    getAttribute(k) { return this._attrs[k] ?? null; }
    getRootNode() { return this._root || doc; }
    closest(s) { return s === 'form' ? this._form : s.includes('button') && this.tagName === 'BUTTON' ? this : null; }
  }
  class HTMLInput extends El {
    constructor(opts = {}) {
      super('INPUT', opts.attrs || {});
      Object.assign(this, { name: '', autocomplete: '', type: 'text', placeholder: '', disabled: false, readOnly: false, tabIndex: 0, labels: [], _v: '', events: [] }, opts);
    }
    get value() { return this._v; }
    set value(v) { this._v = v; }
    focus() { focused = this; }
    blur() {}
    dispatchEvent(e) { this.events.push(e); }
    getBoundingClientRect() { return { width: 200, height: 40, right: 220, bottom: 80 }; }
  }
  class HTMLSelect extends El {}
  class HTMLTextArea extends El {}
  const makeRoot = (host, kids) => {
    const r = { host, activeElement: null, querySelectorAll: () => kids, getElementById: () => null };
    for (const k of kids) k._root = r;
    return r;
  };
  let focused = null, doc;
  const uHost = new El('ADC-TEXT-INPUT', { id: 'username', name: 'username', 'label-text': 'Username' });
  const uIn = new HTMLInput({ name: 'username', id: 'adc-1', autocomplete: 'off' });
  uHost.shadowRoot = makeRoot(uHost, [uIn]);
  const pHost = new El('ADC-TEXT-INPUT', { id: 'password', name: 'password', 'label-text': 'Password' });
  const pIn = new HTMLInput({ name: 'password', id: 'adc-2', type: 'password', autocomplete: 'off' });
  pHost.shadowRoot = makeRoot(pHost, [pIn]);
  const btnHost = new El('ADC-BUTTON');
  const btnIn = new El('BUTTON');
  btnHost.shadowRoot = makeRoot(btnHost, [btnIn]);
  const closedHost = new El('CLOSED-INPUT', { name: 'pw' });
  const closedIn = new HTMLInput({ type: 'password' });
  const closedRoot = makeRoot(closedHost, [closedIn]);
  doc = { activeElement: uHost, querySelectorAll: () => [uHost, pHost, btnHost], addEventListener: (t, f) => (on[t] ||= []).push(f), getElementById: () => null };
  uHost.shadowRoot.activeElement = uIn;
  const ctx = {
    HTMLElement: El, HTMLInputElement: HTMLInput, HTMLSelectElement: HTMLSelect, HTMLTextAreaElement: HTMLTextArea,
    Node: El, Event: Ev, performance, scrollX: 0, scrollY: 0,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }), location: { protocol: 'https:' }, navigator: { userActivation: { isActive: true } },
    addEventListener() {}, document: doc,
    chrome: {
      dom: { openOrClosedShadowRoot: (el) => (el === closedHost ? closedRoot : null) },
      runtime: { id: 'x', sendMessage: async (m) => (sent.push(m), null), onMessage: { addListener() {} } },
    },
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(inpageSource, ctx);
  assert.equal(ctx.bwliteFill('alice', 's3cret', null, null), true, 'bwliteFill finds and fills open shadow DOM inputs');
  assert.deepEqual([uIn.value, pIn.value], ['alice', 's3cret']);
  assert.equal(uIn.events.find((e) => e.type === 'input')?.composed, true, 'input event is composed so shadow hosts see it');
  assert.equal(ctx.wardPage.deepActive(), uIn, 'deepActive walks into shadowRoot.activeElement');

  // Save capture: trusted input + shadow button click via composedPath()
  uIn.value = 'bob'; pIn.value = 'new-pw';
  for (const f of on.input) f({ isTrusted: true, target: pHost, composedPath: () => [pIn, pHost] });
  for (const f of on.click) f({ isTrusted: true, target: btnHost, composedPath: () => [btnIn, btnHost] });
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), { bwliteSubmit: { username: 'bob', password: 'new-pw' } }, 'shadow DOM submit captures typed password');

  // Mixed order (shadow username BEFORE light password) + closed custom-element shadow root
  const mixedUHost = new El('X-USER'), mixedU = new HTMLInput({ id: 'x1' });
  mixedUHost.shadowRoot = makeRoot(mixedUHost, [mixedU]);
  doc.querySelectorAll = () => [mixedUHost, closedHost];
  doc.activeElement = null;
  assert.equal(ctx.bwliteFill('carol', 'closed-pw', null, null), true, 'fills shadow username + closed custom-element password in order');
  assert.deepEqual([mixedU.value, closedIn.value], ['carol', 'closed-pw']);

  // Two-step login with username hint only on the shadow host
  const stepHost = new El('X-FIELD', { 'label-text': 'Username' }), stepIn = new HTMLInput({ id: 'f0' });
  stepHost.shadowRoot = makeRoot(stepHost, [stepIn]);
  const otherIn = new HTMLInput({ id: 'search' });
  doc.querySelectorAll = () => [stepHost, otherIn];
  assert.equal(ctx.wardPage.loginFields(false).user, stepIn, 'two-step username uses shadow host hints');

  // formfill.js inside shadow DOM: wardFieldKind, wardFillForm and wardReadForm
  const fnHost = new El('ADC-TEXT-INPUT', { id: 'firstName', 'label-text': 'First name' }), fnIn = new HTMLInput({ id: 'a1' });
  fnHost.shadowRoot = makeRoot(fnHost, [fnIn]);
  const zipHost = new El('ADC-TEXT-INPUT', { id: 'postal', autocomplete: 'postal-code' }), zipIn = new HTMLInput({ id: 'a2', autocomplete: 'off' });
  zipHost.shadowRoot = makeRoot(zipHost, [zipIn]);
  doc.querySelectorAll = () => [fnHost, zipHost];
  doc.activeElement = fnHost;
  fnHost.shadowRoot.activeElement = fnIn;
  vm.runInNewContext(await readFile('./formfill.js', 'utf8'), ctx);
  assert.equal(ctx.wardFieldKind(), 'identity', 'wardFieldKind inspects deepActive inside shadow DOM');
  assert.equal(ctx.wardFillForm('identity', { firstName: 'Ann', postalCode: '78701' }), 2, 'wardFillForm fills shadow DOM address fields');
  assert.deepEqual([fnIn.value, zipIn.value], ['Ann', '78701']);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.wardReadForm('identity', false))), { firstName: 'Ann', postalCode: '78701' }, 'wardReadForm reads shadow DOM fields');

  // 0.25.5: a vague "name" is personal only when tagged, or beside a field that is surely about a person
  const kindOf = (...fields) => {
    const els = fields.map((f) => new HTMLInput({ ...f, attrs: f }));
    doc.querySelectorAll = () => els; doc.activeElement = els[0];
    return ctx.wardFieldKind();
  };
  const profile = { id: 'p1', 'aria-label': 'Profile name' };
  assert.equal(kindOf(profile), null, 'a lone "Profile name" gets no identity menu');
  assert.equal(kindOf(profile, { id: 'q', placeholder: 'Find a model' }), null);
  assert.equal(kindOf({ name: 'name' }, { name: 'region' }), null, 'two vague fields do not vouch for each other');
  assert.equal(kindOf({ name: 'name' }, { name: 'email' }), 'identity', 'a contact form still gets it');
  assert.equal(kindOf({ name: 'state' }, { name: 'zip' }), 'identity');
  assert.equal(kindOf({ name: 'x', autocomplete: 'name' }), 'identity', 'the site says it is your name');
  assert.equal(kindOf({ name: 'fullName' }), 'identity');
  assert.equal(kindOf({ name: 'email' }), 'identity');
}
assert.equal(savebarSource.includes('popup.html#save='), false, 'the page bar cannot frame the extension popup');
assert.equal(savebarSource.includes('attachShadow({ mode: \'closed\' })'), true, 'the save token stays in a closed extension bar');
// 0.23.1: the save bar (savebar.js) and the sign-in rules (signin.js) load only when used, not on every page
assert.ok(!/bwliteBar|SIGN_IN/.test(inpageSource + menuSource), 'no save bar or sign-in rules in the per-page scripts');
assert.equal(menuSource.includes('attachShadow({ mode: \'closed\' })'), true, 'usernames in the menu stay in a closed shadow root');
// a page can define any custom tag and read its closed root through ElementInternals.shadowRoot: the hosts are plain divs
assert.match(menuSource, /menu = document\.createElement\('div'\)/, 'the menu host is a built-in element, never a custom one');
assert.match(savebarSource, /bar = document\.createElement\('div'\)/, 'the save bar host is a built-in element, never a custom one');
assert.ok(!/createElement\('(bwlite|ward)-/.test(menuSource + inpageSource + savebarSource), 'no custom-element hosts in the page scripts');
assert.ok(!/bwliteMenu|wardFormMenu|bwlite-menu/.test(inpageSource), 'the menu lives in menu.js only, so a page with it turned off runs none of it');
assert.ok(!(manifestJson.content_scripts || []).some((c) => c.js.includes('inpage.js') || c.js.includes('menu.js')), 'inpage.js and menu.js are registered from Settings, not the manifest');
assert.match(menuSource, /async \(verdict\) => \{[^\n]*\n[^\n]*\n\s*if \(verdict === 'wait'\) return;\s*if \(verdict !== 'ok'\) return closeMenu\(\);/, 'a menu pick fills only when it is genuine');
assert.match(menuSource, /\?\.\(genuine\(e\)\)/, 'a click is judged by genuine()');
// keyboard-first menu: only real keys in the menu's own field, Enter under the same checks as a click (at the row's middle)
assert.match(menuSource, /if \(!menu \|\| !e\.isTrusted \|\| realTarget\(e\) !== menuFor/, 'menu keys: trusted, in the menu\'s field only');
assert.match(menuSource, /verdict = genuine\(e, r\.left \+ r\.width \/ 2, r\.top \+ r\.height \/ 2\);\s*if \(verdict !== 'ok'\) return/, 'Enter picks only a visible, uncovered row');
assert.ok(!/\.focus\(\)/.test(menuSource.replace(/\/\/.*/g, '')), 'the menu never takes focus from the page field');
assert.match(menuSource, /realTarget\(e\) === menuFor && highlight\(-1\)/, 'typing drops the highlight so Enter submits the page');
assert.match(menuSource, /menuGuard\.observe\(menu, \{ attributes: true \}\)/, 'the page cannot move or restyle the menu');
assert.match(inpageSource, /typed\.get\(i\) === i\.value/, 'only typed passwords are offered for saving');
assert.match(menuSource, /const genuine = \(e, x = e\.clientX, y = e\.clientY\) => \{\s*if \(!e\.isTrusted[^\n]*\n[\s\S]*?elementFromPoint/, 'genuine: trusted click on the menu itself');
assert.match(menuSource, /trackVisibility: true/, 'genuine: IntersectionObserver v2 occlusion check');
assert.match(menuSource, /!userFocused\(f\)\) return maybeHint\(f\);/, 'the list opens only after real user focus; the page\'s own focus gets the hint at most');
assert.match(menuSource, /showMenu\(f, \[\{ hint: [^\n]*\}\]\);/, 'the hint carries no login: no name, no username, no key to fill');
assert.match(inpageSource, /userActivation && !navigator\.userActivation\.isActive\) return;/, 'save capture needs user activation');

{ // 0.23.5: menu.js closes on window blur and reopens with real logins on wardUnlocked + focus (preserving M1)
  const docOn = {}, winOn = {}, msgOn = [];
  let hasFocus = true, activeEl = null, menuReply = [{ k: 'locked', locked: true }];
  class Node {}
  class El extends Node {
    constructor(tag = 'div') {
      super(); this.tagName = tag.toUpperCase(); this.dataset = {}; this.style = {}; this.children = [];
      const cls = new Set();
      this.classList = { toggle: (c, f) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
    }
    append(...xs) { this.children.push(...xs); }
    appendChild(x) { this.children.push(x); return x; }
    setAttribute() {}
    addEventListener() {}
    remove() { this._removed = true; }
    get firstChild() { return this.children[0]; }
    getBoundingClientRect() { return { left: 10, top: 20, width: 200, height: 30, bottom: 50 }; }
    attachShadow() { const r = new El('shadow'); r.elementFromPoint = () => null; this._shadow = r; return r; }
  }
  class HTMLInput extends El { constructor() { super('input'); this.type = 'text'; this.value = ''; this.labels = []; this.autocomplete = ''; } }
  const field = new HTMLInput(), pw = Object.assign(new HTMLInput(), { type: 'password' });
  const docEl = new El('html');
  let fadeCount = 0;
  const ctx = {
    Node, HTMLInputElement: HTMLInput, HTMLTextAreaElement: class extends El {}, performance, setTimeout,
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    IntersectionObserverEntry: { prototype: {} },
    getComputedStyle: () => ({ opacity: '1', visibility: 'visible', filter: 'none', clipPath: 'none', mixBlendMode: 'normal', transform: 'none' }),
    location: { protocol: 'https:' }, innerHeight: 800,
    addEventListener: (t, f) => (winOn[t] ||= []).push(f),
    document: {
      documentElement: docEl, hasFocus: () => hasFocus,
      createElement: (t) => new El(t), createElementNS: (_ns, t) => new El(t),
      addEventListener: (t, f) => (docOn[t] ||= []).push(f),
    },
    chrome: { runtime: { onMessage: { addListener: (f) => msgOn.push(f) } } },
    wardPage: {
      ask: async (m) => (m.bwliteMenu ? menuReply : null),
      loginFields: () => ({ user: field, pw }),
      THEME: '', filling: () => false, deepActive: () => activeEl, deepClosest: () => null,
      realTarget: (e) => e.target, hostHints: () => '',
      fadeOut: (el) => { if (el) { fadeCount++; docEl.children = docEl.children.filter((c) => c !== el); } },
    },
  };
  ctx.globalThis = ctx; ctx.window = ctx; ctx.top = ctx;
  vm.runInNewContext(menuSource, ctx);
  const fire = (map, t, e = {}) => (map[t] || []).forEach((f) => f(e));
  const wait = () => new Promise((r) => setTimeout(r, 10));
  let answer; // what the page tells background.js returnToPage: what the locked row was for
  const unlockedMsg = () => { answer = undefined; msgOn.forEach((f) => f({ wardUnlocked: true }, {}, (a) => { answer = a; })); };

  // 1. Untrusted/script focus never opens menu or sets lockedFor; wardUnlocked does not open menu
  activeEl = field;
  fire(docOn, 'focusin', { target: field });
  await wait();
  assert.equal(docEl.children.length, 0, 'script focus does not open menu');
  menuReply = [{ k: 'a:1', name: 'Ally', username: 'u' }];
  unlockedMsg();
  assert.equal(answer, undefined, 'no answer from a page whose menu showed no locked row');
  await wait();
  assert.equal(docEl.children.length, 0, 'wardUnlocked never opens menu on a field that was not user-focused');
  for (let n = 0; !docEl.children.length && n < 100; n++) await wait(); // the field held still: the hint
  assert.equal(docEl.children.length, 1, 'script focus gets the hint');
  fire(docOn, 'keydown', { key: 'Escape' });
  assert.equal(docEl.children.length, 0, 'Esc closes the hint');

  // 2. User clicks field while locked -> locked menu opens -> window blur closes it -> wardUnlocked + focus reopens with real logins
  menuReply = [{ k: 'locked', locked: true }];
  fire(docOn, 'pointerdown', { isTrusted: true, target: field, composedPath: () => [field] });
  fire(docOn, 'focusin', { target: field });
  await wait();
  assert.equal(docEl.children.length, 1, 'user focus opens locked menu');
  hasFocus = false;
  fire(docOn, 'focusout', { target: field }); // as Chromium does when another window takes the focus: the field is still the active one
  fire(winOn, 'blur');
  assert.equal(docEl.children.length, 0, 'window blur closes locked menu');
  menuReply = [{ k: 'a:1', name: 'Ally', username: 'u' }];
  unlockedMsg();
  assert.deepEqual([...answer], ['logins', undefined], 'the page answers what its locked row was for');
  await wait();
  assert.equal(docEl.children.length, 0, 'does not reopen while page lacks focus');
  hasFocus = true;
  fire(winOn, 'focus');
  await wait();
  assert.equal(docEl.children.length, 1, 'reopens with real logins when returning to the focused field after unlock');

  // 3. Does not reopen if field value changed (e.g., filled from popup) or after focusout
  fire(winOn, 'blur');
  menuReply = [{ k: 'locked', locked: true }];
  fire(docOn, 'pointerdown', { isTrusted: true, target: field, composedPath: () => [field] });
  fire(docOn, 'click', { isTrusted: true, target: field });
  await wait();
  assert.equal(docEl.children.length, 1);
  fire(winOn, 'blur');
  field.value = 'already-filled';
  menuReply = [{ k: 'a:1', name: 'Ally', username: 'u' }];
  unlockedMsg();
  await wait();
  assert.equal(docEl.children.length, 0, 'does not reopen over a field whose value already changed');
  assert.equal(answer, undefined, 'and says so, so the unlock window stays');

  field.value = '';
  menuReply = [{ k: 'locked', locked: true }];
  fire(docOn, 'pointerdown', { isTrusted: true, target: field, composedPath: () => [field] });
  fire(docOn, 'click', { isTrusted: true, target: field });
  await wait();
  assert.equal(docEl.children.length, 1);
  fire(docOn, 'focusout', { target: field });
  activeEl = field;
  menuReply = [{ k: 'a:1', name: 'Ally', username: 'u' }];
  unlockedMsg();
  await wait();
  assert.equal(docEl.children.length, 0, 'focusout clears lockedFor so wardUnlocked does not reopen');
}

{ // Generator: sets, lengths, uniform picks, passphrases from the EFF list, usernames
  const eff = (await readFile(new URL('./vendor/eff_large_wordlist.txt', import.meta.url), 'utf8')).trim().split('\n').map((l) => l.split('\t')[1]);
  assert.deepEqual(gen.words(), eff, 'eff_large_wordlist.js is generated from the .txt (vendor/wordlist.sh)');
  assert.equal(new Set(gen.words()).size, 7776);
  for (let i = 0; i < 200; i++) {
    const p = gen.password({ length: 12 });
    assert.equal(p.length, 12);
    for (const re of [/[A-Z]/, /[a-z]/, /[0-9]/, /[!@#$%^&*_-]/]) assert.match(p, re, 'one of each set');
    assert.doesNotMatch(p, /[IlO01o]/, 'ambiguous characters avoided by default');
  }
  assert.match(gen.password({ length: 8, upper: false, lower: false, symbols: false }), /^[2-9]{8}$/);
  assert.match(gen.password({ upper: false, lower: false, digits: false, symbols: false }), /^[a-km-np-z]{20}$/, 'nothing chosen: lowercase');
  assert.equal(gen.password({ length: 3 }).length, 8, 'length is clamped');
  assert.equal(gen.password({ length: 9999 }).length, 128);
  assert.match(gen.password({ avoidAmbiguous: false, length: 128, upper: false, digits: false, symbols: false }), /^[a-z]{128}$/);
  const words = gen.passphrase({ words: 6, separator: ' ', capitalize: true, number: true }).split(' ');
  assert.equal(words.length, 6);
  assert.equal(words.filter((w) => /\d$/.test(w)).length, 1, 'one word carries the number');
  for (const w of words) assert.ok(gen.words().includes(w.replace(/\d$/, '').toLowerCase()) && /^[A-Z]/.test(w));
  assert.equal(gen.bits({ type: 'passphrase', words: 5 }), 64);
  assert.equal(gen.bits({ length: 20 }), 120, '20 characters from 66 (look-alikes removed)');
  assert.match(gen.username({ type: 'username', userType: 'plus', email: 'ann+old@example.com' }), /^ann\+[a-z-]+\d{4}@example\.com$/);
  assert.match(gen.username({ userType: 'catchall', domain: '@mail.example.org' }), /^[a-z-]+\d{4}@mail\.example\.org$/);
  assert.throws(() => gen.username({ userType: 'catchall', domain: 'nope' }), /catch-all domain/);
  assert.throws(() => gen.username({ userType: 'plus', email: '' }), /email/);
  assert.match(gen.generate({ type: 'username', capitalize: true }), /^[A-Z][a-z-]+$/);
  assert.deepEqual(gen.normalize({ type: 'evil', length: 'x', separator: 'abcdef' }).type, 'password');
  // uniform: 60,000 picks over 6 values stay within 3% of 10,000 each (a modulo bias over 2^32 is far smaller;
  // this guards against a broken rejection loop)
  const counts = new Array(6).fill(0);
  for (let i = 0; i < 60000; i++) counts[gen.randomInt(6)]++;
  for (const c of counts) assert.ok(Math.abs(c - 10000) < 300, `randomInt uniform: ${counts}`);
  assert.throws(() => gen.randomInt(0));
  console.log('generator ok');
}

{ // Two-step login, bw.js side: methods in Ward's order, Duo-only refused, the email code requested
  const realFetch = globalThis.fetch, seen = [];
  const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
  const keys = { kdf: { kdf: 0, kdfIterations: 600000 }, hash: 'aGFzaA==', key: new Uint8Array(64) };
  try {
    globalThis.fetch = async (url, init) => (seen.push([url, init]), reply(400, { error: 'invalid_grant', TwoFactorProviders2: { 0: null, 1: { Email: 'a***@x.y' }, 2: { AuthUrl: 'u' }, 7: { challenge: 'Y2g' } } }));
    const e = await bw.loginWith('https://vault.example.com', 'a@x.y', keys, 'dev', null, 'stale').catch((x) => x);
    assert.equal(e.need, '2fa');
    assert.deepEqual(e.providers.map((x) => x.id), [7, 0, 1], 'security key first, Duo left out');
    assert.equal(e.providers[2].data.Email, 'a***@x.y');
    const body = new URLSearchParams(seen[0][1].body);
    assert.deepEqual([body.get('password'), body.get('twoFactorProvider'), body.get('twoFactorToken')], ['aGFzaA==', '5', 'stale'], 'hash from loginKeys, remember token tried first');
    seen.length = 0;
    await bw.loginWith('https://vault.example.com', 'a@x.y', keys, 'dev', { kind: '2fa', provider: 7, value: '{"id":"k"}' }).catch(() => {});
    const b2 = new URLSearchParams(seen[0][1].body);
    assert.deepEqual([b2.get('twoFactorProvider'), b2.get('twoFactorToken'), b2.get('twoFactorRemember')], ['7', '{"id":"k"}', '1']);
    globalThis.fetch = async () => reply(400, { TwoFactorProviders2: { 2: { AuthUrl: 'u' } } });
    await assert.rejects(bw.loginWith('https://vault.example.com', 'a@x.y', keys, 'dev'), /Duo/);
    globalThis.fetch = async (url, init) => (seen.push([url, init]), reply(200, {}));
    seen.length = 0;
    await bw.sendEmailCode('https://vault.example.com', 'a@x.y', keys, 'dev');
    assert.equal(seen[0][0], 'https://vault.example.com/api/two-factor/send-email-login');
    assert.deepEqual(JSON.parse(seen[0][1].body), { email: 'a@x.y', masterPasswordHash: 'aGFzaA==', deviceIdentifier: 'dev' });
  } finally { globalThis.fetch = realFetch; }

  // The security key prompt, run like executeScript runs it: alone, with a fake page and authenticator.
  const el = () => ({ style: {}, textContent: '', append() {}, replaceChildren(...k) { this.kids = k; } });
  const bytes = (...b) => new Uint8Array(b).buffer;
  let asked;
  const sandbox = vm.createContext({ location: { origin: 'https://vault.example.com' }, btoa, atob, Uint8Array, String, JSON, Object, Error,
    document: { createElement: el, documentElement: el(), body: el(), title: '' },
    navigator: { credentials: { get: async (o) => ((asked = o), { id: 'a-b_c', rawId: bytes(1, 2, 251), type: 'public-key',
      getClientExtensionResults: () => ({ appid: false }),
      response: { authenticatorData: bytes(9), clientDataJSON: bytes(123, 125), signature: bytes(48, 0), userHandle: null } }) } } });
  const prompt = vm.runInContext(`(${securityKeyPrompt.toString()})`, sandbox); // proves it needs nothing from its module
  const res = await prompt({ challenge: 'AQID', rpId: 'vault.example.com', allowCredentials: [{ type: 'public-key', id: '-_8' }], userVerification: 'discouraged' }, 'vault.example.com', 'https://vault.example.com');
  assert.deepEqual(Array.from(asked.publicKey.challenge), [1, 2, 3]);
  assert.deepEqual(Array.from(asked.publicKey.allowCredentials[0].id), [251, 255], 'base64url ids decoded');
  assert.equal(asked.publicKey.rpId, 'vault.example.com');
  assert.deepEqual(JSON.parse(res.ok), { id: 'a-b_c', rawId: 'AQL7', type: 'public-key', extensions: { appid: false },
    response: { authenticatorData: 'CQ', clientDataJson: 'e30', signature: 'MAA', userHandle: null } }, 'the shape Vaultwarden reads');
  asked = null;
  assert.match((await prompt({ challenge: 'AQID' }, 'h', 'https://other.example.com')).error, /went elsewhere/);
  assert.equal(asked, null, 'a window that moved to another site is never asked for a key');
  sandbox.navigator.credentials.get = async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); };
  assert.match((await prompt({ challenge: 'AQID' }, 'h', 'https://vault.example.com')).error, /cancelled or timed out/);
  assert.match((await prompt({}, 'h', 'https://vault.example.com')).error, /no security key challenge/);
  console.log('two-step login (bw.js, security key prompt) ok');
}

{ // qr.js: the vendored jsQR reads a setup QR code out of a screenshot-sized image; only TOTP setup links are accepted
  globalThis.jsQR = createRequire(import.meta.url)('./vendor/jsQR.js');
  const qr = await import('./qr.js');
  // QR modules (base-36 rows, made once with node-qrcode, level L), drawn 4 px a module with a quiet zone on a busy page
  const image = (rows, w = 420, h = 300, at = [250, 120], dark = false) => {
    const n = rows.length, px = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) px.fill(i % 7 === 0 ? 200 : 245, i * 4, i * 4 + 3), (px[i * 4 + 3] = 255);
    for (let y = -4; y < n + 4; y++) for (let x = -4; x < n + 4; x++) {
      const on = y >= 0 && x >= 0 && y < n && x < n && BigInt.asUintN(n, BigInt(parseInt(rows[y], 36))) >> BigInt(n - 1 - x) & 1n;
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) {
        const o = ((at[1] + y * 4 + dy) * w + at[0] + x * 4 + dx) * 4;
        px.fill(on ? 0 : 255, o, o + 3);
      }
    }
    if (dark) for (let i = 0; i < px.length; i += 4) px.fill(255 - px[i], i, i + 3);
    return [px, w, h];
  };
  const otp = ['3x0w1a7', '20n2729', '2vi68v1', '2vdjk2l', '2vq0llp', '20iqe69', '3xbl6yn', 'du03k', '395ip9y', '1kj1pc1', '2rdxsvx',
    '3s8bpsp', '3qetpe1', '3kx8nht', '1mvau72', '6b6aq', '11f7fjn', '2jsxwn8', '2kqab87', 'c0rsew', '30a7jj6', 'tnkwjx', '34b1jjl',
    '1jwwguo', '2td1dyq', 'efket', '3x90wgi', '208nqcb', '2v9ocfn', '2vmtg1q', '2vfp321', '20gqzow', '3xcvghe'];
  const link = ['jvq7z', 'a59hd', 'ekacd', 'ekw9p', 'el93x', 'a62pt', 'jvfy7', 'w74', 'ixa59', 'dirhe', 'j75dc', 'gwjrg', 'd0n9z',
    '9qdip', '7pjbq', 'd4tm9', '3xptr', '2lg5', 'juw5z', 'a6dci', 'ej7cq', 'ek3xb', 'ekyc6', 'a7c2c', 'jv37j'];
  const uri = 'otpauth://totp/Example:ann?secret=JBSWY3DPEHPK3PXP&issuer=Example';
  assert.equal(qr.decode(...image(otp)), uri, 'a setup QR code on the page is read');
  assert.equal(qr.decode(...image(otp, 420, 300, [20, 20], true)), uri, 'light on dark (a dark-mode settings page) too');
  assert.equal(await qr.otpUri(` ${uri}\n`), uri, 'the setup link is kept whole (issuer, digits, period)');
  assert.equal(qr.decode(...image(link)), 'https://example.com/');
  await assert.rejects(qr.otpUri('https://example.com/'), /not a one-time code setup/);
  await assert.rejects(qr.otpUri('otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1'), /counter-based/);
  await assert.rejects(qr.otpUri('otpauth-migration://offline?data=AA'), /authenticator apps/);
  await assert.rejects(qr.otpUri('otpauth://totp/x?secret=1!'), /no usable secret/);
  const blank = new Uint8ClampedArray(64 * 64 * 4).fill(255);
  assert.equal(qr.decode(blank, 64, 64), null, 'no QR code: null');
  // #1916: Scan captures only the page's own tab; #1917: an empty capture is a plain error, not a TypeError
  const was = globalThis.chrome;
  let captured = 0, front = { id: 9, url: 'https://bank.example/2fa' }, shot = '';
  globalThis.chrome = { tabs: { query: async () => [front], captureVisibleTab: async () => (captured++, shot) } };
  try {
    const page = { tabId: 9, url: 'https://bank.example/settings' };
    front = { id: 8, url: 'https://bank.example/2fa' };
    await assert.rejects(qr.scanTab(4, page), /Switch back/);
    front = { id: 9, url: 'https://evil.example/' };
    await assert.rejects(qr.scanTab(4, page), /Switch back/);
    assert.equal(captured, 0, 'another tab or site in front is never captured');
    front = { id: 9, url: 'https://bank.example/2fa' };
    await assert.rejects(qr.scanTab(4, page), /can't see this page/);
    assert.equal(captured, 1);
  } finally { globalThis.chrome = was; }
  console.log('QR code scan for one-time codes ok');
}

{ // vendor/public_suffix_list.js is generated from the .dat by vendor/psl.sh: same rules, in lookup form
  const psl = await import('./vendor/public_suffix_list.js');
  const dat = await readFile(new URL('./vendor/public_suffix_list.dat', import.meta.url), 'utf8');
  const ascii = (b) => { try { return new URL(`https://${b}`).hostname.toLowerCase().replace(/\.$/, ''); } catch { return b.toLowerCase(); } };
  const want = { PSL_EXACT: new Set(), PSL_WILDCARD: new Set(), PSL_EXCEPTION: new Set() };
  for (const line of dat.split('\n')) {
    const r = line.trim().split(/\s/)[0];
    if (!r || r.startsWith('//')) continue;
    if (r[0] === '!') want.PSL_EXCEPTION.add(ascii(r.slice(1))); else if (r.startsWith('*.')) want.PSL_WILDCARD.add(ascii(r.slice(2))); else want.PSL_EXACT.add(ascii(r));
  }
  for (const [k, set] of Object.entries(want)) assert.deepEqual(new Set(psl[k].trim().split('\n')), set, `${k} matches public_suffix_list.dat (run vendor/psl.sh)`);
  assert.match(psl.PSL_DATE, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(bw.baseDomain('a.b.bücher.example.xn--p1ai'), 'example.xn--p1ai', 'internationalised suffixes still apply');
  console.log('public suffix list in step ok');
}

{ // Base domains computed ahead: used when their suffix-list version matches, ignored when stale or misaligned
  const it = (d, dv) => ({ uris: ['https://shop.example.com/x'], d, dv });
  const V = bw.DOMAINS_VERSION;
  assert.ok(bw.matches(it(['example.com'], V), 'https://example.com/'), 'stored domain used');
  assert.ok(!bw.matches(it(['other.com'], V), 'https://example.com/'), 'and trusted as stored (it was computed by decryptVault)');
  assert.ok(bw.matches(it(['other.com'], V + 1), 'https://example.com/'), 'a different suffix list version: recomputed');
  assert.ok(bw.matches(it(['other.com']), 'https://example.com/'), 'no version (an older cache): recomputed');
  assert.ok(!bw.matches(it(['github.io']), 'https://evil.github.io/') && !bw.matches({ uris: ['https://login.github.io'], d: ['github.io'] }, 'https://evil.github.io/'),
    'a pre-suffix-list domain in an old cache cannot match another github.io site');
  assert.ok(bw.matches(it(['other.com', 'x'], V), 'https://example.com/'), 'not one per URI: recomputed');
  const raw = [['youtube.com', 'google.com', 'google.co.uk'], ['one.example', 'two.example']];
  const ready = { v: V, groups: raw.map((g) => g.map((x) => bw.domainOf(x))) };
  for (const [page, uri] of [['https://www.youtube.com/', 'https://accounts.google.com'], ['https://two.example/', 'https://one.example'], ['https://x.org/', 'https://google.com']])
    assert.equal(bw.matches(item([uri]), page, bw.equivalents(ready)), bw.matches(item([uri]), page, bw.equivalents(raw)), `equivalents forms agree on ${page}`);
  assert.ok(bw.matches(item(['https://google.co.uk']), 'https://youtube.com/', bw.equivalents({ v: V + 1, groups: ready.groups })), 'stale groups recomputed');
  console.log('precomputed domains ok');
}

{ // The plain-host fast path in domainOf gives exactly what webURL gives, on tricky and random input
  const slowHost = (u) => {
    if (!u || (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(u) && !/^https?:\/\//i.test(u))) return null;
    try { const p = new URL(/^[a-z][\w+.-]*:\/\//i.test(u) ? u : `https://${u}`); return p.protocol === 'http:' || p.protocol === 'https:' ? p.hostname : null; } catch { return null; }
  };
  const slowNorm = (h) => { let v = String(h || '').trim(); try { if (v && !v.includes('/') && !v.startsWith('[')) v = new URL(`https://${v}`).hostname; } catch {} return v.toLowerCase().replace(/\.$/, ''); };
  const expected = (u) => { const h = slowHost(u); return h === null ? null : bw.baseDomain(slowNorm(h)); };
  const tricky = ['https://Example.COM/x', 'example.com', 'http://1.2.3.4/', 'http://0x7f.1/', 'https://1.2.3/', 'https://a.b.123/', 'https://xn--bcher-kva.de/',
    'https://xn--zz.com/', 'https://exa\tmple.com/', ' https://example.com', 'https://example.com./', 'https://user@example.com/', 'https://example.com:99999/',
    'https://example.com:443/', 'ftp://example.com/', 'https:example.com', '//example.com', 'https://-a-.example.com', 'https://a..b.com', 'https://%65xample.com',
    'https://exam ple.com', 'https://EXAMPLE.co.uk', 'localhost', 'localhost:8080/x', 'https://bücher.de', 'javascript:alert(1)', 'https://a.github.io',
    'https://' + 'a'.repeat(64) + '.com', 'https://' + 'a.'.repeat(130) + 'com', 'HTTP://WWW.Example.Com?x', 'https://example.com#frag', 'https://example.com\\x', ''];
  for (const u of tricky) assert.equal(bw.domainOf(u), expected(u), `domainOf(${JSON.stringify(u)})`);
  const pre = ['', 'http://', 'https://', 'HTTPS://', 'ftp://', '//', 'https:'], abc = 'aZ09.-:/@?#\\%_ \tx';
  let seed = 7;
  const rand = (n) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
  for (let k = 0; k < 30000; k++) {
    let u = pre[rand(pre.length)];
    const n = 1 + rand(14);
    for (let j = 0; j < n; j++) u += rand(3) ? 'abcdexyz0123456789.-'[rand(20)] : abc[rand(abc.length)];
    if (rand(4) === 0) u += '.com';
    assert.equal(bw.domainOf(u), expected(u), `domainOf(${JSON.stringify(u)})`);
  }
  console.log('domain fast path matches URL ok');
}

if (!process.argv.includes('--integration')) process.exit(0);

// Registration is not part of the extension; done here with the same primitives.
async function register(email, kdf) {
  const mk = await bw.makeMasterKey(PASSWORD, email, kdf);
  const userKey = crypto.getRandomValues(new Uint8Array(64));
  const rsa = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-1' }, true, ['encrypt', 'decrypt']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('spki', rsa.publicKey));
  const json = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  const token = await (await fetch(`${SERVER}/identity/accounts/register/send-verification-email`, { ...json, body: JSON.stringify({ email, name: 'test' }) })).text();
  const r = await fetch(`${SERVER}/identity/accounts/register/finish`, {
    ...json,
    body: JSON.stringify({
      email, emailVerificationToken: token, masterPasswordHash: await bw.passwordHash(mk, PASSWORD), masterPasswordHint: null, ...kdf,
      userSymmetricKey: await bw.encrypt(userKey, await bw.stretch(mk)),
      userAsymmetricKeys: { publicKey: bw.b64(pub), encryptedPrivateKey: await bw.encrypt(new Uint8Array(await crypto.subtle.exportKey('pkcs8', rsa.privateKey)), userKey) },
    }),
  });
  assert.ok(r.ok, `register: ${r.status} ${await r.text()}`);
  return { userKey, publicKey: rsa.publicKey };
}

const run = Date.now();
const email = `pbkdf-${run}@example.com`;
const reg = await register(email, { kdf: 0, kdfIterations: 600000 });
const deviceId = crypto.randomUUID();

await assert.rejects(bw.login(SERVER, email, 'wrong', deviceId), /Username or password is incorrect|invalid/i);
const r = await bw.login(SERVER, email, PASSWORD, deviceId);
assert.deepEqual(r.userKey, reg.userKey);
assert.deepEqual(await bw.unlock(PASSWORD, email, r.kdf, r.protectedKey), reg.userKey);
await assert.rejects(bw.unlock('nope', email, r.kdf, r.protectedKey), /Wrong master password/);
const s = { server: SERVER, tokens: r.tokens };
const me = (await bw.api(s, '/sync')).profile.id;
console.log('pbkdf2 login + unlock ok');

// Create, then edit a personal login
await bw.saveCipher(s, r.userKey, null, { name: 'Example', username: 'ben', password: 'pw1', totp: 'JBSWY3DPEHPK3PXP', notes: 'n', uris: ['https://example.com'] });
let vault = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
assert.equal(vault.length, 1);
assert.deepEqual([vault[0].name, vault[0].username, vault[0].password, vault[0].uris], ['Example', 'ben', 'pw1', ['https://example.com']]);
// add a custom field the extension doesn't show, to make sure edits keep it
const raw = vault[0].raw;
await bw.api(s, `/ciphers/${raw.id}`, 'PUT', { ...raw, encryptedFor: me, attachments: undefined, fields: [{ type: 0, name: await bw.encrypt('pin', r.userKey), value: await bw.encrypt('1234', r.userKey) }] });
vault = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
await bw.saveCipher(s, r.userKey, vault[0], { ...vault[0], password: 'pw2', uris: ['https://example.com', 'https://login.example.org'] });
const sync = await bw.api(s, '/sync');
vault = await bw.decryptVault(sync, r.userKey);
assert.equal(vault[0].password, 'pw2');
assert.deepEqual(vault[0].uris, ['https://example.com', 'https://login.example.org']);
const c = sync.ciphers[0];
assert.equal(c.fields.length, 1, 'custom field kept');
assert.equal(new TextDecoder().decode(await bw.decrypt(c.passwordHistory[0].password, r.userKey)), 'pw1');
assert.equal(new TextDecoder().decode(await bw.decrypt(c.login.uris[1].uriChecksum, r.userKey)),
  bw.b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('https://login.example.org'))));
console.log('create + edit ok (custom field kept, password history, uri checksum)');

// Passkey saved into the login survives the round trip through the server and still signs
await bw.saveCipher(s, r.userKey, vault[0], { ...vault[0], passkey: created.passkey });
const synced = (await bw.decryptVault(await bw.api(s, '/sync'), r.userKey))[0];
assert.equal(synced.passkeys.length, 1);
assert.equal(synced.passkeys[0].keyValue, created.passkey.keyValue);
assert.equal(synced.password, 'pw2');
await verifyGet(synced.passkeys[0], pkReg.publicKey);
console.log('passkey stored in vault ok');

// Incremental decrypt: unchanged items come back as the same object, changed ones are decrypted fresh
const prev = new Map(vault.map((i) => [i.id, i]));
assert.equal((await bw.decryptVault(sync, r.userKey, prev))[0], vault[0]);
const stale = new Map([[vault[0].id, { ...vault[0], rev: 'old', password: 'stale' }]]);
assert.equal((await bw.decryptVault(sync, r.userKey, stale))[0].password, 'pw2');
// Base domains are stored with the suffix-list version that made them; unversioned or older ones (BW Lite's cache
// computed them without the Public Suffix List) are never trusted for matching (offline checks above).
assert.deepEqual([vault[0].d, vault[0].dv], [vault[0].uris.map((u) => bw.domainOf(u)), bw.DOMAINS_VERSION], 'derived domains carry their version');
assert.equal(vault[0].m, undefined, 'no match types set');
console.log('incremental decrypt ok');
{ // custom fields from the edit form: the server stores what the official clients would (text, hidden, checkbox, linked)
  const now = await bw.api(s, '/sync');
  const [full] = await bw.decryptVault({ profile: now.profile, ciphers: [now.ciphers.find((x) => x.id === raw.id)] }, r.userKey, null, true);
  assert.deepEqual(full.fields, [{ type: 0, name: 'pin', value: '1234' }]);
  await bw.saveCipher(s, r.userKey, full, { ...full, fields: [...full.fields, { type: 1, name: 'API key', value: 'sk-1' },
    { type: 2, name: 'Admin', value: 'true' }, { type: 3, name: 'Login', linkedId: 100 }] });
  const back = await bw.api(s, '/sync');
  const [again] = await bw.decryptVault({ profile: back.profile, ciphers: [back.ciphers.find((x) => x.id === raw.id)] }, r.userKey, null, true);
  assert.deepEqual(again.fields, [{ type: 0, name: 'pin', value: '1234' }, { type: 1, name: 'API key', value: 'sk-1' },
    { type: 2, name: 'Admin', value: 'true' }, { type: 3, name: 'Login', value: '', linkedId: 100 }]);
  assert.deepEqual([again.password, again.passkeys?.length], ['pw2', 1], 'the rest of the login is unchanged');
  console.log('custom fields edit ok');
}

// Item with its own cipher key
const ck = crypto.getRandomValues(new Uint8Array(64));
await bw.api(s, '/ciphers', 'POST', { type: 1, encryptedFor: me, key: await bw.encrypt(ck, r.userKey), name: await bw.encrypt('Keyed', ck), login: { username: await bw.encrypt('u', ck) } });
vault = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
let keyed = vault.find((i) => i.name === 'Keyed');
await bw.saveCipher(s, r.userKey, keyed, { ...keyed, password: 'kp' });
keyed = (await bw.decryptVault(await bw.api(s, '/sync'), r.userKey)).find((i) => i.name === 'Keyed');
assert.equal(keyed.password, 'kp');
console.log('per-item cipher key ok');

// Match detection chosen in the form round-trips through the server; saving without it keeps it
await bw.saveCipher(s, r.userKey, keyed, { ...keyed, uris: ['https://gym.example.org', 'https://x.example.net'], match: [1, null] });
keyed = (await bw.decryptVault(await bw.api(s, '/sync'), r.userKey)).find((i) => i.name === 'Keyed');
assert.deepEqual(keyed.m, [1, null]);
assert.ok(!bw.matches(keyed, 'https://qb.example.org/') && bw.matches(keyed, 'https://y.example.net/'));
await bw.saveCipher(s, r.userKey, keyed, { ...keyed, password: 'kp2' });
keyed = (await bw.decryptVault(await bw.api(s, '/sync'), r.userKey)).find((i) => i.name === 'Keyed');
assert.deepEqual(keyed.m, [1, null]);
console.log('match detection round-trip ok');

// Organization item
const orgKey = crypto.getRandomValues(new Uint8Array(64));
const wrapped = '4.' + bw.b64(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, reg.publicKey, orgKey));
const org = await bw.api(s, '/organizations', 'POST', { name: 'Org', billingEmail: email, key: wrapped, collectionName: await bw.encrypt('Default', orgKey), planType: 0 });
const cols = await bw.api(s, `/organizations/${org.id}/collections`);
await bw.api(s, '/ciphers/create', 'POST', {
  cipher: { type: 1, encryptedFor: me, organizationId: org.id, name: await bw.encrypt('Shared', orgKey), login: { password: await bw.encrypt('orgpw', orgKey) } },
  collectionIds: [cols.data[0].id],
});
vault = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
let shared = vault.find((i) => i.name === 'Shared');
assert.equal(shared.password, 'orgpw');
await bw.saveCipher(s, r.userKey, shared, { ...shared, password: 'orgpw2' });
shared = (await bw.decryptVault(await bw.api(s, '/sync'), r.userKey)).find((i) => i.name === 'Shared');
assert.equal(shared.password, 'orgpw2');
console.log('organization item read + edit ok');

// Delete moves to the trash
await bw.deleteCipher(s, shared.id);
const trashed = (await bw.api(s, '/sync')).ciphers.find((c) => c.id === shared.id);
assert.ok(trashed?.deletedDate, 'in the trash');
assert.ok(!(await bw.decryptVault(await bw.api(s, '/sync'), r.userKey)).some((i) => i.id === shared.id));
console.log('delete to trash ok');

// Token refresh
s.tokens.expires = 0;
let refreshed;
s.onTokens = (t) => (refreshed = t);
await bw.api(s, '/sync');
assert.ok(refreshed?.access && refreshed.expires > Date.now());
console.log('token refresh ok');

// Ward: live updates. The notification hub announces a change made by another client, and the service worker's
// background sync (sync.js) brings the open vault up to date in storage.
{
  assert.ok(hasInvocation(new Uint8Array([0x05, 0x95, 0x01, 0x80, 0xc0, 0xa0])), 'an invocation frame is a change');
  assert.ok(!hasInvocation(SIGNALR_PING), 'a ping is not');
  assert.ok(!hasInvocation(new Uint8Array([0x7b, 0x7d, 0x1e])), 'nor the handshake answer');
  assert.ok(!hasInvocation(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x08, 0x91, 0x01])), 'an over-long length ends parsing (no hang)');
  assert.ok(!hasInvocation(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])), 'a 6-byte varint is refused');
  assert.ok(hasInvocation(new Uint8Array([0x02, 0x91, 0x06, 0x05, 0x95, 0x01, 0x80, 0xc0, 0xa0])), 'a ping then a change in one frame');
  const tok = await bw.refresh(SERVER, s.tokens.refresh);
  const ws = new WebSocket(`${bw.urls(SERVER).notifications}/hub?access_token=${encodeURIComponent(tok.access)}`);
  ws.binaryType = 'arraybuffer';
  const frames = [];
  let wake;
  ws.onmessage = (e) => { frames.push(e.data); wake?.(); };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('notifications websocket failed')); });
  ws.send('{"protocol":"messagepack","version":1}\x1e');
  const waitFor = async (pred, ms) => {
    const end = Date.now() + ms;
    while (!frames.some(pred) && Date.now() < end) await new Promise((r) => { wake = r; setTimeout(r, 200); });
    return frames.some(pred);
  };
  assert.ok(await waitFor((f) => typeof f !== 'string' && new Uint8Array(f)[0] === 0x7b, 5000), 'hub answers the messagepack handshake');
  ws.send(SIGNALR_PING);
  assert.ok(await waitFor((f) => typeof f !== 'string' && new Uint8Array(f)[1] === 0x91, 5000), 'Vaultwarden echoes the keep-alive ping');
  // background sync of an "open" vault, with in-memory storage
  const store = () => { const d = new Map(); return { d,
    get: async (k) => Object.fromEntries((k == null ? [...d.keys()] : Array.isArray(k) ? k : [k]).filter((x) => d.has(x)).map((x) => [x, structuredClone(d.get(x))])),
    set: async (o) => { for (const [x, v] of Object.entries(o)) d.set(x, structuredClone(v)); },
    remove: async (k) => { for (const x of Array.isArray(k) ? k : [k]) d.delete(x); } }; };
  const L = store(), S = store();
  await L.set({ accounts: [{ id: 'live', server: SERVER, email, tokens: tok, lastSync: 0 }] });
  await S.set({ 'live:key': bw.b64(r.userKey) });
  assert.equal(await syncOpenVault(L, S, 'live'), true, 'a stale open vault syncs');
  const before = JSON.parse(S.d.get('live:list'));
  assert.equal(await syncOpenVault(L, S, 'live'), false, 'a fresh one waits for the next period');
  // another client changes a login
  const other = { server: SERVER, tokens: await bw.refresh(SERVER, s.tokens.refresh) };
  const cur = await bw.decryptVault(await bw.api(other, '/sync'), r.userKey);
  frames.length = 0;
  await bw.saveCipher(other, r.userKey, cur[0], { ...cur[0], password: 'from-phone' });
  assert.ok(await waitFor((f) => typeof f !== 'string' && hasInvocation(f), 8000), 'the hub announces the change');
  assert.equal(await syncOpenVault(L, S, 'live', { force: true }), true);
  const after = JSON.parse(S.d.get('live:list'));
  assert.equal(after.find((i) => i.id === cur[0].id).password, 'from-phone', 'the open vault has the new password');
  assert.equal(after.length, before.length);
  assert.equal(new TextDecoder().decode(await bw.decrypt(L.d.get('live:index4'), r.userKey)), S.d.get('live:list'), 'encrypted cache matches');
  await S.set({ 'live:key': bw.b64(crypto.getRandomValues(new Uint8Array(64))) });
  ws.close();
}
console.log('live notifications + background sync ok');

{ // Ward: secure notes, cards and identities round-trip through Vaultwarden
  const note = await bw.saveCipher(s, r.userKey, null, { type: 2, name: 'Wi-Fi', notes: 'ssid: home\npass: hunter2' });
  const card = await bw.saveCipher(s, r.userKey, null, { type: 3, name: 'Visa', notes: '',
    card: { cardholderName: 'Ann Lee', number: '4111111111111111', expMonth: '3', expYear: '2029', code: '123' } });
  const ident = await bw.saveCipher(s, r.userKey, null, { type: 4, name: 'Me', notes: '',
    identity: { firstName: 'Ann', lastName: 'Lee', email: 'ann@example.com', address1: '1 Main St', city: 'Springfield', postalCode: '12345', country: 'US' } });
  let all = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
  const byId = (id) => all.find((i) => i.id === id);
  assert.equal(byId(note.id).type, 2);
  assert.equal(byId(note.id).notes, 'ssid: home\npass: hunter2');
  assert.deepEqual(byId(card.id).card, { cardholderName: 'Ann Lee', brand: 'Visa', number: '4111111111111111', expMonth: '3', expYear: '2029', code: '123' }, 'brand detected on save');
  assert.equal(byId(ident.id).identity.email, 'ann@example.com');
  assert.equal(byId(ident.id).identity.ssn, undefined, 'empty fields are left out');
  assert.deepEqual(byId(card.id).uris, [], 'non-logins never match a site');
  // edit keeps fields Ward doesn't show (a custom field added by another client)
  const rawCard = byId(card.id).raw;
  await bw.api(s, `/ciphers/${card.id}`, 'PUT', { ...rawCard, encryptedFor: me, attachments: undefined,
    fields: [{ type: 0, name: await bw.encrypt('PIN', r.userKey), value: await bw.encrypt('9999', r.userKey) }] });
  all = await bw.decryptVault(await bw.api(s, '/sync'), r.userKey);
  await bw.saveCipher(s, r.userKey, byId(card.id), { type: 3, name: 'Visa', notes: 'new', card: { ...byId(card.id).card, expYear: '2031' } });
  const synced2 = await bw.api(s, '/sync');
  all = await bw.decryptVault(synced2, r.userKey);
  assert.equal(byId(card.id).card.expYear, '2031');
  assert.equal(byId(card.id).notes, 'new');
  assert.equal(synced2.ciphers.find((c) => c.id === card.id).fields.length, 1, 'custom field kept on a card edit');
  assert.equal(all.filter((i) => (i.type || 1) === 1).length >= 1, true, 'logins are still there');
  for (const x of [note, card, ident]) await bw.deleteCipher(s, x.id);
}
console.log('secure notes, cards, identities round trip ok');

{ // Ward: archive and unarchive. Per user, so the revision date doesn't move; an edit must send archivedDate back.
  const made = await bw.saveCipher(s, r.userKey, null, { type: 1, name: 'Old site', username: 'ann', password: 'pw-1', totp: '', notes: '', uris: ['https://old.example'] });
  const sync = () => bw.api(s, '/sync');
  const before = await bw.decryptVault(await sync(), r.userKey);
  const find = (list) => list.find((i) => i.id === made.id);
  assert.equal(find(before).archivedDate, undefined, 'new items are active');
  const archived = await bw.archiveCipher(s, made.id);
  assert.ok(archived.archivedDate, 'archive answers with the archived cipher');
  assert.equal(archived.revisionDate, find(before).rev, 'archiving does not move the revision date');
  // the same revision must not keep the earlier, active entry (stripped, as the cached lists are)
  const stripped = new Map(before.map(({ raw, key, ...i }) => [i.id, i]));
  let list = await bw.decryptVault(await sync(), r.userKey, stripped);
  assert.equal(find(list).archivedDate, archived.archivedDate, 'a cached entry picks up archiving done elsewhere');
  // edit an archived item: it stays archived
  const item = find(await bw.decryptVault(await sync(), r.userKey));
  await bw.saveCipher(s, r.userKey, item, { ...item, password: 'pw-2' });
  list = await bw.decryptVault(await sync(), r.userKey);
  assert.equal(find(list).password, 'pw-2');
  assert.ok(find(list).archivedDate, 'an edit keeps the item archived');
  const restored = await bw.unarchiveCipher(s, made.id);
  assert.ok(!restored.archivedDate);
  list = await bw.decryptVault(await sync(), r.userKey, new Map(list.map(({ raw, key, ...i }) => [i.id, i])));
  assert.equal(find(list).archivedDate, undefined, 'unarchived');
  await bw.deleteCipher(s, made.id);
}
console.log('archive, unarchive, edit keeps archivedDate ok');

// Argon2id account
const email2 = `argon-${run}@example.com`;
const reg2 = await register(email2, { kdf: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 4 });
assert.deepEqual((await bw.login(SERVER, email2, PASSWORD, deviceId)).userKey, reg2.userKey);
console.log('argon2id login ok');

// Email two-step login, against a Vaultwarden that sends mail to Mailpit (MAILPIT=http://localhost:8025; see
// docs/TESTING.md). Skipped without it.
if (process.env.MAILPIT) {
  const mailpit = process.env.MAILPIT.replace(/\/+$/, '');
  const email3 = `email2fa-${run}@example.com`;
  await register(email3, { kdf: 0, kdfIterations: 600000 });
  const dev = crypto.randomUUID();
  const keys = await bw.loginKeys(SERVER, email3, PASSWORD);
  const first = await bw.loginWith(SERVER, email3, keys, dev);
  const s3 = { server: SERVER, tokens: first.tokens };
  // the code in the newest email to this address (Mailpit's search API)
  const codeFor = async (to, since) => {
    for (let i = 0; i < 50; i++) {
      const list = await (await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
      const m = (list.messages || []).find((x) => Date.parse(x.Created) >= since);
      if (m) {
        const text = (await (await fetch(`${mailpit}/api/v1/message/${m.ID}`)).json()).Text;
        return text.match(/\b(\d{6})\b/)[1];
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`no email to ${to}`);
  };
  // turn on email two-step for the account (as the web vault does)
  const { userVerificationToken } = await bw.api(s3, '/two-factor/get-email', 'POST', { masterPasswordHash: keys.hash });
  let since = Date.now() - 1000;
  await bw.api(s3, '/two-factor/send-email', 'POST', { email: email3, userVerificationToken });
  await bw.api(s3, '/two-factor/email', 'PUT', { email: email3, token: await codeFor(email3, since), userVerificationToken });
  // now login asks for it; Ward offers email, asks the server to send the code, and logs in with it
  const need = await bw.loginWith(SERVER, email3, keys, dev).catch((e) => e);
  assert.equal(need.need, '2fa');
  assert.deepEqual(need.providers.map((x) => x.id), [1]);
  assert.match(need.providers[0].data.Email, /\*/, 'the address comes back obscured');
  await new Promise((r) => setTimeout(r, 1100)); // Mailpit timestamps have 1 s resolution
  since = Date.now() - 500;
  await bw.sendEmailCode(SERVER, email3, keys, dev);
  const code = await codeFor(email3, since);
  await assert.rejects(bw.loginWith(SERVER, email3, keys, dev, { kind: '2fa', provider: 1, value: '000000' }), /invalid|token/i);
  const ok = await bw.loginWith(SERVER, email3, keys, dev, { kind: '2fa', provider: 1, value: code });
  assert.ok(ok.userKey.length === 64 && ok.twoFactorToken, 'logged in, with a remember token for next time');
  const again = await bw.loginWith(SERVER, email3, keys, dev, null, ok.twoFactorToken);
  assert.ok(again.tokens.access, 'the remember token skips the code next time');
  console.log('email two-step login ok');
}
