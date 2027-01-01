// Bitwarden protocol: key derivation, EncString crypto, API calls, TOTP. No chrome.* here so it runs in Node tests too.
import { PSL_DATE, PSL_EXACT, PSL_WILDCARD, PSL_EXCEPTION } from './vendor/public_suffix_list.js';
const subtle = crypto.subtle, te = new TextEncoder(), td = new TextDecoder();
const CLIENT = { 'Device-Type': '2', 'Bitwarden-Client-Name': 'browser', 'Bitwarden-Client-Version': '2025.10.0' };

export const b64 = (buf) => {
  const a = new Uint8Array(buf);
  if (a.toBase64) return a.toBase64();
  let s = '';
  for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000));
  return btoa(s);
};
export const unb64 = (s) => {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const sha256 = async (data) => new Uint8Array(await subtle.digest('SHA-256', typeof data === 'string' ? te.encode(data) : data));
const hmac = async (key, data, hash = 'SHA-256') =>
  new Uint8Array(await subtle.sign('HMAC', await subtle.importKey('raw', key, { name: 'HMAC', hash }, false, ['sign']), data));

export function urls(server) {
  const cloud = server.match(/^https:\/\/vault\.bitwarden\.(com|eu)$/);
  if (cloud) return { api: `https://api.bitwarden.${cloud[1]}`, identity: `https://identity.bitwarden.${cloud[1]}`,
    notifications: `wss://notifications.bitwarden.${cloud[1]}` };
  return { api: `${server}/api`, identity: `${server}/identity`, notifications: `${server.replace(/^http/i, 'ws')}/notifications` };
}

// --- keys ---------------------------------------------------------------

// Ward: the server picks the KDF at login (prelogin), so a hostile or spoofed server could ask for a trivially weak
// one and crack the resulting password hash offline, or an absurd one to hang the popup. Refuse anything outside
// these bounds (Bitwarden's own Argon2id limits; PBKDF2 floor well above the trivially crackable range).
export const KDF_LIMITS = { pbkdf2: [100_000, 2_000_000], iterations: [2, 10], memoryMiB: [16, 1024], parallelism: [1, 16] };
const within = (v, [lo, hi]) => Number.isSafeInteger(v) && v >= lo && v <= hi;
export function checkKdf(kdf) {
  const L = KDF_LIMITS, fix = ' Change it in the web vault (Settings > Security > Keys) or check the server address.';
  if (kdf?.kdf === 0) {
    if (!within(kdf.kdfIterations, L.pbkdf2)) throw new Error(`Refusing PBKDF2 with ${kdf.kdfIterations} iterations (allowed ${L.pbkdf2.join('-')}).${fix}`);
    return kdf;
  }
  if (kdf?.kdf === 1) {
    if (!within(kdf.kdfIterations, L.iterations) || !within(kdf.kdfMemory, L.memoryMiB) || !within(kdf.kdfParallelism, L.parallelism))
      throw new Error(`Refusing Argon2id with ${kdf.kdfIterations} iterations, ${kdf.kdfMemory} MiB, parallelism ${kdf.kdfParallelism}.${fix}`);
    return kdf;
  }
  throw new Error(`Unsupported KDF ${kdf?.kdf}`);
}
// True when next is weaker than prev (a re-login to the same vault): Argon2id to PBKDF2, or any lower parameter.
export function kdfWeaker(next, prev) {
  if (!prev || (prev.kdf !== 0 && prev.kdf !== 1)) return false;
  if (prev.kdf === 1) return next.kdf !== 1 || next.kdfIterations < prev.kdfIterations || next.kdfMemory < prev.kdfMemory;
  return next.kdf === 0 && next.kdfIterations < prev.kdfIterations;
}

export async function argon2id(password, salt, { iterations, memory, parallelism }) {
  if (!globalThis.hashwasm) { // loaded on demand so PBKDF2 accounts never pay for it
    await new Promise((resolve, reject) =>
      document.head.append(Object.assign(document.createElement('script'), { src: 'vendor/argon2.umd.min.js', onload: resolve, onerror: reject })));
  }
  return globalThis.hashwasm.argon2id({
    password, salt, iterations, memorySize: memory * 1024,
    parallelism, hashLength: 32, outputType: 'binary',
  });
}

export async function makeMasterKey(password, email, kdf) {
  checkKdf(kdf);
  const salt = te.encode(email.trim().toLowerCase());
  if (kdf.kdf === 0) {
    const k = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: kdf.kdfIterations }, k, 256));
  }
  if (kdf.kdf === 1) {
    return argon2id(password, await sha256(salt), { iterations: kdf.kdfIterations, memory: kdf.kdfMemory, parallelism: kdf.kdfParallelism });
  }
  throw new Error(`Unsupported KDF ${kdf.kdf}`);
}

export async function passwordHash(masterKey, password) {
  const k = await subtle.importKey('raw', masterKey, 'PBKDF2', false, ['deriveBits']);
  return b64(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode(password), iterations: 1 }, k, 256));
}

// HKDF-Expand only (Bitwarden skips the extract step), one 32-byte block each for enc and mac.
export const stretch = async (mk) => concat(await hmac(mk, concat(te.encode('enc'), [1])), await hmac(mk, concat(te.encode('mac'), [1])));

// --- EncString (type 2: AES-256-CBC + HMAC-SHA256; type 4: RSA-OAEP-SHA1) ---

