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

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const passwordKey = async (password, seed) => {
  const p = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: seed, iterations: 100000, hash: 'SHA-256' }, p, 256));
};
// datetime-local holds local time to the minute: an untouched field keeps the stored value exactly.
const local = (value) => (value ? iso(Date.parse(value) - new Date(value).getTimezoneOffset() * 60000).slice(0, 16) : '');
const picked = (input, stored) => (input.value === local(stored) ? stored ?? null : input.value ? iso(new Date(input.value)) : null);
const isProtected = (row) => !!row.password || row.authType === 1;
// Vaultwarden cannot verify recipients by email: never rewrite a restricted or unfamiliar Send as an ordinary link.
const editable = (row) => [undefined, null, 1, 2].includes(row.authType) && !row.emails && !!row.revisionDate && !!row.deletionDate;

export async function prepare(owner, { name, text, file, days, limit, password, notes, hidden = true, hideEmail = true,
  disabled = false, expiration }) {
  const seed = crypto.getRandomValues(new Uint8Array(16)), key = await derive(seed);
  const body = {
    key: await encrypt(seed, owner), name: await encrypt(name, key), notes: notes ? await encrypt(notes, key) : null,
    type: file ? 1 : 0, hideEmail, disabled, authType: password ? 1 : 2,
    deletionDate: iso(Date.now() + days * DAY), expirationDate: expiration || null, ...(limit && { maxAccessCount: limit }),
  };
  if (password) body.password = await passwordKey(password, seed);
  let data;
  if (file) {
    const binary = await encrypt(await file.arrayBuffer(), key, true);
    body.file = { fileName: await encrypt(file.name, key) };
    body.fileLength = binary.size;
    data = new FormData();
    data.append('data', binary, body.file.fileName);
  } else body.text = { text: await encrypt(text, key), hidden };
  return { body, data, seed };
}

// PUT replaces every setting, so start from the stored row and change only what was asked. A missing password is kept.
export async function changes(owner, row, patch) {
  valid(editable(row));
  const seed = await decrypt(row.key, owner), key = await derive(seed);
  const { name, notes, text, hidden, password, limit, ...plain } = patch;
  valid(!password || !isProtected(row));
  const max = limit === undefined ? row.maxAccessCount : limit;
  return {
    key: row.key, type: row.type, name: name === undefined ? row.name : await encrypt(name, key),
    notes: notes === undefined ? row.notes ?? null : notes ? await encrypt(notes, key) : null,
    ...(!row.type && { text: { text: text === undefined ? row.text.text : await encrypt(text, key),
      hidden: hidden ?? row.text.hidden ?? true } }),
    hideEmail: row.hideEmail ?? false, disabled: row.disabled ?? false, authType: password || isProtected(row) ? 1 : 2,
    deletionDate: row.deletionDate, expirationDate: row.expirationDate ?? null, ...plain,
    ...(max && { maxAccessCount: max }), ...(password && { password: await passwordKey(password, seed) }),
  };
}

