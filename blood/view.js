// The same Vein list projection for both hosts. Keep DOM focus in the native
// search field and render only the leading batch of accessible Ward rows.
let scratch, capacity = 0;
function project(vault, here, recent, textOf, siteHost) {
  const core = bw.ward(), matches = new Set(here);
  const encoder = new TextEncoder();
  const recentSet = new Set(recent);
  // Cache pre-encoded UTF-8 bytes per item for this view (invalidated if text changes).
  const encoded = new WeakMap();
  // A single scratch buffer shared across draws. Only potential matches
  // cross the boundary. No record or query outlives the call in WASM.
  let previous, hits, filter, all;

  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; return all; }
    const top = [], rest = [];
    const needle = query && query.isWellFormed() && encoder.encode(query);
    const narrowing = !!(previous && query.startsWith(previous) && kind === filter);
    const probe = narrowing ? query.slice(previous.length) : (query.length > 2 ? query.slice(0, -1) : query[0]);
    const scope = narrowing ? hits : vault;
    let buf;
    try {
      for (const i of scope) {
        if (query) {
          const text = textOf(i);
          // Skip rows missing a necessary substring (new suffix when narrowing, prefix otherwise).
          if (probe && text.indexOf(probe) < 0) continue;
          if (!needle) {
            if (!text.includes(query)) continue;
          } else {
            let entry = encoded.get(i);
            if (!entry || entry.text !== text) {
              entry = { text, bytes: text.isWellFormed() ? encoder.encode(text) : null };
              encoded.set(i, entry);
            }
            const bytes = entry.bytes;
            if (!bytes) {
              if (!text.includes(query)) continue;
            } else {
              if (bytes.length < needle.length) continue;
              const size = bytes.length + needle.length;
              if (capacity < size) {
                if (capacity) {
                  new Uint8Array(core.memory.buffer, scratch, capacity).fill(0);
                  core.blood_free(scratch, capacity);
                }
                capacity = Math.max(1024, size * 2);
                scratch = core.blood_alloc(capacity, 1) >>> 0;
                buf = null;
              }
              if (!buf) {
                new Uint8Array(core.memory.buffer, scratch, needle.length).set(needle);
                buf = new Uint8Array(core.memory.buffer, scratch + needle.length, capacity - needle.length);
              }
              buf.set(bytes);
              if (!core.find(scratch + needle.length, bytes.length, scratch, needle.length)) continue;
            }
          }
        }
        const group = core.section(kind, typeOf(i), matches.has(i), recentSet.has(i), !!query);
        if (!group || group === 2 || (!query && group === 1)) continue;
        (group === 1 ? top : rest).push(i);
      }
    } finally {
      if (buf) new Uint8Array(core.memory.buffer, scratch, capacity).fill(0);
    }
    previous = query;
    filter = kind;
    if (query) {
      const n = top.length + rest.length;
      hits = top.concat(rest);
      return [[`${n} match${n === 1 ? '' : 'es'}`, hits]];
    }
    const groups = [];
    if (here.length && (!kind || kind === 1)) groups.push([`For ${siteHost}`, here]);
    if (!kind && recent.length) groups.push(['Recent', recent]);
    groups.push([kind ? KINDS.find(([t]) => t === kind)[1] : `All items · ${vault.length}`, rest]);
    if (!kind) all = groups;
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

// Detail headers share the same avatar, title and keyboard action order.
function detailHead(item, ...buttons) {
  return h('div', {className:'bar dhead'}, avatar(item, true), title(item.name || '(no name)'),
    h('span', {className:'hacts'}, ...buttons));
}
