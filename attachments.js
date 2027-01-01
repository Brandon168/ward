// Cipher attachments, Bitwarden's v2 format: each file has its own 64-byte AES-CBC + HMAC key, wrapped with the
// item's key (its cipher key, else the organization or user key); the file name is encrypted with the item's key.
import { api, decrypt, encrypt, urls } from './bw.js';
import { download } from './import-export.js';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const id = (v) => {
  if (!/^[\w-]{1,100}$/.test(v)) throw new Error('Invalid attachment');
  return v;
};

// item: a decryptVault() entry ({ id, key, raw }).
export const listAttachments = (item) => Promise.all((item.raw?.attachments || []).map(async (a) => ({
  id: a.id, size: Number(a.size) || 0, name: new TextDecoder().decode(await decrypt(a.fileName, item.key)),
})));

export async function sealAttachment(itemKey, name, bytes) {
  const key = crypto.getRandomValues(new Uint8Array(64));
  return { key: await encrypt(key, itemKey), fileName: await encrypt(name, itemKey), data: await encrypt(bytes, key, true) };
}

// buf: type byte 2, iv (16), mac (32), ciphertext. wrapped is absent on old attachments, sealed with the item key.
export async function openAttachment(itemKey, wrapped, buf) {
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== 2 || bytes.length < 65) throw new Error('Unsupported attachment format');
  const key = wrapped ? await decrypt(wrapped, itemKey) : itemKey;
  const aes = await crypto.subtle.importKey('raw', key.slice(0, 32), 'AES-CBC', false, ['decrypt']);
  const mac = await crypto.subtle.importKey('raw', key.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const signed = new Uint8Array(bytes.length - 33);
  signed.set(bytes.subarray(1, 17));
  signed.set(bytes.subarray(49), 16);
  if (!await crypto.subtle.verify('HMAC', mac, bytes.subarray(17, 49), signed)) throw new Error('The attachment is damaged (MAC mismatch)');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: bytes.subarray(1, 17) }, aes, bytes.subarray(49)));
}

export async function uploadAttachment(s, item, file) {
  if (!file.size || file.size > MAX_ATTACHMENT_BYTES) throw new Error('Choose a file between 1 byte and 100 MB');
  const { key, fileName, data } = await sealAttachment(item.key, file.name, await file.arrayBuffer());
  const base = `/ciphers/${id(item.id)}/attachment`;
  const slot = await api(s, base + '/v2', 'POST', { key, fileName, fileSize: data.size }); // also refreshes the token
  const path = `${base}/${id(slot.attachmentId)}`;
  try {
    if (slot.fileUploadType !== 0) throw new Error('This server stores files elsewhere, which Ward does not support');
    const form = new FormData();
    form.append('key', key);
    form.append('data', data, fileName);
    const r = await fetch(urls(s.server).api + path, { method: 'POST', body: form, redirect: 'error', credentials: 'omit',
      headers: { Authorization: 'Bearer ' + s.tokens.access } });
    if (!r.ok) throw new Error(`Upload failed (${r.status})`);
  } catch (e) {
    await api(s, path, 'DELETE').catch(() => {}); // don't leave a name with no file behind
    throw e;
  }
  return slot.attachmentId;
}

// A self-hosted server's download link is taken for its path and token only, and requested from the vault's own
// address (its DOMAIN setting is often wrong). Bitwarden's cloud keeps files on another host.
export function downloadUrl(server, link, cipher, attachment) {
  const url = new URL(link, server + '/');
  if (urls(server).api !== server + '/api') {
    if (url.protocol !== 'https:') throw new Error('Refusing an insecure download');
    // the hosts Bitwarden's cloud uses, as in apple/Core/Attachments.swift
    if (!/\.(blob\.core\.windows\.net|bitwarden\.com|bitwarden\.eu)$/.test(url.hostname)) throw new Error('The server sent an unexpected download address');
    return url.href;
  }
  const at = url.pathname.indexOf(`/attachments/${cipher}/${attachment}`);
  if (at < 0) throw new Error('The server sent an unexpected download address');
  return server + url.pathname.slice(at) + url.search;
}

export async function fetchAttachment(s, item, attachment) {
  const info = await api(s, `/ciphers/${id(item.id)}/attachment/${id(attachment)}`);
  const r = await fetch(downloadUrl(s.server, info.url, item.id, attachment), { redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  const wrapped = info.key || item.raw?.attachments?.find((a) => a.id === attachment)?.key;
  return openAttachment(item.key, wrapped, await r.arrayBuffer());
}

export const deleteAttachment = (s, item, attachment) => api(s, `/ciphers/${id(item.id)}/attachment/${id(attachment)}`, 'DELETE');

const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// The "Attachments" block of an item's details or edit view. h: popup.js's element builder. onChange(): sync, then
// draw the item again. guard(fn): the item's master password re-prompt, if it has one.
export function attachmentsSection({ h, session, item, readOnly = item.raw?.edit === false, onChange, guard = (fn) => fn(), pick }) {
  const error = h('p', { className: 'err', role: 'alert' }), list = h('div', {});
  const act = (button, fn) => guard(async () => {
    button.disabled = true;
    error.textContent = '';
    try { await fn(); } catch (e) { error.textContent = e.message; }
    button.disabled = false;
  });
  const button = (label, onclick, className = '') => h('button', { type: 'button', className, onclick: (e) => onclick(e.target) }, label);
  const row = (a) => h('div', { className: 'row' },
    h('div', { className: 'info' }, h('b', { title: a.name }, a.name), h('small', {}, size(a.size))),
    button('Download', (b) => act(b, async () => download(a.name, await fetchAttachment(session, item, a.id)))),
    !readOnly && button('Delete', (b) => {
      if (b.textContent !== 'Sure?') return void (b.textContent = 'Sure?');
      act(b, async () => { await deleteAttachment(session, item, a.id); await onChange(); });
    }, 'quiet'));
  listAttachments(item).then((rows) => list.replaceChildren(...rows.map(row)),
    () => (error.textContent = 'Could not read the attachment names.'));
  const picker = h('input', { type: 'file', hidden: true, onchange: () => {
    const file = picker.files[0];
    if (file) act(add, async () => { add.textContent = 'Uploading…'; try { await uploadAttachment(session, item, file); await onChange(); } finally { add.textContent = 'Add file'; } });
    picker.value = '';
  } });
  const add = !readOnly && button('Add file', () => (pick ? pick() : picker.click()), 'link');
  return h('div', {}, h('h2', {}, 'Attachments'), list, ...(add ? [add, picker] : []), error);
}
