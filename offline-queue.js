// Offline edits: cipher changes made without a connection, replayed in order once the server answers again.
// Stored as one EncString under `<account>:queue`, encrypted with the vault's user key: nothing readable at rest,
// and replay needs the vault unlocked. Call clearQueue() on sign-out.
import { api, b64, unb64, decrypt, encrypt, saveCipher } from './bw.js';

const OPS = ['create', 'update', 'delete', 'archive', 'unarchive'];
const storeKey = (account) => `${account}:queue`;
const lock = (name, fn) => (globalThis.navigator?.locks?.request ? navigator.locks.request(name, fn) : fn());

async function load(storage, account, userKey) {
  const sealed = (await storage.get(storeKey(account)))[storeKey(account)];
  // an unreadable queue throws: unsent changes are never dropped silently
  return sealed ? JSON.parse(new TextDecoder().decode(await decrypt(sealed, userKey))) : [];
}
// Every read-modify-write of the stored queue goes through here, one at a time.
const mutate = (storage, account, userKey, fn) => lock(`ward:queue:${account}`, async () => {
  const queue = await load(storage, account, userKey), result = await fn(queue);
  if (queue.length) await storage.set({ [storeKey(account)]: await encrypt(JSON.stringify(queue), userKey) });
  else await storage.remove(storeKey(account));
  return result;
});

export const clearQueue = (storage, account) => lock(`ward:queue:${account}`, () => storage.remove(storeKey(account)));

export const pending = async (storage, account, userKey) => (await load(storage, account, userKey))
  .map(({ qid, op, id, v, name, at, conflict, error }) => ({ qid, op, id, name: v?.name ?? name, at, conflict, error }));

// What saveCipher() needs from the item being edited, besides the stored cipher fetched at replay.
const base = (item) => ({ key: item.key && b64(item.key), password: item.password, uris: item.uris });

// change: { op, item (the decryptVault() entry; absent for create), v (saveCipher's values, create and update) }.
// Returns the id to use for further changes: a `local:` one for a new item. Changes to one item merge where that
// loses nothing.
export async function enqueue(storage, account, userKey, { op, item, v }) {
  if (!OPS.includes(op) || (op !== 'create' && !item?.id) || ((op === 'create' || op === 'update') && !v)) {
    throw new Error('Invalid offline change');
  }
  if (item?.raw?.edit === false) throw new Error('This item is read-only');
  return mutate(storage, account, userKey, (queue) => {
    const id = op === 'create' ? `local:${crypto.randomUUID()}` : item.id;
    const open = queue.filter((e) => e.id === id && !e.sent);
    const change = { qid: crypto.randomUUID(), op, id, at: Date.now() };
    const unsaved = open.find((e) => e.op === 'create');
    if (op === 'delete' && unsaved) {
      for (const e of open) queue.splice(queue.indexOf(e), 1);
      return id;
    }
    const merge = op === 'update' && (unsaved || open.find((e) => e.op === 'update'));
    if (merge) Object.assign(merge, { qid: change.qid, v: { ...merge.v, ...v }, at: change.at });
    else {
      if (id.startsWith('local:') && op !== 'create' && !queue.some((e) => e.id === id)) throw new Error('This item is not queued any more');
      queue.push({ ...change, name: item?.name, ...(v && { v }),
        ...(item && { revision: item.raw?.revisionDate ?? item.rev, ...(op === 'update' && { item: base(item) }) }) });
    }
    return id;
  });
}

const status = (e) => Number(e.message.match(/ failed \((\d{3})\)/)?.[1]) || 0;
// Vaultwarden answers a stale lastKnownRevisionDate with 400, the official server and this spec with 409.
const stale = (e) => status(e) === 409 || (status(e) === 400 && /out of date/i.test(e.message));
const NOOP = { delete: (c) => c.deletedDate, archive: (c) => c.archivedDate, unarchive: (c) => !c.archivedDate };

// The item as it will be once its queued edits land: what the details and the edit form show meanwhile.
export async function overlay(storage, account, userKey, item) {
  let out = item;
  for (const e of await load(storage, account, userKey)) {
    if (e.id !== item.id || !e.v) continue;
    const { name, notes, username, password, totp, uris, match, card, identity, sshKey, fields } = e.v;
    const set = { name, notes, username, password, totp, uris, m: match, card, identity, sshKey, fields: fields?.some((f) => f.keep != null) ? undefined : fields };
    out = { ...out, ...Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)) };
  }
  return out;
}

