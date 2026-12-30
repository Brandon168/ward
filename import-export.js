// Import and export in Bitwarden's unencrypted JSON and CSV formats. Parsing and building are pure; only
// runImport() talks to the server.
import { api, b64, unb64, decrypt, encrypt, CARD_FIELDS, IDENTITY_FIELDS, SSH_FIELDS } from './bw.js';

const TYPES = { 1: 'logins', 2: 'notes', 3: 'cards', 4: 'identities', 5: 'sshKeys' };
const CSV_COLUMNS = ['folder', 'favorite', 'type', 'name', 'notes', 'fields', 'reprompt', 'login_uri', 'login_username', 'login_password', 'login_totp'];
const PASSKEY = ['credentialId', 'keyType', 'keyAlgorithm', 'keyCurve', 'keyValue', 'rpId', 'rpName', 'userHandle', 'userName',
  'userDisplayName', 'counter', 'discoverable'];
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export function download(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// sync.folders -> [{ id, name }]
export const decryptFolders = (folders = [], userKey) => Promise.all(folders.map(async (f) =>
  ({ id: f.id, name: new TextDecoder().decode(await decrypt(f.name, userKey)) })));

// --- export ---------------------------------------------------------------

// items: decryptVault(sync, key, undefined, true) entries. Organization items are left out, as in Bitwarden's
// personal export; attachments and Sends are not part of either format. Holds every secret in plain text: the
// caller asks for the master password first.
function own(items) {
  return items.filter((i) => !i.raw?.organizationId).map((i) => {
    // A list entry has no custom fields or password history: exporting it would silently drop them.
    if ((i.raw?.fields?.length && !i.fields) || ((i.type || 1) === 1 && i.raw?.passwordHistory?.length && !i.history)) {
      throw new Error('Export needs the full items');
    }
    return i;
  });
}

export function toBitwardenJSON(items, folders = []) {
  const known = new Set(folders.map((f) => f.id));
  return JSON.stringify({ encrypted: false, folders, items: own(items).map((i) => {
    const type = i.type || 1, raw = i.raw || {};
    return {
      id: i.id, organizationId: null, folderId: known.has(raw.folderId) ? raw.folderId : null, type,
      reprompt: i.reprompt ? 1 : 0, name: i.name, notes: i.notes || null, favorite: !!raw.favorite,
      creationDate: raw.creationDate, revisionDate: raw.revisionDate,
      ...(i.fields?.length && { fields: i.fields.map((f) => ({ name: f.name, value: f.value, type: f.type, linkedId: f.linkedId ?? null })) }),
      ...(i.history?.length && { passwordHistory: i.history.map((p) => ({ password: p.password, lastUsedDate: p.at })) }),
      ...(type === 1 && { login: {
        uris: (i.uris || []).map((uri, n) => ({ match: i.m?.[n] ?? null, uri })),
        username: i.username || null, password: i.password || null, totp: i.totp || null,
        fido2Credentials: i.passkeys || [],
      } }),
      ...(type === 2 && { secureNote: { type: 0 } }),
      ...(type === 3 && { card: i.card || {} }),
      ...(type === 4 && { identity: i.identity || {} }),
      ...(type === 5 && { sshKey: i.sshKey || {} }),
    };
  }) }, null, 2);
}

const cell = (v) => (/[",\r\n]|^\s|\s$/.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v);

// Bitwarden's CSV holds logins and secure notes only; cards, identities and SSH keys need JSON.
export function toBitwardenCSV(items, folders = []) {
  const names = new Map(folders.map((f) => [f.id, f.name]));
  const rows = own(items).filter((i) => (i.type || 1) <= 2).map((i) => {
    const login = (i.type || 1) === 1;
    return [names.get(i.raw?.folderId), i.raw?.favorite ? '1' : '', login ? 'login' : 'note', i.name, i.notes,
      (i.fields || []).map((f) => `${f.name}: ${f.value}`).join('\n'), i.reprompt ? '1' : '0',
      login && (i.uris || []).join(','), login && i.username, login && i.password, login && i.totp]
      .map((v) => cell(String(v || ''))).join(',');
  });
  return [CSV_COLUMNS.join(','), ...rows].join('\r\n') + '\r\n';
}

// --- import ---------------------------------------------------------------

export function parseCSV(text) {
  const rows = [];
  let row = [], value = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') { value += c; i++; }
      else quoted = false;
    } else if (c === '"' && !value) quoted = true;
    else if (c === ',') { row.push(value); value = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(value);
      if (row.length > 1 || row[0]) rows.push(row);
      row = []; value = '';
    } else value += c;
  }
  if (quoted) throw new Error('The CSV file has an unclosed quote');
  if (value || row.length) rows.push([...row, value]);
  return rows;
}

const str = (v) => (v == null ? '' : String(v));
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => str(o?.[k]) !== '').map((k) => [k, str(o[k])]));