// Imported CryptoKeys per key object: a vault decrypt reuses the same few keys thousands of times.
const keyCache = new WeakMap();
function cryptoKeys(key) {
  if (!keyCache.has(key)) keyCache.set(key, Promise.all([
    subtle.importKey('raw', key.slice(0, 32), 'AES-CBC', false, ['encrypt', 'decrypt']),
    subtle.importKey('raw', key.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
  ]));
  return keyCache.get(key);
}

export async function decrypt(s, key) {
  const [type, rest] = [s.slice(0, s.indexOf('.')), s.slice(s.indexOf('.') + 1)];
  if (type !== '2') throw new Error(`Unsupported EncString type ${type}`);
  const [iv, ct, mac] = rest.split('|').map(unb64);
  const [aes, hmacKey] = await cryptoKeys(key);
  if (!(await subtle.verify('HMAC', hmacKey, mac, concat(iv, ct)))) throw new Error('MAC mismatch');
  return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, aes, ct));
}
const decStr = async (s, key) => (s ? td.decode(await decrypt(s, key)) : '');

export async function encrypt(data, key, binary = false) {
  if (typeof data === 'string') data = te.encode(data);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const [aes, hmacKey] = await cryptoKeys(key);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv }, aes, data));
  const mac = await subtle.sign('HMAC', hmacKey, concat(iv, ct));
  if (binary) return new Blob([new Uint8Array([2]), iv, mac, ct], { type: 'application/octet-stream' });
  return `2.${b64(iv)}|${b64(ct)}|${b64(mac)}`;
}

async function rsaDecrypt(s, pkcs8) {
  if (!s.startsWith('4.')) throw new Error(`Unsupported org key type ${s[0]}`);
  const k = await subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'RSA-OAEP' }, k, unb64(s.slice(2))));
}

// --- API ----------------------------------------------------------------

async function post(url, body, headers = {}) {
  const r = await fetch(url, { redirect: 'error', credentials: 'omit', cache: 'no-store', method: 'POST', headers: { ...CLIENT, ...headers }, body });
  return { ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) };
}

export async function prelogin(server, email) {
  const { identity, api } = urls(server);
  for (const base of [identity, api]) {
    const r = await post(`${base}/accounts/prelogin`, JSON.stringify({ email }), { 'Content-Type': 'application/json' });
    if (r.ok) return { kdf: r.json.kdf, kdfIterations: r.json.kdfIterations, kdfMemory: r.json.kdfMemory, kdfParallelism: r.json.kdfParallelism };
  }
  throw new Error('Could not reach the server (prelogin failed)');
}

const tokens = (j) => ({ access: j.access_token, refresh: j.refresh_token, expires: Date.now() + j.expires_in * 1000 });

// Two-step login methods Ward can finish, by Bitwarden's provider number, in the order Ward offers them. Duo (2)
// needs a redirect through Duo's site and is not supported; recovery codes belong in the web vault.
export const TWO_STEP = { 7: 'Security key', 3: 'YubiKey', 0: 'Authenticator app', 1: 'Email' };
const TWO_STEP_ORDER = [7, 3, 0, 1];

// What login needs from the master password, derived once: the server hash and the key that opens the vault key.
// Kept (memory only) while a two-step login waits, so the popup can close and reopen without asking again.
// pinned: the KDF stored from an earlier login to this vault; a weaker one from the server is refused.
export async function loginKeys(server, email, password, pinned) {
  const kdf = checkKdf(await prelogin(server, email));
  if (kdfWeaker(kdf, pinned)) throw new Error('The server now asks for weaker key derivation settings than this vault used before. If you lowered them on purpose, remove the vault and add it again.');
  const mk = await makeMasterKey(password, email, kdf);
  return { kdf, hash: await passwordHash(mk, password), key: await stretch(mk) };
}

// code: {kind: '2fa', provider, value} or {kind: 'device', value} on a later attempt, after an error with .need
// ('2fa', with .providers [{id, data}] usable by Ward, or 'device').
// remember: the twoFactorToken an earlier 2FA login returned, tried before asking for a code.
export async function loginWith(server, email, keys, deviceId, code, remember) {
  const body = new URLSearchParams({
    grant_type: 'password', username: email, password: keys.hash, scope: 'api offline_access',
    client_id: 'browser', deviceType: '2', deviceIdentifier: deviceId, deviceName: 'chrome',
  });
  if (code?.kind === '2fa') body.append('twoFactorToken', code.value), body.append('twoFactorProvider', String(code.provider ?? 0)), body.append('twoFactorRemember', '1');
  else if (remember) body.append('twoFactorToken', remember), body.append('twoFactorProvider', '5'); // 5 = remember; a stale one gets the 2FA prompt again
  if (code?.kind === 'device') body.append('newDeviceOtp', code.value);
  const authEmail = b64u(te.encode(email));
  const r = await post(`${urls(server).identity}/connect/token`, body, { 'Content-Type': 'application/x-www-form-urlencoded', 'Auth-Email': authEmail });
  const j = r.json;
  if (!r.ok) {
    const offered = j.TwoFactorProviders2 || j.twoFactorProviders2;
    if (offered && typeof offered === 'object') {
      const providers = TWO_STEP_ORDER.filter((id) => String(id) in offered).map((id) => ({ id, data: offered[id] ?? null }));
      if (!providers.length) throw new Error('This account only has two-step methods Ward can\'t use yet (Duo). Add an authenticator app, email or security key in the web vault.');
      throw Object.assign(new Error('Two-step login'), { need: '2fa', providers });
    }
    if (/new device/i.test(JSON.stringify(j))) throw Object.assign(new Error('Code emailed to you'), { need: 'device' });
    throw new Error(j.ErrorModel?.Message || j.errorModel?.message || j.message || j.error_description || `Login failed (${r.status})`);
  }
  const protectedKey = j.Key || j.key;
  return { kdf: keys.kdf, protectedKey, userKey: await decrypt(protectedKey, keys.key), tokens: tokens(j), twoFactorToken: j.TwoFactorToken || j.twoFactorToken };
}

export async function login(server, email, password, deviceId, code, remember, pinned) {
  return loginWith(server, email, await loginKeys(server, email, password, pinned), deviceId, code, remember);
}