export async function read(row, owner, server, expected) {
  valid(/^[a-f0-9-]{36}$/i.test(row.id) && /^[\w-]{22}$/.test(row.accessId));
  const seed = await decrypt(row.key, owner);
  if (expected) valid(url64(seed) === url64(expected));
  const key = await derive(seed);
  const open = async (v) => (v ? new TextDecoder().decode(await decrypt(v, key)) : '');
  const [name, notes, text] = await Promise.all([row.name, row.notes, row.type ? null : row.text?.text].map(open));
  const link = server + '/#/send/' + row.accessId + '/' + url64(seed);
  return { row, name, notes, text, link, protected: isProtected(row), editable: editable(row) };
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
  const fail = (e) => { if (active()) error.textContent = e?.message.startsWith('This Send changed') ? e.message
    : 'Could not finish. Check your Sends before trying again.'; };
  // Refuse to overwrite a change made elsewhere since this list was read, and check what the server says it saved.
  async function save(item, patch) {
    const path = '/' + item.row.id, latest = await request(path);
    if (latest.revisionDate !== item.row.revisionDate) {
      throw new Error('This Send changed. Open All Sends again before editing it.');
    }
    const saved = await read(patch ? await request(path, 'PUT', await changes(owner, latest, patch))
      : await request(path + '/remove-password', 'PUT'), owner, server);
    valid(saved.row.id === item.row.id && saved.link === item.link
      && saved.protected === (!!patch && (item.protected || !!patch.password)));
    return saved;
  }
  // One click, one request: a second click waits, and a failure leaves the button usable.
  const act = (label, fn, className) => {
    const b = button(label, async () => {
      b.disabled = true;
      error.textContent = '';
      try { await fn(); } catch (e) { b.disabled = false; fail(e); }
    }, className);
    return b;
  };
  const ask = (question, detail, label, fn) => show(h('h2', {}, question), hint(detail),
    actions(act(label, async () => { await fn(); if (active()) list(); }, 'primary'), button('Cancel', list)));

  function entry(item) {
    const { row, name, link } = item;
    const expiry = new Date(row.expirationDate || row.deletionDate);
    const count = row.accessCount || 0, max = row.maxAccessCount;
    const inactive = row.disabled || expiry <= Date.now() || (max && count >= max);
    const info = [row.type ? 'File' : 'Text', item.protected && 'Password', count + (max ? ' of ' + max : '') + ' views',
      row.disabled ? 'Disabled' : inactive ? 'Inactive' : (row.expirationDate ? 'Expires ' : 'Deletes ') + expiry.toLocaleString()];
    const copyLink = button('Copy link', async () => {
      try {
        await check();
        valid(isSecureContext && document.hasFocus());
        await copy(copyLink, link, true);
      } catch { error.textContent = 'Could not copy the private link.'; }
    });
    const revoke = button('Revoke', () => ask('Revoke ' + name + '?', 'This permanently deletes the Send.', 'Revoke link',
      () => request('/' + row.id, 'DELETE')), 'danger');
    const buttons = item.editable ? [!inactive && copyLink, button('Edit', () => edit(item)),
      act(row.disabled ? 'Enable' : 'Disable', async () => { await save(item, { disabled: !row.disabled }); if (active()) list(); }),
      item.protected && button('Remove password', () => ask('Remove the password?',
        'Anyone with the link could then open ' + name + '.', 'Remove it', () => save(item)))] : [];
    return h('div', {}, h('div', { className: 'row' }, h('div', { className: 'info' }, h('b', { title: name }, name),
      h('small', {}, info.filter(Boolean).join(' · ')))),
      !item.editable && hint('Read only: Ward can’t keep its access restrictions. Manage it in the app that made it.'),
      h('div', { className: 'inline wrap' }, ...buttons.filter(Boolean), revoke));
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
  const toggle = (label, checked) => {
    const box = h('input', { type: 'checkbox', checked });
    return [box, h('label', { className: 'check' }, box, label)];
  };
  // The settings a new and an edited Send share. values() is what prepare() and changes() take.
  function settings(row, notes) {
    const limit = h('input', { type: 'number', min: 1, placeholder: 'Unlimited', value: row?.maxAccessCount || '' });
    const password = h('input', { type: 'password', autocomplete: 'new-password' });
    const expires = h('input', { type: 'datetime-local', value: local(row?.expirationDate) });
    const memo = h('textarea', { rows: 2, value: notes || '' });
    const [hideEmail, hideEmailRow] = toggle('Hide my email address', row ? !!row.hideEmail : true);
    const [disabled, disabledRow] = toggle('Disable this Send', !!row?.disabled);
    return {
      limit,
      rest: (locked) => [field('Expires (optional)', expires),
        locked ? hint('Password required to open.') : field('Password (optional)', password),
        field('Private notes', memo), hideEmailRow, disabledRow],
      values: () => ({ limit: Number(limit.value), password: password.value, notes: memo.value, hideEmail: hideEmail.checked,
        disabled: disabled.checked, expiration: picked(expires, row?.expirationDate) }),
    };
  }
  function edit(item) {
    const { row } = item;
    const name = h('input', { required: true, value: item.name });
    const content = !row.type && h('textarea', { rows: 5, required: true, spellcheck: false, value: item.text });
    const [hidden, hiddenRow] = toggle('Hide text until revealed', row.text?.hidden ?? true);
    const set = settings(row, item.notes);
    const deletion = h('input', { type: 'datetime-local', required: true, value: local(row.deletionDate) });
    const submit = act('Save', async () => {
      if (!form.reportValidity()) return void (submit.disabled = false);
      const { expiration, ...values } = set.values();
      valid(name.value.trim());
      await save(item, { ...values, name: name.value.trim(), ...(content && { text: content.value, hidden: hidden.checked }),
        deletionDate: picked(deletion, row.deletionDate), expirationDate: expiration });
      if (active()) list();
    }, 'primary');
    const form = h('form', { autocomplete: 'off', onsubmit: (e) => e.preventDefault() }, field('Name', name),
      content && field('Text', content), content && hiddenRow,
      h('div', { className: 'pair' }, field('Delete on', deletion), field('Maximum views', set.limit)),
      ...set.rest(item.protected), actions(submit, button('Cancel', list)));
    show(hint(account.label + ' · ' + server), form);
  }
  function draft(isFile, source) {
    const name = h('input', { required: true, value: source?.name || '' });
    const content = isFile ? h('input', { type: 'file', required: true, onchange: () => {
      if (!name.value) name.value = content.files[0]?.name || '';
    } }) : h('textarea', { rows: 5, required: true, spellcheck: false, value: source?.notes || '' });
    const days = h('input', { type: 'number', min: 1, max: 30, required: true, value: 7 });
    const set = settings();
    const [hidden, hiddenRow] = toggle('Hide text until revealed', true);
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
          days: days.valueAsNumber, hidden: hidden.checked, ...set.values() });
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
      !isFile && hiddenRow, h('div', { className: 'pair' }, field('Delete after (days)', days), field('Maximum views', set.limit)),
      ...set.rest(), actions(create, cancel));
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
