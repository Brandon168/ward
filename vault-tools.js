// The screens behind the vault list's "More": folders, collections, Trash, several items at once, Move, Clone, vault
// health, import, export and waiting offline changes. popup.js imports this only when one of them opens, so none of
// it is on the popup's start. ui: popup.js's builders and vault state (vaultUi()).
import { api, decrypt, encrypt, organizationKeys, decryptVault } from './bw.js';

const td = new TextDecoder();
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const keyOf = (i) => `${i.a}:${i.id}`;
const readOnly = (i) => !!i.ro || i.raw?.edit === false;

// A view that loads first: the heading is drawn at once, and the result is dropped if something else took the window.
async function loading(ui, heading, work) {
  const { h, title, render, vaultView } = ui;
  const head = title(heading), back = h('button', { type: 'button', className: 'link', onclick: vaultView }, 'Back to vault');
  const wait = h('p', { className: 'muted' }, 'Loading…');
  render(head, wait, back);
  try {
    const parts = await work();
    if (head.isConnected) render(head, ...parts);
  } catch (e) {
    if (head.isConnected) wait.textContent = e.message, wait.className = 'err';
  }
}

async function names(rows, keyFor) {
  const out = await Promise.all(rows.map(async (r) => {
    try { return { ...r, name: td.decode(await decrypt(r.name, keyFor(r))) }; } catch { return { ...r, name: '(unreadable name)' }; }
  }));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// { a, folders, collections } for each open vault, names decrypted. A vault synced before Ward stored them syncs once.
export async function groups(ui) {
  const { local, keys, unlocked, syncAccount } = ui;
  const out = [];
  for (const a of unlocked()) {
    const k = [`${a.id}:folders`, `${a.id}:collections`, `${a.id}:profile`];
    let s = await local.get(k);
    if (!s[k[0]]) await syncAccount(a).catch(() => {}), (s = await local.get(k));
    const orgs = s[k[1]]?.length ? await organizationKeys(s[k[2]], keys[a.id]) : {};
    out.push({ a, folders: await names(s[k[0]] || [], () => keys[a.id]),
      collections: await names((s[k[1]] || []).filter((c) => orgs[c.organizationId]), (c) => orgs[c.organizationId]) });
  }
  return out;
}

const navRow = (h, icon, name, detail, onclick) => h('button', { type: 'button', className: 'item nav', onclick },
  h('span', { className: 'av plain' }, icon), h('span', { className: 'info' }, h('b', { title: name }, name)), detail !== '' && h('span', { className: 'count' }, String(detail)));

export function browseView(ui) {
  const { h, icon, vault, archived, setScope, unlocked, vaultView } = ui;
  return loading(ui, 'More', async () => {
    const all = await groups(ui), many = unlocked().length > 1;
    const row = (mark, name, detail, onclick) => navRow(h, icon(mark), name, detail, onclick);
    const count = (test) => vault().filter(test).length;
    const tag = (a) => (many ? ` · ${a.label}` : '');
    const folders = all.flatMap(({ a, folders: list }) => list.map((f) => row('folder', f.name + tag(a), count((i) => i.a === a.id && i.folder === f.id),
      () => setScope({ t: 'folder', a: a.id, id: f.id, name: f.name }))));
    const collections = all.flatMap(({ a, collections: list }) => list.map((c) => row('stack', c.name + tag(a), count((i) => i.a === a.id && i.cols?.includes(c.id)),
      () => setScope({ t: 'col', a: a.id, id: c.id, name: c.name }))));
    return [h('div', { className: 'list nav' },
      row('star', 'Favorites', count((i) => i.fav), () => setScope({ t: 'fav', name: 'Favorites' })),
      row('archive', 'Archived', archived().length, () => setScope({ t: 'archived', name: 'Archived' })),
      row('trash', 'Trash', '', () => trashView(ui)),
      h('h2', {}, 'Folders'),
      ...folders, row('edit', folders.length ? 'Manage folders' : 'Add a folder', '', () => foldersView(ui)),
      collections.length ? h('h2', {}, 'Collections') : null, ...collections,
      h('h2', {}, 'Tools'),
      row('check', 'Select several items', '', () => bulkView(ui, vault())),
      row('key', 'New SSH key', '', () => ui.newItem(5)),
      row('shield', 'Vault health', '', () => healthView(ui)),
      row('down', 'Import', '', () => importView(ui)),
      row('up', 'Export', '', () => exportView(ui))),
    h('div', { className: 'inline' }, h('button', { type: 'button', onclick: vaultView }, 'Back'))];
  });
}

export function foldersView(ui) {
  const { h, field, run, sess, keys, syncAccount, unlocked, vault } = ui;
  return loading(ui, 'Folders', async () => {
    const all = await groups(ui);
    const err = h('p', { className: 'err', role: 'alert' });
    const change = (btn, a, fn) => run(btn, err, async () => {
      await fn(sess(a));
      await syncAccount(a);
      ui.merge();
      await foldersView(ui);
    });
    const sections = all.map(({ a, folders }) => {
      const input = h('input', { placeholder: 'New folder', ariaLabel: 'New folder name', required: true });
      const add = h('button', {}, 'Add');
      const rows = folders.map((f) => {
        const name = h('input', { value: f.name, ariaLabel: `Name of ${f.name}` });
        const save = h('button', { type: 'button', hidden: true, onclick: () => name.value.trim() && change(save, a, async (s) =>
          api(s, `/folders/${f.id}`, 'PUT', { name: await encrypt(name.value.trim(), keys[a.id]) })) }, 'Rename');
        name.oninput = () => (save.hidden = name.value.trim() === f.name || !name.value.trim());
        const del = h('button', { type: 'button', className: 'quiet', title: `Delete the folder ${f.name}; its items stay in the vault`,
          onclick: () => (del.textContent === 'Sure?' ? change(del, a, (s) => api(s, `/folders/${f.id}`, 'DELETE')) : (del.textContent = 'Sure?')) }, 'delete');
        const n = vault().filter((i) => i.a === a.id && i.folder === f.id).length;
        return h('div', { className: 'row' }, h('div', { className: 'info' }, name), h('small', { className: 'muted' }, plural(n, 'item')), save, del);
      });
      return [unlocked().length > 1 && h('h2', {}, a.label), ...rows,
        h('form', { className: 'inline', onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) change(add, a, async (s) =>
          api(s, '/folders', 'POST', { name: await encrypt(input.value.trim(), keys[a.id]) })); } }, input, add)];
    });
    return [h('p', { className: 'muted' }, 'Deleting a folder keeps its items.'), ...sections.flat(), err,
      h('div', { className: 'inline' }, h('button', { type: 'button', onclick: () => browseView(ui) }, 'Back'))];
  });
}