// Asks the server to email the two-step code (the email method). keys: from loginKeys.
export async function sendEmailCode(server, email, keys, deviceId) {
  const r = await post(`${urls(server).api}/two-factor/send-email-login`, JSON.stringify({ email, masterPasswordHash: keys.hash, deviceIdentifier: deviceId }),
    { 'Content-Type': 'application/json' });
  if (!r.ok) throw new Error(r.json?.ErrorModel?.Message || r.json?.message || `Could not send the code (${r.status})`);
}

export async function unlock(password, email, kdf, protectedKey) {
  try {
    return await decrypt(protectedKey, await stretch(await makeMasterKey(password, email, kdf)));
  } catch (e) {
    if (e.message === 'MAC mismatch') throw new Error('Wrong master password');
    throw e;
  }
}

export async function refresh(server, refreshToken) {
  const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: 'browser', refresh_token: refreshToken });
  const r = await post(`${urls(server).identity}/connect/token`, body, { 'Content-Type': 'application/x-www-form-urlencoded' });
  if (!r.ok) throw new Error(r.status === 400 || r.status === 401 ? 'Session expired; log in again with Add vault using the same server and email' : `Token refresh failed (${r.status})`);
  return { ...tokens(r.json), refresh: r.json.refresh_token || refreshToken };
}

