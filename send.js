// Bitwarden SDK Send: a 128-bit seed wrapped for the owner, shared only in the URL fragment.
import { b64, encrypt, decrypt, refresh, urls } from './bw.js';

const utf8 = (s) => new TextEncoder().encode(s);
const url64 = (bytes) => b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const valid = (ok) => { if (!ok) throw new Error('Invalid Send'); };
async function derive(seed) {
  valid(seed.length === 16);
  const key = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: utf8('bitwarden-send'), info: utf8('send'),
  }, key, 512));
}

async function prepare(owner, { name, text, file, days, limit, password }) {
  const seed = crypto.getRandomValues(new Uint8Array(16)), key = await derive(seed);
  const expires = new Date(Date.now() + days * 86400000).toISOString();
  const body = {
    key: await encrypt(seed, owner), name: await encrypt(name, key), type: file ? 1 : 0,
    hideEmail: true, disabled: false, authType: password ? 1 : 2,
    deletionDate: expires, expirationDate: expires, ...(limit && { maxAccessCount: limit }),
  };
  if (password) {
    const p = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
    body.password = b64(await crypto.subtle.deriveBits({
      name: 'PBKDF2', salt: seed, iterations: 100000, hash: 'SHA-256',
    }, p, 256));
  }
  let data;
  if (file) {
    const binary = await encrypt(await file.arrayBuffer(), key, true);
    body.file = { fileName: await encrypt(file.name, key) };
    body.fileLength = binary.size;
    data = new FormData();
    data.append('data', binary, body.file.fileName);
  } else body.text = { text: await encrypt(text, key), hidden: true };
  return { body, data, seed };
}

async function read(row, owner, server, expected) {
  valid(/^[a-f0-9-]{36}$/i.test(row.id) && /^[\w-]{22}$/.test(row.accessId));
  const seed = await decrypt(row.key, owner);
  if (expected) valid(url64(seed) === url64(expected));
  const key = await derive(seed);
  const name = new TextDecoder().decode(await decrypt(row.name, key));
  const link = server + '/#/send/' + row.accessId + '/' + url64(seed);
  return { row, name, link };
}