// Runs next() once the master password opens the vault of every listed item that asks for it (Bitwarden's re-prompt).
function confirmView(ui, { heading, text, yes, danger, items = [], next, back }) {
  const { h, title, field, render, run, verify, answered, vaultView } = ui;
  const asks = items.filter((i) => i.reprompt && !answered.has(keyOf(i)));
  const vaults = [...new Set(asks.map((i) => i.a))];
  const inputs = vaults.map(() => h('input', { type: 'password', required: true }));
  const btn = h('button', { className: danger ? 'danger' : 'primary' }, yes), err = h('p', { className: 'err', role: 'alert' });
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(btn, err, async () => {
      for (const [n, a] of vaults.entries()) await verify(a, inputs[n].value);
      for (const i of asks) answered.add(keyOf(i));
      await next();
    }, 'Working…');
  } }, ...inputs.map((input, n) => field(`Master password${vaults.length > 1 ? ` for ${ui.acct(vaults[n])?.label}` : ''}`, input)),
  h('div', { className: 'inline' }, h('button', { type: 'button', onclick: back || vaultView }, 'Cancel'), btn), err);
  render(title(heading), h('p', { className: 'muted' }, text), form);
  (inputs[0] || form.querySelector('button')).focus();
}

// The same request per vault, in batches the server accepts.
async function perVault(ui, items, fn) {
  const by = new Map();
  for (const i of items) by.set(i.a, [...(by.get(i.a) || []), i]);
  try {
    for (const [id, list] of by) {
      const a = ui.acct(id);
      for (let n = 0; n < list.length; n += 500) await fn(ui.sess(a), list.slice(n, n + 500), a);
    }
  } finally { // part of it may have landed: show what the server holds
    for (const id of by.keys()) await ui.syncAccount(ui.acct(id)).catch(() => {});
    ui.merge();
  }
}
const ids = (list) => list.map((i) => i.id);