// s: {server, tokens, onTokens(tokens)}; refreshes the access token when it is about to expire.
export async function api(s, path, method = 'GET', body) {
  if (Date.now() > s.tokens.expires - 60e3) await s.onTokens?.((s.tokens = await refresh(s.server, s.tokens.refresh)));
  const r = await fetch(urls(s.server).api + path, {
    redirect: 'error', credentials: 'omit', cache: 'no-store',
    method, body: body && JSON.stringify(body),
    headers: { ...CLIENT, Authorization: `Bearer ${s.tokens.access}`, ...(body && { 'Content-Type': 'application/json' }) },
  });
  if (!r.ok) throw new Error(`${method} ${path} failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const text = await r.text(); // some calls (delete) answer with an empty body
  return text && JSON.parse(text);
}

// --- vault --------------------------------------------------------------

// Item types as in Bitwarden: 1 login, 2 secure note, 3 card, 4 identity, 5 SSH key.
export const CARD_FIELDS = ['cardholderName', 'brand', 'number', 'expMonth', 'expYear', 'code'];
export const IDENTITY_FIELDS = ['title', 'firstName', 'middleName', 'lastName', 'address1', 'address2', 'address3', 'city', 'state',
  'postalCode', 'country', 'company', 'email', 'phone', 'ssn', 'username', 'passportNumber', 'licenseNumber'];
export const SSH_FIELDS = ['privateKey', 'publicKey', 'keyFingerprint'];
// Per user and per share, so they can change without moving revisionDate: list entries re-read them on every sync.
const placed = (c) => ({ archivedDate: c.archivedDate || undefined, fav: c.favorite || undefined, folder: c.folderId || undefined,
  cols: c.collectionIds?.length ? c.collectionIds : undefined, org: c.organizationId || undefined });
const nonEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null));
// Brand from the card number's prefix, with Bitwarden's brand names.
export function cardBrand(number) {
  const n = String(number || '').replace(/\D/g, '');
  if (/^4/.test(n)) return 'Visa';
  if (/^(5[1-5]|2(2[2-9]|[3-6]\d|7[01]|720))/.test(n)) return 'Mastercard';
  if (/^3[47]/.test(n)) return 'Amex';
  if (/^(6011|65|64[4-9]|622)/.test(n)) return 'Discover';
  if (/^3(0[0-5]|[68])/.test(n)) return 'Diners Club';
  if (/^35(2[89]|[3-8])/.test(n)) return 'JCB';
  if (/^(5018|5020|5038|6304|6759|676[1-3])/.test(n)) return 'Maestro';
  if (/^62/.test(n)) return 'UnionPay';
  return n ? 'Other' : '';
}
// Created on first sort: the first Intl object loads locale data, which a popup or worker start shouldn't wait for.
let collatorObj;
const collator = { compare: (a, b) => (collatorObj ||= new Intl.Collator()).compare(a, b) };
// Custom fields (Bitwarden's text 0, hidden 1, checkbox 2 and linked 3 fields), as { type, name, value, linkedId? }.
const decFields = (c, key) => (c.fields?.length ? Promise.all(c.fields.map(async (f) => ({ type: f.type ?? 0,
  name: await decStr(f.name, key), value: await decStr(f.value, key), ...(f.linkedId != null && { linkedId: f.linkedId }) }))) : undefined);
export async function organizationKeys(profile, userKey) {
  const priv = profile.privateKey && (await decrypt(profile.privateKey, userKey)), keys = {};
  for (const o of profile.organizations || []) if (o.key) keys[o.id] = await rsaDecrypt(o.key, priv);
  return keys;
}
// prev: Map of id -> earlier result; entries whose revisionDate is unchanged are reused instead of decrypted again.
// full: also decrypt custom fields (an item opened in the popup; the list never needs them, so a sync skips them).
export async function decryptVault(sync, userKey, prev, full) {
  const orgKeys = await organizationKeys(sync.profile, userKey);
  const out = await Promise.all(sync.ciphers.filter((c) => [1, 2, 3, 4, 5].includes(c.type) && !c.deletedDate).map(async (c) => {
    // Archive, favorite and folder are per user (Vaultwarden keeps them apart from the cipher).
    const where = placed(c), old = prev?.get(c.id);
    if (old?.rev === c.revisionDate) return withDomains(Object.entries(where).every(([k, v]) => String(old[k]) === String(v)) ? old
      : { ...old, ...where, ...(old.raw && { raw: c }) });
    try {
      const key = c.key ? await decrypt(c.key, orgKeys[c.organizationId] || userKey) : orgKeys[c.organizationId] || userKey;
      if (c.type !== 1) { // Ward: secure notes, cards, identities. uris: [] keeps them out of every site match.
        const [name, notes] = await Promise.all([c.name, c.notes].map((x) => decStr(x, key)));
        const base = { id: c.id, rev: c.revisionDate, type: c.type, raw: c, key, name, notes, uris: [],
          ...where, reprompt: c.reprompt === 1 || undefined, viewPassword: c.viewPassword === false ? false : undefined, fields: full ? await decFields(c, key) : undefined };
        const dec = async (obj, fields) => nonEmpty(Object.fromEntries(await Promise.all(fields.map(async (k) => [k, await decStr(obj?.[k], key)]))));
        if (c.type === 3) return { ...base, card: await dec(c.card, CARD_FIELDS) };
        if (c.type === 4) return { ...base, identity: await dec(c.identity, IDENTITY_FIELDS) };
        // the private key is decrypted only when the item is opened: list entries never hold it
        if (c.type === 5) return { ...base, sshKey: await dec(c.sshKey, full ? SSH_FIELDS : SSH_FIELDS.slice(1)) };
        return base;
      }
      const l = c.login || {};
      const [name, notes, username, password, totp, ...uris] = await Promise.all(
        [c.name, c.notes, l.username, l.password, l.totp, ...(l.uris || []).map((u) => u.uri)].map((x) => decStr(x, key)));
      const passkeys = l.fido2Credentials?.length ? await Promise.all(l.fido2Credentials.map(async (f) =>
        ({ ...Object.fromEntries(await Promise.all(PASSKEY_FIELDS.map(async (k) => [k, await decStr(f[k], key)]))),
          creationDate: typeof f.creationDate === 'string' ? f.creationDate : undefined }))) : undefined; // plain text in the cipher; the details show it
      const m = l.uris?.some((u) => u.match != null) ? l.uris.map((u) => u.match) : undefined; // per-URI match type, when any is set
      // full: the password history too (old passwords, newest first), for the details
      const history = full && c.passwordHistory?.length ? await Promise.all(c.passwordHistory.map(async (p) =>
        ({ password: await decStr(p.password, key), at: typeof p.lastUsedDate === 'string' ? p.lastUsedDate : undefined }))) : undefined;
      return withDomains({ id: c.id, rev: c.revisionDate, raw: c, key, name, notes, username, password, totp, uris, m, passkeys, history,
        fields: full ? await decFields(c, key) : undefined, ...where, reprompt: c.reprompt === 1 || undefined, viewPassword: c.viewPassword === false ? false : undefined }); // undefined keeps the cached JSON small
    } catch (e) {
      console.warn('Skipping undecryptable item', c.id, e);
    }
  }));
  return out.filter(Boolean).sort((a, b) => collator.compare(a.name, b.name) || collator.compare(a.username, b.username));
}

// item: a decryptVault() entry to edit, or null to create. Starts from the synced (still encrypted) cipher so
// fields this client doesn't show (passkeys, attachments, history) are sent back untouched.
// v.fields: [{ type, name, value, linkedId?, keep? }] replaces the custom fields; keep: the index of a stored field
// whose value goes back as it was (a hidden value an organization keeps out of view). Without v.fields they are kept.
async function encFields(c, v, key) {
  if (v.fields == null) return;
  if (!Array.isArray(v.fields)) throw new Error('Custom fields are invalid');
  const old = Array.isArray(c.fields) ? c.fields : [];
  const e = (x) => (x == null || x === '' ? null : encrypt(String(x), key));
  const out = await Promise.all(v.fields.map(async (f) => {
    const type = [0, 1, 2, 3].includes(f?.type) ? f.type : 0;
    if (type === 3 && !Number.isInteger(f.linkedId)) throw new Error('A linked field has no target');
    return { type, name: await e(f.name), value: f.keep != null ? old[f.keep]?.value ?? null : type === 3 ? null : await e(type === 2 ? String(f.value === true || f.value === 'true') : f.value),
      linkedId: type === 3 ? f.linkedId : null };
  }));
  c.fields = out.length ? out : null;
}
// Ward: notes, cards, identities and SSH keys. v: { type, name, notes, card?, identity?, sshKey?, fields? }; fields this client doesn't
// show (attachments, password history) are sent back untouched, as for logins.
async function saveOther(s, userKey, item, v, type) {
  if (item?.raw?.edit === false) throw new Error('This item is read-only');
  if (item && (!item.raw || typeof item.raw !== 'object' || !item.id)) throw new Error('Item data is incomplete; sync and try again');
  const key = item?.key || userKey;
  const e = (x) => (x ? encrypt(String(x), key) : null);
  const c = item ? structuredClone(item.raw) : { type, organizationId: null, folderId: null, favorite: false, reprompt: 0 };
  c.name = await e(v.name);
  c.notes = await e(v.notes);
  const enc = async (fields, values, old) => ({ ...(old || {}), ...Object.fromEntries(await Promise.all(fields.map(async (k) => [k, await e(values?.[k])]))) });
  if (type === 2) c.secureNote = { type: 0, ...(c.secureNote || {}) };
  if (type === 3) c.card = await enc(CARD_FIELDS, { ...v.card, brand: v.card?.brand || cardBrand(v.card?.number) }, c.card);
  if (type === 4) c.identity = await enc(IDENTITY_FIELDS, v.identity, c.identity);
  if (type === 5) c.sshKey = await enc(SSH_FIELDS, v.sshKey, c.sshKey);
  await encFields(c, v, key);
  return send(s, item, c);
}
async function send(s, item, c) {
  if (c.attachments) c.attachments2 = Object.fromEntries(c.attachments.map((a) => [a.id, { fileName: a.fileName, key: a.key }]));
  delete c.attachments;
  c.encryptedFor = JSON.parse(td.decode(unb64u(s.tokens.access.split('.')[1]))).sub; // user id from the JWT
  if (!item) return api(s, '/ciphers', 'POST', c);
  c.lastKnownRevisionDate = c.revisionDate;
  return api(s, `/ciphers/${item.id}`, 'PUT', c);
}

export async function saveCipher(s, userKey, item, v) {
  const type = item?.raw?.type ?? v?.type ?? 1;
  if ([2, 3, 4, 5].includes(type)) return saveOther(s, userKey, item, v, type);
  if (item?.raw?.edit === false) throw new Error('This login is read-only');
  if (item && (!item.raw || typeof item.raw !== 'object' || !item.id)) throw new Error('Login data is incomplete; sync and try again');
  if (!v || !Array.isArray(v.uris)) throw new Error('Login URLs are invalid');
  const key = item?.key || userKey;
  const e = (x) => (x ? encrypt(x, key) : null);
  const c = item ? structuredClone(item.raw) : { type: 1, organizationId: null, folderId: null, favorite: false, reprompt: 0, login: {} };
  c.login ||= {};
  const now = new Date().toISOString();
  if (item?.password && item.password !== v.password) {
    c.passwordHistory = [{ password: c.login.password, lastUsedDate: now }, ...(c.passwordHistory || [])].slice(0, 5);
    c.login.passwordRevisionDate = now;
  }
  c.name = await e(v.name);
  c.notes = await e(v.notes);
  Object.assign(c.login, { username: await e(v.username), password: await e(v.password), totp: await e(v.totp) });
  if (v.match != null && (!Array.isArray(v.match) || v.match.length !== v.uris.length || !v.match.every(validMatch)))
    throw new Error('Login match types are invalid');
  v.uris.forEach((u, n) => { if (v.match?.[n] === 4 && !compileRegex(u)) throw new Error(`Not a valid regular expression: ${u}`); });
  c.login.uris = await Promise.all(v.uris.map(async (u, n) => {
    const i = item?.uris.indexOf(u) ?? -1; // without v.match, an edited URL keeps the match type of the one in its place
    return {
      uri: await encrypt(u, key),
      uriChecksum: await encrypt(b64(await sha256(u)), key), // official clients drop a URI whose checksum doesn't match
      match: v.match ? v.match[n] : item?.raw.login?.uris?.[i >= 0 ? i : n]?.match ?? null,
    };
  }));
  // one passkey per login, as in the official clients: saving one replaces the old
  if (v.passkey) c.login.fido2Credentials = [{
    ...Object.fromEntries(await Promise.all(PASSKEY_FIELDS.map(async (k) => [k, await e(v.passkey[k])]))), creationDate: v.passkey.creationDate }];
  delete c.login.uri; // legacy single-URI field; the server would append it to uris
  await encFields(c, v, key);
  return send(s, item, c);
}

// Moves an item to the trash, as the official clients' Delete does (restorable there for 30 days).
export const deleteCipher = (s, id) => api(s, `/ciphers/${id}/delete`, 'PUT');
// Ward: archiving keeps an item but takes it out of the lists, search and autofill. Both answer with the cipher.
export const archiveCipher = (s, id) => api(s, `/ciphers/${id}/archive`, 'PUT');
export const unarchiveCipher = (s, id) => api(s, `/ciphers/${id}/unarchive`, 'PUT');

// The list includes ICANN and private suffixes (for example github.io and pages.dev). vendor/psl.sh stores the rules
// in lookup form (ASCII, lowercase, by kind), so building the sets is all that's left; done on first use.
let pslRules;
const ruleSet = (text) => new Set(text.trim().split('\n'));
const psl = () => pslRules || (pslRules = { exact: ruleSet(PSL_EXACT), wildcard: ruleSet(PSL_WILDCARD), exception: ruleSet(PSL_EXCEPTION) });

// Base domains computed ahead (stored with each cached login as d, and with the equivalent domain groups) carry
// the suffix list they came from; after a list update they are ignored and recomputed.
export const DOMAINS_VERSION = `${PSL_DATE}-web`;
const withDomains = (i) => (i.uris?.length && i.dv !== DOMAINS_VERSION ? { ...i, d: i.uris.map((u) => domainOf(u)), dv: DOMAINS_VERSION } : i);

// Pure string -> string lookups repeated for every saved URL on every match: remembered (bounded, cleared when full).
const memo = (fn, max = 20000) => {
  const m = new Map();
  return (k) => {
    let v = m.get(k);
    if (v === undefined) {
      if (m.size >= max) m.clear();
      m.set(k, (v = fn(k)));
    }
    return v;
  };
};

// A host URL would leave as it is (lowercased): ASCII letters, digits and hyphens in non-empty labels of at most 63,
// no punycode (xn--, which URL validates), and a last label that starts with a letter (URL parses hosts ending in a
// number as IPv4). Anything else goes through URL. Saves two URL parses per saved URI on every popup open.
const PLAIN_HOST = /^(?=.{1,253}$)(?!.*(?:^|\.)xn--)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*$/i;
const plainHost = (h) => PLAIN_HOST.test(h) && /[a-z]/i.test(h[h.lastIndexOf('.') + 1] || '');
// The host of an http(s) or schemeless URI without a port or user info, the way toURL(u).hostname would give it.
const PLAIN_URI = /^(?:https?:\/\/)?([^/?#:@\\\s%]+)(?:[/?#]|$)/i;
const plainUriHost = (u) => {
  const m = PLAIN_URI.exec(u);
  return m && plainHost(m[1]) ? m[1].toLowerCase() : null;
};

const normalizeHost = (host) => {
  let value = String(host || '').trim();
  if (plainHost(value)) return value.toLowerCase();
  try {
    // URL.hostname applies IDNA (for example bücher.de -> xn--bcher-kva.de)
    // consistently for both saved URIs and page origins.
    if (value && !value.includes('/') && !value.startsWith('[')) value = new URL(`https://${value}`).hostname;
  } catch {}
  return value.toLowerCase().replace(/\.$/, '');
};
const ipHost = (host) => /^[\d.]+$/.test(host) || host.includes(':');
const suffixLength = (host) => {
  const labels = normalizeHost(host).split('.'), rules = psl();
  let best = 1;
  for (let i = 0; i < labels.length; i++) {
    const rule = labels.slice(i).join('.');
    if (rules.exception.has(rule)) return labels.length - i - 1;
    if (rules.exact.has(rule)) best = Math.max(best, labels.length - i);
    if (i > 0 && rules.wildcard.has(labels.slice(i).join('.'))) best = Math.max(best, labels.length - i + 1);
  }
  return best;
};