function fromJSON(data) {
  if (data?.encrypted) throw new Error('This is an encrypted export. Export it again as unencrypted JSON.');
  if (!Array.isArray(data?.items)) throw new Error('This is not a Bitwarden JSON export');
  const source = Array.isArray(data.folders) ? data.folders : [];
  const folders = source.map((f) => str(f?.name));
  const items = [], skipped = [];
  for (const i of data.items) {
    const type = i?.type, name = str(i?.name);
    if (!TYPES[type] || !name) { skipped.push({ name, reason: name ? 'Unsupported item type' : 'No name' }); continue; }
    const folder = source.findIndex((f) => f?.id === i.folderId && i.folderId != null);
    const login = i.login || {};
    items.push({ type, name, notes: str(i.notes), favorite: !!i.favorite, reprompt: i.reprompt === 1,
      folder: folder < 0 ? null : folder,
      fields: (i.fields || []).map((f) => ({ type: [0, 1, 2, 3].includes(f?.type) ? f.type : 0, name: str(f?.name),
        value: str(f?.value), ...(f?.linkedId != null && { linkedId: f.linkedId }) })),
      passwordHistory: (i.passwordHistory || []).filter((p) => p?.password),
      ...(type === 1 && { login: {
        uris: (login.uris || []).filter((u) => u?.uri).map((u) => ({ uri: str(u.uri), match: [0, 1, 2, 3, 4, 5].includes(u.match) ? u.match : null })),
        username: str(login.username), password: str(login.password), totp: str(login.totp),
        fido2Credentials: login.fido2Credentials || [],
      } }),
      ...(type === 3 && { card: pick(i.card, CARD_FIELDS) }),
      ...(type === 4 && { identity: pick(i.identity, IDENTITY_FIELDS) }),
      ...(type === 5 && { sshKey: pick(i.sshKey, SSH_FIELDS) }),
    });
  }
  return { folders, items, skipped };
}

function fromCSV(text) {
  const [head, ...rows] = parseCSV(text);
  const at = Object.fromEntries((head || []).map((h, n) => [h.trim().toLowerCase(), n]));
  if (at.name === undefined || at.type === undefined) throw new Error('This is not a Bitwarden CSV export (no type and name columns)');
  const folders = [], items = [], skipped = [];
  rows.forEach((r, n) => {
    const get = (k) => r[at[k]] ?? '';
    const type = { login: 1, note: 2 }[get('type').toLowerCase()], name = get('name');
    if (!type || !name || r.length > head.length) {
      skipped.push({ name, reason: `Row ${n + 2}: ${!name ? 'no name' : type ? 'too many columns' : 'unsupported type'}` });
      return;
    }
    let folder = null;
    if (get('folder')) {
      folder = folders.indexOf(get('folder'));
      if (folder < 0) folder = folders.push(get('folder')) - 1;
    }
    items.push({ type, name, notes: get('notes'), favorite: get('favorite') === '1', reprompt: get('reprompt') === '1', folder,
      fields: get('fields').split(/\r?\n/).filter(Boolean).map((line) => {
        const cut = line.indexOf(': '); // the first one: values hold ": " far more often than names
        return { type: 0, name: cut < 0 ? line : line.slice(0, cut), value: cut < 0 ? '' : line.slice(cut + 2) };
      }),
      passwordHistory: [],
      ...(type === 1 && { login: {
        uris: get('login_uri').split(',').map((u) => u.trim()).filter(Boolean).map((uri) => ({ uri, match: null })),
        username: get('login_username'), password: get('login_password'), totp: get('login_totp'), fido2Credentials: [],
      } }),
    });
  });
  return { folders, items, skipped };
}