// Several items at once. trash: the Trash view's Restore and Delete forever instead of the vault's actions.
export async function bulkView(ui, items, { trash = false, note = '' } = {}) {
  const { h, title, render, run, avatar, vaultView } = ui;
  const picked = new Set();
  const err = h('p', { className: 'err', role: 'alert' });
  const chosen = () => items.filter((i) => picked.has(keyOf(i)));
  const search = h('input', { type: 'search', placeholder: trash ? 'Search Trash' : 'Search', ariaLabel: 'Search' });
  const list = h('div', { className: 'list picklist' });
  const shown = () => { const s = search.value.trim().toLowerCase(); return s ? items.filter((i) => `${i.name} ${i.username || ''}`.toLowerCase().includes(s)) : items; };
  const count = h('small', { className: 'muted' });
  const actions = h('div', { className: 'inline wrap' });
  const all = h('input', { type: 'checkbox', onchange: () => { for (const i of shown()) all.checked ? picked.add(keyOf(i)) : picked.delete(keyOf(i)); draw(); } });
  let limit = 100;
  const sync = () => {
    count.textContent = picked.size ? `${picked.size} selected` : plural(items.length, 'item');
    for (const b of actions.querySelectorAll('button, select')) b.disabled = !picked.size;
  };
  const draw = () => {
    const rows = shown();
    list.replaceChildren(...rows.slice(0, limit).map((i) => {
      const box = h('input', { type: 'checkbox', checked: picked.has(keyOf(i)), onchange: () => (box.checked ? picked.add(keyOf(i)) : picked.delete(keyOf(i)), sync()) });
      return h('label', { className: 'item pick' }, box, avatar(i), h('span', { className: 'info' },
        h('b', { title: i.name }, i.name || '(no name)'), h('small', {}, i.username || (i.deleted ? `Deleted ${i.deleted}` : ''))));
    }), ...(rows.length > limit ? [h('button', { type: 'button', className: 'link', onclick: () => ((limit += 200), draw()) }, `Show more (${rows.length - limit})`)] : []));
    if (!rows.length) list.append(h('p', { className: 'empty' }, search.value ? 'Nothing matches.' : trash ? 'Trash is empty.' : 'No items.'));
    sync();
  };
  search.oninput = () => ((all.checked = false), (limit = 100), draw());
  const back = () => bulkView(ui, items, { trash, note });
  const done = async (message) => { vaultView(); ui.status(message, true); };
  // Items the account can't change are left out, and the message says so.
  const writable = (list) => list.filter((i) => !readOnly(i));
  const skipped = (list) => { const n = list.length - writable(list).length; return n ? ` ${plural(n, 'read-only item')} left unchanged.` : ''; };
  const act = (label, className, fn) => h('button', { type: 'button', className, onclick: () => fn(chosen()) }, label);
  const now = (b, list, fn) => (list.some((i) => i.reprompt && !ui.answered.has(keyOf(i)))
    ? confirmView(ui, { heading: 'Ward', text: 'These items ask for the master password.', yes: 'Continue', items: list, back, next: fn })
    : run(b, err, fn, 'Working…'));
  if (trash) {
    const restore = act('Restore', 'primary', (list) => now(restore, writable(list), async () => {
      await perVault(ui, writable(list), (s, part) => api(s, '/ciphers/restore', 'PUT', { ids: ids(part) }));
      await done(`Restored ${plural(writable(list).length, 'item')}.${skipped(list)}`);
    }));
    const purge = act('Delete forever', 'danger', (list) => {
      const can = writable(list);
      if (!can.length) return void (err.textContent = 'These items are read-only.');
      confirmView(ui, { heading: 'Delete forever?', danger: true, items: can, back, yes: 'Delete forever',
        text: `${can.length === 1 ? `“${can[0].name}”` : plural(can.length, 'item')} and any attachments will be deleted from the server. This cannot be undone.${skipped(list)}`,
        next: async () => {
          await perVault(ui, can, (s, part) => api(s, '/ciphers', 'DELETE', { ids: ids(part) }));
          await done(`Deleted ${plural(can.length, 'item')} forever.`);
        } });
    });
    actions.append(restore, purge);
  } else {
    const groupsNow = await groups(ui);
    const move = h('select', { ariaLabel: 'Move to folder', onchange: () => {
      const [a, folder] = move.value.split(' '), list = chosen();
      move.value = '';
      if (a === undefined || folder === undefined) return;
      if (list.some((i) => i.a !== a)) return void (err.textContent = 'A folder belongs to one vault: select items from that vault only.');
      now(move, list, async () => {
        await perVault(ui, list, (s, part) => api(s, '/ciphers/move', 'PUT', { ids: ids(part), folderId: folder || null }));
        await done(`Moved ${plural(list.length, 'item')}.`);
      });
    } }, h('option', { value: '' }, 'Move to…'), ...groupsNow.flatMap(({ a, folders }) => {
      const tag = groupsNow.length > 1 ? `${a.label}: ` : '';
      return [h('option', { value: `${a.id} ` }, `${tag}No folder`), ...folders.map((f) => h('option', { value: `${a.id} ${f.id}` }, tag + f.name))];
    }));
    const fav = act('Favorite', '', (list) => now(fav, list, async () => {
      await perVault(ui, list, async (s, part) => {
        for (const i of part) await api(s, `/ciphers/${i.id}/partial`, 'PUT', { folderId: i.folder || null, favorite: true });
      });
      await done(`Added ${plural(list.length, 'favorite')}.`);
    }));
    const arch = act('Archive', '', (list) => now(arch, list, async () => {
      await perVault(ui, list, (s, part) => api(s, '/ciphers/archive', 'PUT', { ids: ids(part) }));
      await done(`Archived ${plural(list.length, 'item')}.`);
    }));
    const del = act('Trash', 'danger', (list) => {
      const can = writable(list);
      if (!can.length) return void (err.textContent = 'These items are read-only.');
      confirmView(ui, { heading: 'Move to Trash?', danger: true, items: can, back, yes: 'Move to Trash',
        text: `${plural(can.length, 'item')} will move to Trash, where you can restore ${can.length === 1 ? 'it' : 'them'}.${skipped(list)}`,
        next: async () => {
          await perVault(ui, can, (s, part) => api(s, '/ciphers/delete', 'PUT', { ids: ids(part) }));
          await done(`Moved ${plural(can.length, 'item')} to Trash.`);
        } });
    });
    actions.append(move, fav, arch, del);
  }
  render(title(trash ? 'Trash' : 'Select items'), note && h('p', { className: 'muted' }, note), search,
    h('div', { className: 'inline picks' }, h('label', { className: 'check' }, all, 'Select all'), count), list, actions, err,
    h('div', { className: 'inline' }, h('button', { type: 'button', onclick: () => browseView(ui) }, 'Back')));
  draw();
}