export function isPublicSuffix(host) {
  host = normalizeHost(host);
  return !!host && !ipHost(host) && host.split('.').length === suffixLength(host);
}

// WebAuthn related origins (L3 5.11.1): may `origin` use an rpId whose /.well-known/webauthn returned `json`?
// Like Chrome, only the first 5 distinct registrable-domain labels in the list count.
export function relatedOrigin(json, origin) {
  const seen = new Set();
  for (const o of Array.isArray(json?.origins) ? json.origins : []) {
    let u;
    try { u = new URL(o); } catch { continue; }
    const host = normalizeHost(u.hostname);
    if (!host || ipHost(host) || isPublicSuffix(host)) continue;
    const label = baseDomain(host).split('.')[0];
    if (seen.size >= 5 && !seen.has(label)) continue;
    if (u.origin === origin) return true;
    seen.add(label);
  }
  return false;
}

const baseDomainOf = memo((raw) => {
  const host = normalizeHost(raw);
  if (!host || ipHost(host)) return host;
  const p = host.split('.'), suffix = suffixLength(host);
  return p.length <= suffix ? host : p.slice(-(suffix + 1)).join('.');
});
export const baseDomain = (host) => baseDomainOf(String(host ?? ''));

// Reject explicit non-http(s) schemes (ssh://, ftp://, postgres://, androidapp://, mailto:, etc.) while allowing
// schemeless hosts with ports (localhost:8080, example.com:8443/login).
const NON_WEB_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;
const toURL = (u) => new URL(/^[a-z][\w+.-]*:\/\//i.test(u) ? u : `https://${u}`);
const webURL = (u) => {
  if (typeof u !== 'string' || !u) return null;
  if (NON_WEB_SCHEME.test(u) && !/^https?:\/\//i.test(u)) return null;
  try {
    const parsed = toURL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
};

// Reject patterns prone to catastrophic backtracking (ReDoS): overlong patterns, backreferences, lookarounds,
// nested quantifiers on quantified/alternating groups, and excessive unbounded quantifiers.
function safeRegex(p) {
  if (typeof p !== 'string' || !p || p.length > 512) return false;
  const stack = [{ q: false, a: false }];
  let inClass = false, lastClosed = null, prevQuant = false, unbounded = 0;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '\\') {
      const next = p[++i];
      if (!next) return false;
      if (!inClass && ((next >= '1' && next <= '9') || next === 'k')) return false; // backreference
      lastClosed = null; prevQuant = false; continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; lastClosed = null; prevQuant = false; continue; }
    if (ch === '(') {
      if (p[i + 1] === '?' && /[=!<]/.test(p[i + 2] || '')) return false; // lookaround
      stack.push({ q: false, a: false });
      lastClosed = null; prevQuant = false; continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) return false;
      const done = stack.pop();
      if (done.q) stack[stack.length - 1].q = true;
      lastClosed = done; prevQuant = false; continue;
    }
    if (ch === '|') { stack[stack.length - 1].a = true; lastClosed = null; prevQuant = false; continue; }
    if (ch === '+' || ch === '*' || ch === '{') {
      let repeat = true, isUnbounded = ch !== '{';
      if (ch === '{') {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(p.slice(i));
        if (!m) { lastClosed = null; prevQuant = false; continue; }
        i += m[0].length - 1;
        const hi = m[2] === undefined ? Number(m[1]) : m[2] === '' ? Infinity : Number(m[2]);
        repeat = hi > 1;
        isUnbounded = hi === Infinity || hi > 32;
      }
      if (p[i + 1] === '?') i++; // lazy modifier
      if (repeat) {
        if (prevQuant) return false;
        if (lastClosed && (lastClosed.q || lastClosed.a)) return false; // nested quantifier
        stack[stack.length - 1].q = true;
        if (isUnbounded && ++unbounded > 6) return false;
        prevQuant = true;
      }
      lastClosed = null; continue;
    }
    if (ch === '?') { lastClosed = null; prevQuant = false; continue; }
    lastClosed = null; prevQuant = false;
  }
  return !inClass && stack.length === 1;
}
const compileRegex = memo((u) => {
  if (!safeRegex(u)) return null;
  try { return new RegExp(u, 'i'); } catch { return null; }
});

