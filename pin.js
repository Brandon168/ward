// PIN unlock (Ward): wraps each open vault's 64-byte user key with AES-256-GCM (AAD = accountId) under a key derived
// from a user-chosen PIN and a random 32-byte salt.
//
// Two modes:
//   session (default, "Require master password on browser restart" ON):
//     PBKDF2-SHA256 (600,000 iterations), stored in chrome.storage.session (`pinUnlock`). RAM-only, never touches disk,
//     preserved across locks (coord.js clearSessionForLock), cleared when the browser quits or the extension reloads.
//   local ("Require master password on browser restart" OFF):
//     Argon2id (64 MiB, 3 passes, 4 lanes), stored in chrome.storage.local (`pinUnlock`). Survives browser restarts,
//     and enforces the same 14-day master password cadence as Touch ID (`passwordAt`, never reset by PIN unlock).
//
// Both modes wipe `pinUnlock` from both stores after MAX_PIN_FAILS (5) wrong PIN attempts and fall back to the master
// password. Any non-empty PIN is accepted (no arbitrary length or character rules).
import { argon2id, b64, unb64 } from './bw.js';
import { wrap, unwrap, passwordDue, PASSWORD_EVERY_DAYS } from './touch.js';

const te = new TextEncoder();
export const MAX_PIN_FAILS = 5;
export const SESSION_PBKDF2_ITERATIONS = 600_000;
export const LOCAL_ARGON2 = { iterations: 3, memory: 64, parallelism: 4 };
export { PASSWORD_EVERY_DAYS, passwordDue };

const validRecord = (r) => !!(r && typeof r === 'object' && r.v === 1 && typeof r.salt === 'string'
  && (r.kdf === 'pbkdf2' || r.kdf === 'argon2id') && r.wrapped && typeof r.wrapped === 'object' && Object.keys(r.wrapped).length);

async function deriveKey(pin, saltBytes, rec) {
  if (rec.kdf === 'pbkdf2') {
    const base = await crypto.subtle.importKey('raw', te.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: rec.iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  if (rec.kdf === 'argon2id') {
    const raw = await argon2id(pin, saltBytes, { iterations: rec.iterations, memory: rec.memory, parallelism: rec.parallelism });
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  throw new Error(`Unsupported PIN KDF: ${rec.kdf}`);
}

// Wraps [[accountId, userKeyBytes]] under `pin`. persist=false: session PBKDF2; persist=true: local Argon2id.
export async function createRecord(pin, keys, { persist = false, kdfOpts } = {}) {
  if (typeof pin !== 'string' || !pin) throw new Error('Enter a PIN.');
  if (!keys.length) throw new Error('Unlock a vault first.');
  const saltBytes = crypto.getRandomValues(new Uint8Array(32));
  const kdf = persist
    ? { kdf: 'argon2id', ...LOCAL_ARGON2, ...kdfOpts }
    : { kdf: 'pbkdf2', iterations: SESSION_PBKDF2_ITERATIONS, ...kdfOpts };
  const key = await deriveKey(pin, saltBytes, kdf);
  const wrapped = {};
  for (const [id, userKey] of keys) wrapped[id] = await wrap(key, id, userKey);
  return { v: 1, ...kdf, salt: b64(saltBytes), wrapped, createdAt: Date.now(), persist: !!persist };
}

// Returns [[accountId, userKeyBytes]] for all vaults wrapped in `record`.
// Throws { needPassword: true } when a local PIN is past the 14-day master password cadence.
// Throws { wrongPin: true } when the PIN fails to unwrap any vault key.
export async function unlockKeys(record, pin, passwordAt = 0, now = Date.now()) {
  if (!validRecord(record)) throw new Error('PIN unlock is not set up.');
  if (record.persist && passwordDue(passwordAt, now)) {
    throw Object.assign(new Error(`Enter your master password: it is needed every ${PASSWORD_EVERY_DAYS} days.`), { needPassword: true });
  }
  if (typeof pin !== 'string' || !pin) throw Object.assign(new Error('Enter your PIN.'), { wrongPin: true });
  const key = await deriveKey(pin, unb64(record.salt), record);
  const out = [];
  for (const [id, w] of Object.entries(record.wrapped)) {
    try { out.push([id, await unwrap(key, id, w)]); } catch {}
  }
  if (!out.length) throw Object.assign(new Error('Wrong PIN.'), { wrongPin: true });
  return out;
}

export async function readPin(local, session) {
  const [s, l] = await Promise.all([session.get('pinUnlock'), local.get('pinUnlock')]);
  if (validRecord(s.pinUnlock)) return { ...s.pinUnlock, persist: false };
  if (validRecord(l.pinUnlock)) return { ...l.pinUnlock, persist: true };
  return null;
}

export async function savePin(local, session, record) {
  if (record.persist) {
    await local.set({ pinUnlock: record });
    await Promise.all([local.remove('pinFails'), session.remove(['pinUnlock', 'pinFails'])]);
  } else {
    await session.set({ pinUnlock: record });
    await Promise.all([session.remove('pinFails'), local.remove(['pinUnlock', 'pinFails'])]);
  }
}

export async function clearPin(local, session) {
  await Promise.all([local.remove(['pinUnlock', 'pinFails']), session.remove(['pinUnlock', 'pinFails'])]);
}

export async function resetPinFails(local, session) {
  await Promise.all([local.remove('pinFails'), session.remove('pinFails')]);
}

export async function recordPinFail(local, session, persist) {
  const store = persist ? local : session;
  const prev = Number((await store.get('pinFails')).pinFails) || 0;
  const fails = prev + 1;
  if (fails >= MAX_PIN_FAILS) {
    await clearPin(local, session);
    return { fails, remaining: 0, wiped: true };
  }
  await store.set({ pinFails: fails });
  return { fails, remaining: MAX_PIN_FAILS - fails, wiped: false };
}

export async function prunePinAccount(local, session, accountId) {
  for (const store of [session, local]) {
    const { pinUnlock } = await store.get('pinUnlock');
    if (!pinUnlock?.wrapped?.[accountId]) continue;
    const wrapped = { ...pinUnlock.wrapped };
    delete wrapped[accountId];
    if (Object.keys(wrapped).length) await store.set({ pinUnlock: { ...pinUnlock, wrapped } });
    else await store.remove(['pinUnlock', 'pinFails']);
  }
  return readPin(local, session);
}