export function trashView(ui) {
  const { h, title, render, unlocked, sess, keys, vaultView } = ui;
  const head = title('Trash'), wait = h('p', { className: 'muted' }, 'Loading…');
  render(head, wait, h('button', { type: 'button', className: 'link', onclick: vaultView }, 'Back to vault'));
  return (async () => {
    const items = [];
    for (const a of unlocked()) {
      const sync = await api(sess(a), '/sync');
      const gone = sync.ciphers.filter((c) => c.deletedDate);
      const when = new Map(gone.map((c) => [c.id, c.deletedDate.slice(0, 10)]));
      for (const i of await decryptVault({ ...sync, ciphers: gone.map((c) => ({ ...c, deletedDate: null })) }, keys[a.id])) {
        items.push({ ...i, a: a.id, deleted: when.get(i.id) });
      }
    }
    if (head.isConnected) await bulkView(ui, items, { trash: true, note: 'The server keeps items here until you delete them, or for as long as it is set to.' });
  })().catch((e) => { if (head.isConnected) wait.textContent = `Trash needs the server: ${e.message}`, wait.className = 'err'; });
}

// One item's folder, and an organization item's collections.
export function moveView(ui, item) {
  const { h, title, field, run, sess, acct, storeCipher, syncAccount, vaultView, accountTask } = ui;
  return loading(ui, `Move ${item.name || 'item'}`, async () => {
    const a = acct(item.a), group = (await groups(ui)).find((g) => g.a.id === item.a);
    const folder = h('select', {}, h('option', { value: '' }, 'No folder'),
      ...group.folders.map((f) => h('option', { value: f.id, selected: f.id === item.folder }, f.name)));
    const mine = item.org ? group.collections.filter((c) => c.organizationId === item.org) : [];
    const boxes = mine.map((c) => {
      const box = h('input', { type: 'checkbox', checked: !!item.cols?.includes(c.id), disabled: !!c.readOnly || readOnly(item), value: c.id });
      return { box, row: h('label', { className: 'check' }, box, c.name) };
    });
    const btn = h('button', { className: 'primary' }, 'Save'), err = h('p', { className: 'err', role: 'alert' });
    const form = h('form', { onsubmit: (e) => {
      e.preventDefault();
      run(btn, err, async () => {
        const collectionIds = boxes.filter((b) => b.box.checked).map((b) => b.box.value);
        const changed = boxes.length && String([...collectionIds].sort()) !== String(mine.filter((c) => item.cols?.includes(c.id)).map((c) => c.id).sort());
        if (changed && !collectionIds.length) throw new Error('Choose at least one collection');
        if ((folder.value || undefined) !== item.folder) {
          const raw = await api(sess(a), `/ciphers/${item.id}/partial`, 'PUT', { folderId: folder.value || null, favorite: !!item.fav });
          await accountTask(a, () => storeCipher(a, raw));
        }
        if (changed) await api(sess(a), `/ciphers/${item.id}/collections_v2`, 'PUT', { collectionIds }), await syncAccount(a), ui.merge();
        vaultView();
      }, 'Saving…');
    } }, field('Folder', folder), boxes.length ? h('h2', {}, 'Collections') : null, ...boxes.map((b) => b.row),
    h('div', { className: 'inline' }, btn, h('button', { type: 'button', onclick: vaultView }, 'Cancel')), err);
    return [form];
  });
}