const domainOfUrl = memo((u) => {
  try {
    const fast = plainUriHost(u);
    if (fast) return baseDomain(fast);
    const parsed = webURL(u);
    return parsed ? baseDomain(parsed.hostname) : null;
  } catch {
    return null;
  }
});
export const domainOf = (u) => domainOfUrl(String(u));

// groups: lists of domains the server treats as one site (sync.domains). Returns domain -> every domain it equals.
// groups: raw lists of domains (sync.domains), or { v: DOMAINS_VERSION, groups } with base domains already worked
// out (storeSync stores that form).
export function equivalents(groups) {
  const ready = groups && !Array.isArray(groups) && groups.v === DOMAINS_VERSION;
  if (groups && !Array.isArray(groups)) groups = groups.groups;
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    a = find(a); b = find(b);
    if (a !== b) parent.set(b, a);
  };
  for (const group of groups || []) {
    if (!Array.isArray(group)) continue;
    const domains = ready ? group.filter((d) => typeof d === 'string' && d) : group.map(domainOf).filter(Boolean);
    for (const d of domains) find(d);
    for (const d of domains.slice(1)) union(domains[0], d);
  }
  const components = new Map();
  for (const d of parent.keys()) {
    const root = find(d), set = components.get(root) || new Set();
    set.add(d); components.set(root, set);
  }
  const out = new Map();
  for (const set of components.values()) for (const d of set) out.set(d, set);
  return out;
}