// The dry run: parses and validates a file without touching the vault. summary.text is the preview line.
export function parseImport(text) {
  if (text.length > MAX_IMPORT_BYTES) throw new Error('The file is too large to import');
  text = text.replace(/^\uFEFF/, '');
  let parsed;
  if (text.trimStart().startsWith('{')) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('The JSON file is damaged'); }
    parsed = fromJSON(data);
  } else parsed = fromCSV(text);
  const summary = { logins: 0, notes: 0, cards: 0, identities: 0, sshKeys: 0, folders: parsed.folders.length, skipped: parsed.skipped.length };
  for (const i of parsed.items) summary[TYPES[i.type]]++;
  const count = (n, one, many = one + 's') => n && `${n} ${n === 1 ? one : many}`;
  summary.text = [count(summary.logins, 'login'), count(summary.notes, 'note'), count(summary.cards, 'card'),
    count(summary.identities, 'identity', 'identities'), count(summary.sshKeys, 'SSH key'), count(summary.folders, 'folder'),
    summary.skipped && `${summary.skipped} skipped`].filter(Boolean).join(', ') || 'Nothing to import';
  return { ...parsed, summary };
}

// The POST /ciphers/import body, encrypted with the user key.
export async function encryptImport({ folders, items }, userKey) {
  const e = (v) => (str(v) === '' ? null : encrypt(String(v), userKey));
  const map = async (o, keys) => Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await e(o?.[k])])));
  const ciphers = await Promise.all(items.map(async (i) => {
    const c = { type: i.type, name: await e(i.name), notes: await e(i.notes), favorite: i.favorite, reprompt: i.reprompt ? 1 : 0,
      organizationId: null, folderId: null };
    if (i.fields.length) c.fields = await Promise.all(i.fields.map(async (f) =>
      ({ type: f.type, name: await e(f.name), value: await e(f.value), linkedId: f.linkedId ?? null })));
    if (i.passwordHistory.length) c.passwordHistory = await Promise.all(i.passwordHistory.map(async (p) =>
      ({ password: await e(p.password), lastUsedDate: p.lastUsedDate || new Date().toISOString() })));
    if (i.type === 2) c.secureNote = { type: 0 };
    if (i.type === 3) c.card = await map(i.card, CARD_FIELDS);
    if (i.type === 4) c.identity = await map(i.identity, IDENTITY_FIELDS);
    if (i.type === 5) c.sshKey = await map(i.sshKey, SSH_FIELDS);
    if (i.type === 1) {
      const l = i.login;
      c.login = { username: await e(l.username), password: await e(l.password), totp: await e(l.totp),
        uris: await Promise.all(l.uris.map(async (u) => ({ uri: await e(u.uri), match: u.match,
          // official clients drop a URI whose checksum doesn't match
          uriChecksum: await e(b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(u.uri)))) }))) };
      if (l.fido2Credentials.length) c.login.fido2Credentials = await Promise.all(l.fido2Credentials.map(async (p) =>
        ({ ...await map(p, PASSKEY), creationDate: p.creationDate || new Date().toISOString() })));
    }
    return c;
  }));
  return { ciphers, folders: await Promise.all(folders.map(async (name) => ({ name: await e(name || 'Unnamed') }))),
    folderRelationships: items.flatMap((i, n) => (i.folder == null ? [] : [{ key: n, value: i.folder }])) };
}

// s: a bw.api session. One request, so the server takes all of it or none. Importing twice duplicates items.
export async function runImport(s, userKey, parsed) {
  if (!parsed.items.length) throw new Error('Nothing to import');
  const body = await encryptImport(parsed, userKey);
  // the server requires the user id (from the access token) on each cipher
  const user = JSON.parse(new TextDecoder().decode(unb64(s.tokens.access.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')))).sub;
  for (const c of body.ciphers) c.encryptedFor = user;
  await api(s, '/ciphers/import', 'POST', body);
}