// A copy in the personal vault. Passkeys, password history and attachments stay with the original.
export async function cloneItem(ui, item) {
  const { sess, acct, keys, loadItem, storeCipher, accountTask, itemView } = ui;
  const a = acct(item.a), full = await loadItem(item);
  if (full.viewPassword === false) throw new Error('Your organization hides this password, so the item cannot be cloned');
  const { encryptImport } = await import('./import-export.js');
  const type = full.type || 1;
  const { ciphers } = await encryptImport({ folders: [], items: [{ type, name: `${full.name} - Clone`, notes: full.notes, favorite: false,
    reprompt: !!full.reprompt, folder: null, fields: full.fields || [], passwordHistory: [],
    login: type === 1 ? { uris: (full.uris || []).map((uri, n) => ({ uri, match: full.m?.[n] ?? null })), username: full.username,
      password: full.password, totp: full.totp, fido2Credentials: [] } : undefined,
    card: full.card, identity: full.identity, sshKey: full.sshKey }] }, keys[a.id]);
  const session = sess(a);
  const body = { ...ciphers[0], folderId: full.raw.organizationId ? null : full.raw.folderId || null,
    encryptedFor: JSON.parse(atob(session.tokens.access.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))).sub };
  const raw = await api(session, '/ciphers', 'POST', body);
  await accountTask(a, () => storeCipher(a, raw));
  itemView(await loadItem({ a: a.id, id: raw.id }));
}