// Per saved URI, its match type as in Bitwarden: 0 base domain (or an equivalent one), 1 host (with port),
// 2 starts with, 3 exact, 4 regular expression, 5 never; null uses the default (Settings > Matching; base domain
// unless changed). As in Bitwarden, the default lives in this browser, not in the vault.
export const MATCH_TYPES = ['Base domain', 'Host', 'Starts with', 'Exact', 'Regular expression', 'Never'];
export const DEFAULT_MATCHES = [0, 1, 2, 3]; // choices for the default: regex needs a pattern, never would hide everything
const validMatch = (m) => m === null || (Number.isInteger(m) && m >= 0 && m < MATCH_TYPES.length);
let defaultMatch = 0;
export const setDefaultMatch = (m) => (defaultMatch = DEFAULT_MATCHES.includes(m) ? m : 0);
export const getDefaultMatch = () => defaultMatch;

// Ward: Settings > Autofill > Blocked sites, host names kept in this browser. Each also covers its subdomains, as a
// `*://*.host/*` match pattern does; anything that isn't a plain host name is ignored.
export const blockedSites = (list) => (Array.isArray(list) ? list : []).filter((h) => typeof h === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(h));
export function siteBlocked(list, url) {
  if (!list.length) return false;
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  return list.some((b) => host === b || host.endsWith(`.${b}`));
}
// Ward: sign-in cards in a trusted app (Settings > Autofill > Sign-in cards; none trusted until the user adds one). Such a page marks a
// form with data-ward-site="adp.com" and Ward matches its logins against that site instead of the page. Honored only
// in the top frame of one of these origins; anywhere else the attribute means nothing (a phishing page can't name a bank).
export const CARD_APPS = [];
export const cardApps = (list) => (Array.isArray(list) ? list : CARD_APPS).filter((o) => typeof o === 'string' && /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/.test(o));
// The URL a card's claimed site matches as: https://<host>/, or null for anything that isn't a plain host name.
export const siteUrl = (site) => (typeof site === 'string' && site.length < 254 && plainHost(site.toLowerCase()) && site.includes('.') ? `https://${site.toLowerCase()}/` : null);

// Ward: a plain-http page only matches URIs saved with an explicit http:// scheme, or schemeless URIs for local
// hosts (IP literals, localhost, .local/.lan/.home.arpa/.internal). Otherwise an on-path attacker could downgrade
// or inject http://anything.bank.com and have the bank's https login offered and filled there.
const LOCAL_HOST = /^(localhost|\[[0-9a-f:.]+\]|\d{1,3}(\.\d{1,3}){3})$|\.(local|lan|home\.arpa|internal|localhost)$/i;
export const isLocalHost = (host) => LOCAL_HOST.test(host) || !String(host).includes('.');
export function httpAllowed(u) {
  if (/^http:\/\//i.test(u)) return true;
  if (/^[a-z][\w+.-]*:\/\//i.test(u)) return false; // https:// or any other explicit scheme
  try { return LOCAL_HOST.test(toURL(u).hostname); } catch { return false; }
}

// The page side of matching, worked out once per page rather than once per item.
const pageOf = (url) => {
  let page;
  try { page = new URL(url); } catch { return null; }
  return { url, page, site: baseDomain(page.hostname), plainHttp: page.protocol === 'http:' };
};

export function matches(item, url, equiv) {
  const p = item && Array.isArray(item.uris) && pageOf(url);
  return !!p && matchesPage(item, p, equiv);
}

function matchesPage(item, { url, page, site, plainHttp }, equiv) {
  const known = item.dv === DOMAINS_VERSION && Array.isArray(item.d) && item.d.length === item.uris.length ? item.d : null;
  return item.uris.some((u, n) => {
    try {
      if (plainHttp && !httpAllowed(u)) return false;
      switch (item.m?.[n] ?? defaultMatch) {
        case 0: { const d = known ? known[n] : domainOf(u); return !!d && (d === site || !!equiv?.get(site)?.has(d)); }
        case 1: { const s = webURL(u); return !!s && s.host === page.host; }
        case 2: { const s = webURL(u); return !!s && s.origin === page.origin && (url.startsWith(u) || page.href.startsWith(s.href)); } // Ward: same origin first
        case 3: return url === u;
        case 4: { const re = url.length <= 4096 && compileRegex(u); return !!re && re.test(url); }
        default: return false;
      }
    } catch {
      return false;
    }
  });
}

// The logins for a page, best first: last used (used: {'account:cipher': time}), then vault order (rank).
export function forSite(items, url, equiv, rank, used = {}) {
  const p = pageOf(url);
  if (!p || !Array.isArray(items)) return [];
  return items.filter((i) => i && Array.isArray(i.uris) && matchesPage(i, p, typeof equiv === 'function' ? equiv(i) : equiv))
    .sort((x, y) => (used[`${y.a}:${y.id}`] || 0) - (used[`${x.a}:${x.id}`] || 0) || rank(x.a) - rank(y.a));
}

// --- passkeys (WebAuthn, ES256 only) --------------------------------------
// Stored as the official clients store them (login.fido2Credentials, every field an EncString), so a passkey made here
// works there and back. Requests and results use the WebAuthn JSON shapes: binary values are base64url strings.

const PASSKEY_FIELDS = ['credentialId', 'keyType', 'keyAlgorithm', 'keyCurve', 'keyValue', 'rpId', 'rpName', 'userHandle',
  'userName', 'userDisplayName', 'counter', 'discoverable'];
export const b64u = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => unb64(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
// Official clients give passkeys they create a GUID id and imported ones 'b64.' + base64url.
export const credIdBytes = (id) =>
  id.startsWith('b64.') ? unb64u(id.slice(4)) : Uint8Array.from(id.replace(/-/g, '').match(/../g), (x) => parseInt(x, 16));
const cborBytes = (b) => concat(b.length < 24 ? [0x40 + b.length] : b.length < 256 ? [0x58, b.length] : [0x59, b.length >> 8, b.length & 255], b);
const cborText = (s) => concat([0x60 + s.length], te.encode(s)); // short ASCII keys only
const toJSON = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? b64u(v) : v]));
const clientData = (type, o, origin) => te.encode(JSON.stringify({ type, challenge: o.challenge, origin, crossOrigin: false }));
// The signature counter stays 0 (allowed by WebAuthn), so signing in never writes to the vault.
const authData = async (rpId, flags, extra = []) => concat(await sha256(rpId), [flags, 0, 0, 0, 0], extra);
const UP_UV_BE_BS = 0x1d, AT = 0x40; // user present + verified, backup eligible + backed up (synced), attested data

