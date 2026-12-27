// The same Vein list projection for both hosts. Keep DOM focus in the native
// search field and render only the leading batch of accessible Ward rows.
let scratch, capacity = 0;
function project(vault, here, recent, textOf, siteHost) {
  const core = bw.ward(), matches = new Set(here);
  const encoder = new TextEncoder();
  // Reuse the scratch allocation, clearing the query and each summary after use.
  // Never pass passwords, notes, passkeys or OTP material to the module.
  return (kind, query) => {
    const top = [], rest = [], recentSet = new Set(recent);
    const needle = query && query.isWellFormed() && encoder.encode(query);
    for (const i of vault) {
      const group = core.section(kind, typeOf(i), matches.has(i), recentSet.has(i), !!query);
      if (!group || group === 2 || (!query && group === 1)) continue;
      if (query) {
        const text = textOf(i);
        // UTF-8 replaces lone surrogates. Preserve JS substring semantics there.
        if (!needle || !text.isWellFormed()) {
          if (!text.includes(query)) continue;
        } else {
          const size = text.length * 3 + needle.length;
          if (capacity < size) {
            if (capacity) core.blood_free(scratch, capacity);
            capacity = Math.max(1024, size * 2);
            scratch = core.blood_alloc(capacity, 1);
          }
          const buf = new Uint8Array(core.memory.buffer, scratch, capacity);
          buf.set(needle);
          const n = encoder.encodeInto(text, buf.subarray(needle.length)).written;
          const hit = core.find(scratch + needle.length, n, scratch, needle.length);
          buf.fill(0, 0, n + needle.length);
          if (!hit) continue;
        }
      }
      (group === 1 ? top : rest).push(i);
    }
    if (query) {
      const n = top.length + rest.length;
      return [[`${n} match${n === 1 ? '' : 'es'}`, top.concat(rest)]];
    }
    const groups = [];
    if (here.length && (!kind || kind === 1)) groups.push([`For ${siteHost}`, here]);
    if (!kind && recent.length) groups.push(['Recent', recent]);
    groups.push([kind ? KINDS.find(([t]) => t === kind)[1] : `All items · ${vault.length}`, rest]);
    return groups;
  };
}

function moveRow(at, rows, key) {
  return rows[bw.ward().step(at, rows.length, key === 'ArrowDown' ? 1 : -1)];
}

function chips(kind, pick) {
  return [[0, 'All'], ...KINDS].map(([t, label]) =>
    h('button', { className: t === kind ? 'on' : '', ariaPressed: String(t === kind), onclick: () => pick(t) }, label));
}

function vaultLayout(pane, search, buttons, kinds, list, status, update, foot) {
  const brand = h('span', { className: 'brand' }, 'Ward');
  if (pane) render(h('div', { className: 'bar top' }, brand, search, ...buttons), update,
    h('div', { className: 'split' }, h('div', { className: 'side' }, kinds, list, status, foot), pane));
  else render(h('div', { className: 'bar' }, brand, ...buttons), update, search, kinds, list, status, foot);
}