export async function healthView(ui) {
  const { h, render, vault, vaultView, avatar, openItem } = ui;
  const { renderHealthView } = await import('./vault-health.js');
  render(renderHealthView(vault(), { h, avatar, onBack: vaultView, onOpen: (i) => openItem(i).catch((e) => ui.status(e.message)) }));
}

const vaultPick = (ui) => {
  const list = ui.unlocked();
  const select = ui.h('select', {}, ...list.map((a) => ui.h('option', { value: a.id }, a.label)));
  return { select, el: list.length > 1 && ui.field('Vault', select) };
};

export function importView(ui) {
  const { h, title, field, render, run, sess, keys, acct, syncAccount, vaultView, popOut } = ui;
  const { select, el } = vaultPick(ui);
  const err = h('p', { className: 'err', role: 'alert' }), preview = h('div', {});
  const picker = h('input', { type: 'file', accept: '.json,.csv', ariaLabel: 'File to import', onchange: async () => {
    const file = picker.files[0];
    preview.replaceChildren();
    err.textContent = '';
    if (!file) return;
    try {
      const ie = await import('./import-export.js');
      if (file.size > ie.MAX_IMPORT_BYTES) throw new Error('The file is too large to import');
      const parsed = ie.parseImport(await file.text());
      const go = h('button', { type: 'button', className: 'primary', disabled: !parsed.items.length, onclick: () => run(go, err, async () => {
        const a = acct(select.value);
        await ie.runImport(sess(a), keys[a.id], parsed);
        await syncAccount(a).catch(() => {});
        ui.merge();
        vaultView();
        ui.status(`Imported ${plural(parsed.items.length, 'item')}.`, true);
      }, 'Importing…') }, 'Import');
      preview.replaceChildren(h('p', {}, parsed.summary.text),
        ...parsed.skipped.slice(0, 5).map((s) => h('p', { className: 'muted' }, `Skipped ${s.name || '(no name)'}: ${s.reason}`)),
        h('div', { className: 'inline' }, go));
    } catch (e) { err.textContent = e.message; }
  } });
  // the toolbar popup closes when the file dialog takes focus on some systems, so the picker opens in a window
  const choose = ui.toolbar() ? h('button', { type: 'button', className: 'primary', onclick: () => popOut('import') }, 'Open in a window to choose a file')
    : field('File', picker);
  render(title('Import'), h('p', { className: 'muted' }, 'A Bitwarden JSON (unencrypted) or CSV export. Importing the same file twice makes duplicates.'),
    el, choose, preview, err, h('div', { className: 'inline' }, h('button', { type: 'button', onclick: () => browseView(ui) }, 'Back')));
}

export function exportView(ui) {
  const { h, title, field, render, run, sess, keys, acct, local, verify, vaultView } = ui;
  const { select, el } = vaultPick(ui);
  const format = h('select', {}, h('option', { value: 'json' }, 'JSON (all item types)'), h('option', { value: 'csv' }, 'CSV (logins and notes)'));
  const pw = h('input', { type: 'password', required: true });
  const btn = h('button', { className: 'primary' }, 'Export'), err = h('p', { className: 'err', role: 'alert' });
  const form = h('form', { onsubmit: (e) => {
    e.preventDefault();
    run(btn, err, async () => {
      const a = acct(select.value);
      await verify(a.id, pw.value);
      let sync, stale = false;
      try { sync = await api(sess(a), '/sync'); } catch {
        stale = true;
        const s = await local.get([`${a.id}:ids`, `${a.id}:profile`, `${a.id}:folders`]);
        const stored = await local.get((s[`${a.id}:ids`] || []).map((id) => `${a.id}:c:${id}`));
        sync = { profile: s[`${a.id}:profile`], folders: s[`${a.id}:folders`] || [], ciphers: Object.values(stored) };
      }
      const ie = await import('./import-export.js');
      const mine = sync.ciphers.filter((c) => !c.deletedDate && !c.organizationId);
      const items = await decryptVault({ ...sync, ciphers: mine }, keys[a.id], null, true);
      const folders = await ie.decryptFolders(sync.folders, keys[a.id]);
      const csv = format.value === 'csv';
      const body = csv ? ie.toBitwardenCSV(items, folders) : ie.toBitwardenJSON(items, folders);
      ie.download(`ward-export-${new Date().toISOString().slice(0, 10)}.${format.value}`, body, csv ? 'text/csv' : 'application/json');
      pw.value = '';
      const exported = csv ? items.filter((i) => (i.type || 1) <= 2).length : items.length;
      const left = mine.length - exported;
      err.className = 'muted';
      err.textContent = `Exported ${plural(exported, 'item')}.${left ? ` ${plural(left, 'item is', 'items are')} not in the file (${csv ? 'cards, identities, SSH keys or unreadable items' : 'unsupported or unreadable'}).` : ''}${stale ? ' The server could not be reached: this is the last synced copy.' : ''}`;
    }, 'Exporting…').finally(() => err.textContent && !err.textContent.startsWith('Exported') && (err.className = 'err'));
  } }, el, field('Format', format), field('Master password', pw), h('div', { className: 'inline' }, btn,
    h('button', { type: 'button', onclick: () => browseView(ui) }, 'Back')), err);
  render(title('Export'), h('p', { className: 'muted' }, 'The file holds every password in plain text: delete it when you are done. Organization items, attachments and Sends are not included.'), form);
  pw.focus();
}