// WebCrypto signs ECDSA as r|s; WebAuthn wants DER.
function der(sig) {
  const int = (b) => {
    let i = 0;
    while (i < b.length - 1 && !b[i]) i++;
    b = b.slice(i);
    return concat([2, b.length + (b[0] >> 7)], b[0] >> 7 ? [0] : [], b);
  };
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)));
  return concat([0x30, body.length], body);
}

// o: PublicKeyCredentialCreationOptions as JSON. Returns the passkey to store and the result for the page.
export async function passkeyCreate(o, origin, rpId) {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const id = crypto.randomUUID(), rawId = credIdBytes(id);
  const pub = new Uint8Array(await subtle.exportKey('raw', kp.publicKey)); // 04 | x | y
  const cose = concat([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32], pub.slice(1, 33), [0x22, 0x58, 32], pub.slice(33)); // EC2, ES256, P-256
  const auth = await authData(rpId, UP_UV_BE_BS | AT, concat(new Uint8Array(16), [0, rawId.length], rawId, cose)); // zero AAGUID
  const att = concat([0xa3], cborText('fmt'), cborText('none'), cborText('attStmt'), [0xa0], cborText('authData'), cborBytes(auth));
  const passkey = {
    credentialId: id, keyType: 'public-key', keyAlgorithm: 'ECDSA', keyCurve: 'P-256', keyValue: b64u(await subtle.exportKey('pkcs8', kp.privateKey)),
    rpId, rpName: o.rp.name, userHandle: o.user.id, userName: o.user.name, userDisplayName: o.user.displayName,
    counter: '0', discoverable: 'true', creationDate: new Date().toISOString(),
  };
  const response = toJSON({
    clientDataJSON: clientData('webauthn.create', o, origin), attestationObject: att, authenticatorData: auth,
    publicKey: await subtle.exportKey('spki', kp.publicKey), publicKeyAlgorithm: -7, transports: ['internal', 'hybrid'],
  });
  const ext = o.extensions?.credProps ? { credProps: { rk: true } } : {};
  return { passkey, result: { id: b64u(rawId), rawId: b64u(rawId), type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: ext, response } };
}

// p: a decrypted passkey; o: PublicKeyCredentialRequestOptions as JSON.
export async function passkeyGet(p, o, origin) {
  const auth = await authData(p.rpId, UP_UV_BE_BS);
  const cd = clientData('webauthn.get', o, origin);
  const key = await subtle.importKey('pkcs8', unb64u(p.keyValue), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, concat(auth, await sha256(cd))));
  const id = b64u(credIdBytes(p.credentialId));
  const response = toJSON({ clientDataJSON: cd, authenticatorData: auth, signature: der(sig), userHandle: p.userHandle ? unb64u(p.userHandle) : null });
  return { id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {}, response };
}

// --- TOTP (RFC 6238) ------------------------------------------------------

function base32(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of s.toUpperCase().replace(/[\s=-]/g, '')) {
    const v = A.indexOf(ch);
    if (v < 0) throw new Error('Bad TOTP secret');
    bits += v.toString(2).padStart(5, '0');
  }
  return Uint8Array.from(bits.match(/.{8}/g) || [], (b) => parseInt(b, 2));
}

export async function totp(secret, now = Date.now()) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('Bad TOTP secret');
  let algo = 'SHA-1', digits = 6, period = 30;
  if (/^otpauth:/i.test(secret)) {
    if (!/^otpauth:\/\/totp(?:\/|\?|$)/i.test(secret)) throw new Error('Only TOTP codes are supported');
    const q = new URL(secret).searchParams;
    secret = q.get('secret') || '';
    const algorithm = q.get('algorithm')?.toUpperCase() || 'SHA1';
    algo = { SHA1: 'SHA-1', 'SHA-1': 'SHA-1', SHA256: 'SHA-256', 'SHA-256': 'SHA-256', SHA512: 'SHA-512', 'SHA-512': 'SHA-512' }[algorithm];
    if (!algo) throw new Error('Unsupported TOTP algorithm');
    digits = q.has('digits') ? Number(q.get('digits')) : 6;
    period = q.has('period') ? Number(q.get('period')) : 30;
  }
  if (![6, 8].includes(digits)) throw new Error('Unsupported TOTP digits');
  if (!Number.isSafeInteger(period) || period <= 0 || period > 86400) throw new Error('Bad TOTP period');
  const key = base32(secret);
  if (!key.length) throw new Error('Bad TOTP secret');
  const counter = new Uint8Array(8);
  for (let t = Math.floor(now / 1000 / period), i = 7; i >= 0; i--, t = Math.floor(t / 256)) counter[i] = t & 0xff;
  const h = await hmac(key, counter, algo);
  const o = h[h.length - 1] & 0xf;
  const n = (((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 10 ** digits;
  return { code: String(n).padStart(digits, '0'), remaining: period - (Math.floor(now / 1000) % period), period };
}