// Sends one entry. Returns the server's cipher (or null when it answers with none).
async function send(s, userKey, e) {
  if (e.op === 'create') return saveCipher(s, userKey, null, e.v);
  let current;
  try { current = await api(s, `/ciphers/${e.id}`); } catch (err) {
    if (status(err) !== 404) throw err;
    if (e.op === 'delete') return null;
    throw Object.assign(new Error('Deleted on another device'), { conflict: { gone: true } });
  }
  if (NOOP[e.op]?.(current)) return current; // already so (perhaps our own request, its answer lost)
  // delete and archive carry no revision on the wire, so every change is checked here first
  const conflict = () => Object.assign(new Error('Changed on another device'), { conflict: { revision: current.revisionDate } });
  if (Date.parse(current.revisionDate) !== Date.parse(e.revision)) throw conflict();
  try {
    if (e.op === 'update') {
      const item = { id: e.id, raw: current, password: e.item.password, uris: e.item.uris, key: e.item.key && unb64(e.item.key) };
      return await saveCipher(s, userKey, item, e.v);
    }
    return (await api(s, `/ciphers/${e.id}/${e.op}`, 'PUT')) || null;
  } catch (err) {
    throw stale(err) ? conflict() : err;
  }
}

// Sends what is queued, oldest first. A conflict or a refusal stays queued and holds back later changes to the same
// item; other items go on. A lost connection or a server error stops the run. Returns
// { done, conflicts, failed, offline, left }.
export const replay = (storage, account, userKey, s) => lock(`ward:replay:${account}`, async () => {
  const result = { done: 0, conflicts: 0, failed: 0, offline: false, left: 0 }, held = new Set(), tried = new Set();
  for (;;) {
    const entry = await mutate(storage, account, userKey, (queue) => {
      for (const e of queue) {
        if (e.conflict) held.add(e.id);
        if (held.has(e.id) || tried.has(e.qid)) continue;
        e.sent = true; // from here on, later edits queue behind it instead of merging into it
        return { ...e };
      }
    });
    if (!entry) break;
    tried.add(entry.qid);
    try {
      const saved = await send(s, userKey, entry);
      result.done++;
      await mutate(storage, account, userKey, (queue) => {
        const at = queue.findIndex((e) => e.qid === entry.qid);
        if (at < 0) return; // discarded while it was being sent: the other queued changes stay as they are
        queue.splice(at, 1);
        // later changes to this item now build on what was just saved
        for (const e of queue) {
          if (e.id !== entry.id) continue;
          if (saved?.id) e.id = saved.id;
          if (saved?.revisionDate) e.revision = saved.revisionDate;
        }
      });
    } catch (e) {
      held.add(entry.id);
      const code = status(e), offline = !e.conflict && (e instanceof TypeError || e.name === 'TimeoutError'
        || e.message.startsWith('Session expired') || code === 401 || code === 408 || code === 429 || code >= 500);
      if (e.conflict) result.conflicts++; else if (!offline) result.failed++;
      await mutate(storage, account, userKey, (queue) => {
        const stored = queue.find((x) => x.qid === entry.qid);
        if (!stored) return;
        if (e.conflict) stored.conflict = e.conflict;
        else if (!offline) stored.error = e.message;
        // a server that answered did not apply it, so it may merge with later edits again
        if (code && code < 500) delete stored.sent;
      });
      if (offline) { result.offline = true; break; }
    }
  }
  result.left = (await load(storage, account, userKey)).length;
  return result;
});

// The user's answer to a conflict or a refused change. 'theirs' drops every queued change to that item; 'mine'
// sends it again on top of the server's version (a deleted item can only be 'theirs').
export const resolve = (storage, account, userKey, qid, choice) => mutate(storage, account, userKey, (queue) => {
  const entry = queue.find((e) => e.qid === qid);
  if (!entry) return;
  if (choice === 'mine' && !entry.conflict?.gone) {
    if (entry.conflict) entry.revision = entry.conflict.revision;
    delete entry.conflict;
    delete entry.error;
  } else if (choice === 'theirs') {
    for (let n = queue.length - 1; n >= 0; n--) if (queue[n].id === entry.id) queue.splice(n, 1);
  } else throw new Error('Choose to keep the server’s version');
});