// Changes made offline that are still waiting: what they are, and the choice where the server's copy moved on.
export function queueView(ui) {
  const { h, run, local, keys, unlocked, queued, replayQueued } = ui;
  const OPS = { create: 'New', update: 'Edit', delete: 'Move to Trash', archive: 'Archive', unarchive: 'Unarchive' };
  return loading(ui, 'Waiting changes', async () => {
    const q = await import('./offline-queue.js');
    const err = h('p', { className: 'err', role: 'alert' });
    const rows = [];
    for (const a of unlocked().filter((x) => queued.has(x.id))) {
      let list;
      try { list = await q.pending(local, a.id, keys[a.id]); } catch {
        const drop = h('button', { type: 'button', className: 'danger', onclick: () => (drop.textContent === 'Sure?'
          ? run(drop, err, async () => { await q.clearQueue(local, a.id); await replayQueued(); await queueView(ui); }) : (drop.textContent = 'Sure?')) }, 'Discard them');
        rows.push(h('p', { className: 'err' }, `${a.label}: the waiting changes can't be read with this vault's key.`), h('div', { className: 'inline' }, drop));
        continue;
      }
      for (const e of list) {
        const choose = (label, choice, className = '') => {
          const b = h('button', { type: 'button', className, onclick: () => run(b, err, async () => {
            await q.resolve(local, a.id, keys[a.id], e.qid, choice);
            await replayQueued();
            await queueView(ui);
          }) }, label);
          return b;
        };
        const state = e.conflict?.gone ? 'Deleted on another device.' : e.conflict ? 'Changed on another device too.' : e.error ? e.error : 'Waiting for the server.';
        const buttons = e.conflict?.gone ? [choose('Discard mine', 'theirs')]
          : e.conflict ? [choose('Keep mine', 'mine', 'primary'), choose('Keep server’s', 'theirs')]
          : [e.error && choose('Retry', 'mine'), choose('Discard', 'theirs', 'quiet')];
        rows.push(h('div', { className: 'card' }, h('b', {}, `${OPS[e.op]}: ${e.name || '(no name)'}`),
          h('p', { className: e.conflict || e.error ? 'err' : 'muted' }, state), h('div', { className: 'inline wrap' }, ...buttons)));
      }
    }
    const send = h('button', { type: 'button', className: 'primary', onclick: () => run(send, err, async () => { await replayQueued(); await queueView(ui); }, 'Sending…') }, 'Send now');
    return [...(rows.length ? rows : [h('p', { className: 'empty' }, 'Nothing is waiting.')]), err,
      h('div', { className: 'inline' }, rows.length ? send : null, h('button', { type: 'button', onclick: ui.vaultView }, 'Back'))];
  });
}
