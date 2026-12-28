// The same Vein list projection for both hosts. Keep DOM focus in the native
// search field and render only the leading batch of accessible Ward rows.
let scratch, capacity = 0;
function project(vault, here, recent, textOf, siteHost) {
  const core = bw.ward(), matches = new Set(here);
  const encoder = new TextEncoder();
  const recentSet = new Set(recent);
  // A single scratch buffer shared across draws. Only potential matches
  // cross the boundary, encoded straight into it. No record or query
  // outlives the call in WASM. `steps` keeps the hits of each query typed on
  // the way here, so deleting a character needs no second search.
  let previous, hits, filter, all;
  const steps = [];
  const found = () => [[`${hits.length} match${hits.length === 1 ? '' : 'es'}`, hits]];

  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; steps.length = 0; return all; }
    if (query && previous && kind === filter && previous.startsWith(query)) {
      while (steps.length && steps[steps.length - 1][0].length > query.length) steps.pop();
      const step = steps[steps.length - 1];
      if (step?.[0] === query) { previous = query; hits = step[1]; return found(); }
    }
    const top = [], rest = [];
    const needle = query && query.isWellFormed() && encoder.encode(query);
    const narrowing = !!(previous && query.startsWith(previous) && kind === filter);
    const probe = narrowing ? query.slice(previous.length) : (query.length > 2 ? query.slice(0, -1) : query[0]);
    const scope = narrowing ? hits : vault;
    let buf, used = 0;
    try {
      for (const i of scope) {
        if (query) {
          const text = textOf(i);
          // Skip rows missing a necessary substring (new suffix when narrowing, prefix otherwise).
          if (probe && text.indexOf(probe) < 0) continue;
          if (!needle || !text.isWellFormed()) {
            if (!text.includes(query)) continue;
          } else {
            const size = text.length * 3 + needle.length; // UTF-8 needs at most 3 bytes per UTF-16 unit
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
            const { written } = encoder.encodeInto(text, buf);
            if (written > used) used = written;
            if (!core.find(scratch + needle.length, written, scratch, needle.length)) continue;
          }
        }
        const group = core.section(kind, typeOf(i), matches.has(i), recentSet.has(i), !!query);
        if (!group || group === 2 || (!query && group === 1)) continue;
        (group === 1 ? top : rest).push(i);
      }
    } finally {
      if (buf) new Uint8Array(core.memory.buffer, scratch, needle.length + used).fill(0);
    }
    previous = query;
    filter = kind;
    if (query) {
      hits = top.length ? top.concat(rest) : rest;
      if (!narrowing) steps.length = 0;
      steps.push([query, hits]);
      return found();
    }
    steps.length = 0;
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
