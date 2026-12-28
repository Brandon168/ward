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
  const steps = [], sec = new Int8Array(32);
  const found = () => [[`${hits.length} match${hits.length === 1 ? '' : 'es'}`, hits]];
  const classify = (i, kind, searching) => {
    const t = typeOf(i), h = matches.size > 0 && matches.has(i), r = recentSet.size > 0 && recentSet.has(i);
    if ((t | 0) !== t || (t >>> 0) >= 8) return core.section(kind, t, h, r, searching);
    const sk = (t << 2) | (h ? 2 : 0) | (r ? 1 : 0);
    return sec[sk] < 0 ? (sec[sk] = core.section(kind, t, h, r, searching)) : sec[sk];
  };

  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; hits = null; steps.length = 0; return all; }
    if (query && previous && kind === filter && previous.startsWith(query)) {
      while (steps.length && steps[steps.length - 1][0].length > query.length) steps.pop();
      const step = steps[steps.length - 1];
      if (step?.[0] === query) { previous = query; hits = step[1]; return found(); }
    }
    const top = [], rest = [], searching = !!query;
    const needle = searching && query.isWellFormed() && encoder.encode(query);
    const narrowing = !!(previous && query.startsWith(previous) && kind === filter);
    const probe = narrowing ? query.slice(1) : (query.length > 2 ? query.slice(0, -1) : query[0]);
    const scope = narrowing ? hits : vault;
    sec.fill(-1);
    let buf, used = 0;
    try {
      for (const i of scope) {
        let group = -1;
        if (kind) {
          group = classify(i, kind, searching);
          if (!group || group === 2 || (!searching && group === 1)) continue;
        }
        if (searching) {
          const text = textOf(i);
          // Skip rows missing a necessary substring (shorter suffix when narrowing, prefix otherwise).
          if (probe && text.indexOf(probe) < 0) continue;
          if (!needle) {
            if (!text.includes(query)) continue;
          } else {
            const len = text.length, size = len * 3 + needle.length; // UTF-8 needs at most 3 bytes per UTF-16 unit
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
            let written = 0, ascii = true;
            for (let k = 0; k < len; k++) {
              const c = text.charCodeAt(k);
              if (c > 127) { ascii = false; if (k > used) used = k; break; }
              buf[k] = c;
            }
            if (ascii) {
              written = len;
            } else if (!text.isWellFormed()) {
              if (!text.includes(query)) continue;
              written = -1;
            } else {
              written = encoder.encodeInto(text, buf).written;
            }
            if (written >= 0) {
              if (written > used) used = written;
              if (!core.find(scratch + needle.length, written, scratch, needle.length)) continue;
            }
          }
        }
        if (group < 0) {
          group = classify(i, kind, searching);
          if (!group || group === 2 || (!searching && group === 1)) continue;
        }
        (group === 1 ? top : rest).push(i);
      }
    } finally {
      if (buf) new Uint8Array(core.memory.buffer, scratch, needle.length + used).fill(0);
    }
    previous = query;
    filter = kind;
    if (searching) {
      hits = top.length ? top.concat(rest) : rest;
      if (!narrowing) steps.length = 0;
      steps.push([query, hits]);
      return found();
    }
    hits = null;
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
