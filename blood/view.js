// The same Vein list projection for both hosts. Keep DOM focus in the native
// search field and render only the leading batch of accessible Ward rows.
//
// A keystroke's search crosses into WASM in batches of about this many UTF-16
// units: one call for a few hundred items. A call per item, or a loop over
// bytes in JS, gets hot enough that the browser loads its optimizing compiler,
// which costs megabytes.
const BATCH = 16384;
let scratch = 0, capacity = 0;
function memory(core, size) {
  if (capacity < size) {
    if (capacity) core.blood_free(scratch, capacity);
    capacity = 0;
    scratch = core.blood_alloc(size, 1) >>> 0;
    if (!scratch) throw Error('Out of memory');
    capacity = size;
  }
  return new Uint8Array(core.memory.buffer, scratch, capacity);
}
// Which texts contain the query, as indexes. The query, the hits and the texts
// share one buffer, zeroed before returning: no record or query outlives the
// call in WASM. UTF-8 needs at most 3 bytes per UTF-16 unit.
const encoder = new TextEncoder();
function searchBatch(core, texts, query, joined = texts.join('\0')) {
  const out = [];
  if (query.isWellFormed() && joined.isWellFormed()) {
    const from = query.length * 3, at = from + texts.length;
    // Most vaults need one size for good; the untouched end costs nothing.
    const buf = memory(core, Math.max(3 * BATCH + 4096, at + joined.length * 3));
    let used = at;
    try {
      const size = encoder.encodeInto(query, buf).written, hits = buf.subarray(from, at).fill(0);
      const { written } = encoder.encodeInto(joined, buf.subarray(at));
      used += written;
      if (texts.length === 1) {
        if (core.find(scratch + at, written, scratch, size)) out.push(0);
        return out;
      }
      if (!query.includes('\0') && core.search(scratch + at, written, scratch, size, scratch + from, texts.length) === texts.length) {
        for (let k = hits.indexOf(1); k >= 0; k = hits.indexOf(1, k + 1)) out.push(k);
        return out;
      }
    } finally { buf.fill(0, 0, used); }
  } else if (texts.length === 1) return joined.includes(query) ? [0] : out;
  // A NUL or a lone surrogate somewhere in the batch: one text at a time.
  texts.forEach((text, k) => searchBatch(core, [text], query).length && out.push(k));
  return out;
}
function project(vault, here, recent, textOf, siteHost) {
  const core = bw.ward(), matches = new Set(here);
  const recentSet = new Set(recent);
  // `steps` keeps the hits of each query typed on the way here, so deleting a
  // character needs no second search. `batches` joins the vault's texts once, on
  // the first search: joined again on each keystroke they are garbage to collect.
  let previous, hits, filter, all, batches;
  const steps = [], sec = new Int8Array(32);
  const found = () => [[`${hits.length} match${hits.length === 1 ? '' : 'es'}`, hits]];
  const classify = (i, kind, searching) => {
    const t = typeOf(i), h = matches.size > 0 && matches.has(i), r = recentSet.size > 0 && recentSet.has(i);
    if ((t | 0) !== t || (t >>> 0) >= 8) return core.section(kind, t, h, r, searching);
    const sk = (t << 2) | (h ? 2 : 0) | (r ? 1 : 0);
    return sec[sk] < 0 ? (sec[sk] = core.section(kind, t, h, r, searching)) : sec[sk];
  };
  const batch = from => {
    const out = [];
    let items = [], texts = [], units = 0;
    const push = () => {
      out.push([items, texts, texts.join('\0')]);
      items = []; texts = []; units = 0;
    };
    for (const i of from) {
      const text = textOf(i);
      if (units && units + text.length > BATCH) push();
      items.push(i); texts.push(text);
      units += text.length + 1;
    }
    if (units) push();
    return out;
  };

  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; hits = null; steps.length = 0; return all; }
    if (query && previous && kind === filter && previous.startsWith(query)) {
      while (steps.length && steps[steps.length - 1][0].length > query.length) steps.pop();
      const step = steps[steps.length - 1];
      if (step?.[0] === query) { previous = query; hits = step[1]; return found(); }
    }
    const top = [], rest = [], searching = !!query;
    const typedOn = previous && query.startsWith(previous) && kind === filter;
    // Unless the hits are few, joining them again costs more than searching the whole vault.
    const narrowing = typedOn && hits.length * 4 < vault.length;
    sec.fill(-1);
    const add = i => {
      const group = classify(i, kind, searching);
      if (group && group !== 2 && (searching || group !== 1)) (group === 1 ? top : rest).push(i);
    };
    if (searching) {
      for (const [items, texts, joined] of narrowing ? batch(hits) : batches ||= batch(vault))
        for (const k of searchBatch(core, texts, query, joined)) if (!kind || classify(items[k], kind, true)) add(items[k]);
    } else for (const i of vault) add(i);
    previous = query;
    filter = kind;
    if (searching) {
      hits = top.length ? top.concat(rest) : rest;
      if (!typedOn) steps.length = 0;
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