export function openSend(ui, account, note) {
  const { h, title, field, render, copy, vaultView, unlocked, keys, sess, accountTask } = ui;
  const { id, server } = account, owner = keys[id];
  const heading = title('Send'), error = h('p', { className: 'err', role: 'alert' });
  const section = h('div'), controller = new AbortController();
  const active = () => heading.isConnected && keys[id] === owner && !controller.signal.aborted;
  const button = (text, onclick, className) => h('button', { type: 'button', onclick, className }, text);
  const actions = (...kids) => h('div', { className: 'inline' }, ...kids);
  const hint = (text) => h('p', { className: 'muted' }, text);
  const back = () => button('Back to vault', vaultView, 'link');
  const check = async () => {
    const token = await accountTask(account, async (a) => {
      valid(active() && a.server === server);
      const s = sess(a, true);
      if (Date.now() > s.tokens.expires - 60000) await s.onTokens(await refresh(server, s.tokens.refresh));
      return a.tokens.access;
    });
    valid(active() && token);
    return token;
  };
  async function request(path = '', method = 'GET', body, signal = controller.signal) {
    const token = await check(), json = body && !(body instanceof FormData);
    const response = await fetch(urls(server).api + '/sends' + path, {
      method, body: json ? JSON.stringify(body) : body, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      headers: { Authorization: 'Bearer ' + token, ...(json && { 'Content-Type': 'application/json' }) },
    });
    valid(response.ok);
    if (method !== 'DELETE' && !(body instanceof FormData)) return response.json();
  }

  const show = (...parts) => {
    if (!active()) return;
    error.textContent = '';
    section.replaceChildren(...parts);
  };
  const fail = () => { if (active()) error.textContent = 'Could not finish. Check your Sends before trying again.'; };
  function entry({ row, name, link }) {
    const expiry = new Date(row.expirationDate || row.deletionDate);
    const count = row.accessCount || 0, max = row.maxAccessCount;
    const inactive = row.disabled || expiry <= Date.now() || (max && count >= max);
    const info = [row.type ? 'File' : 'Text', (row.password || row.authType === 1) && 'Password',
      count + (max ? ' of ' + max : '') + ' views', (inactive ? 'Inactive' : 'Expires ' + expiry.toLocaleString())];
    const copyLink = button('Copy link', async () => {
      try {
        await check();
        valid(isSecureContext && document.hasFocus());
        await copy(copyLink, link, true);
      } catch { error.textContent = 'Could not copy the private link.'; }
    });
    const revoke = button('Revoke', () => {
      const confirm = button('Revoke link', async () => {
        confirm.disabled = true;
        try { await request('/' + row.id, 'DELETE'); if (active()) list(); }
        catch { confirm.disabled = false; fail(); }
      }, 'primary');
      show(h('h2', {}, 'Revoke ' + name + '?'), hint('This permanently deletes the Send.'), actions(confirm, button('Cancel', list)));
    });
    return h('div', { className: 'row' }, h('div', { className: 'info' }, h('b', {}, name),
      h('small', {}, info.filter(Boolean).join(' · '))), !inactive && copyLink, revoke);
  }
  async function list() {
    const rows = h('div', {}, 'Loading…');
    const select = h('select', { onchange: () => { const next = unlocked().find((a) => a.id === select.value); if (next) openSend(ui, next); } },
      ...unlocked().map((a) => h('option', { value: a.id, selected: id === a.id }, a.label + ' · ' + a.server)));
    show(field('Vault', select), actions(button('New text', () => draft(false), 'primary'),
      button('New file', () => draft(true)), back()), rows);
    try {
      const result = await request();
      const items = await Promise.allSettled(result.data.map((r) => read(r, owner, server)));
      if (active() && rows.isConnected) rows.replaceChildren(...(items.length ? items.map((i) =>
        i.status === 'fulfilled' ? entry(i.value) : hint('Could not decrypt a Send.')) : [hint('No Sends yet.')]));
    } catch { if (active() && rows.isConnected) rows.replaceChildren(hint('Could not load Sends.'), button('Retry', list)); }
  }
  function draft(isFile, source) {
    const name = h('input', { required: true, value: source?.name || '' });
    const content = isFile ? h('input', { type: 'file', required: true, onchange: () => {
      if (!name.value) name.value = content.files[0]?.name || '';
    } }) : h('textarea', { rows: 5, required: true, spellcheck: false, value: source?.notes || '' });
    const days = h('input', { type: 'number', min: 1, max: 30, required: true, value: 7 });
    const limit = h('input', { type: 'number', min: 1, placeholder: 'Unlimited' });
    const password = h('input', { type: 'password', autocomplete: 'new-password' });
    let cancelled = false, upload;
    const create = button('Create Send', async () => {
      if (!form.reportValidity() || create.disabled) return;
      const file = content.files?.[0];
      if (!name.value.trim() || (isFile && !file?.size)) return void (error.textContent = 'Enter a name and choose nonempty content.');
      cancelled = false;
      create.disabled = true;
      error.textContent = '';
      create.textContent = 'Encrypting…';
      try {
        const { body, data, seed } = await prepare(owner, { name: name.value.trim(), file, text: content.value,
          days: days.valueAsNumber, limit: Number(limit.value), password: password.value });
        if (!active() || !form.isConnected || cancelled) return;
        create.textContent = 'Creating…';
        const result = await request(file ? '/file/v2' : '', 'POST', body);
        const row = file ? result.sendResponse : result;
        const item = await read(row, owner, server, seed);
        // Let a metadata POST finish on Cancel so we have the ID for cleanup.
        try {
          if (file && !cancelled) {
            valid(result.fileUploadType === 0 && /^[a-f0-9-]+$/i.test(row.file.id));
            upload = new AbortController();
            await request('/' + row.id + '/file/' + row.file.id, 'POST', data,
              AbortSignal.any([controller.signal, upload.signal]));
          }
          valid(!cancelled);
        } catch (e) {
          if (active()) await request('/' + row.id, 'DELETE');
          if (cancelled) return;
          throw e;
        }
        show(hint('Created. Share the private link only with the intended recipient.'), entry(item), actions(button('All Sends', list), back()));
      } catch { fail(); }
      finally {
        create.disabled = cancel.disabled = false;
        create.textContent = 'Create Send';
        if (cancelled && active() && !error.textContent) list();
      }
    }, 'primary');
    const cancel = button('Cancel', () => {
      if (create.disabled) {
        cancelled = cancel.disabled = true;
        create.textContent = 'Cancelling…';
        upload?.abort();
        return;
      }
      source ? vaultView() : list();
    });
    const form = h('form', { autocomplete: 'off', onsubmit: (e) => e.preventDefault() },
      field('Name', name), field(isFile ? 'File' : source ? 'Text · editable copy' : 'Text', content),
      h('div', { className: 'pair' }, field('Delete after (days)', days), field('Maximum views', limit)),
      field('Password (optional)', password), actions(create, cancel));
    show(hint(account.label + ' · ' + server), form);
  }

  render(heading, section, error);
  const observer = new MutationObserver(() => {
    if (!heading.isConnected) { observer.disconnect(); controller.abort(); }
  });
  observer.observe(heading.parentNode, { childList: true });
  window.addEventListener('pagehide', () => controller.abort(), { once: true, signal: controller.signal });
  if (note) draft(false, note);
  else list();
}
