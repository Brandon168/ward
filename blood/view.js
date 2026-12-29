// The same Vein list projection for both hosts. Keep DOM focus in the native
// search field and render only the leading batch of accessible Ward rows.
//
// A keystroke's search crosses into WASM in batches of about this many UTF-16
// units: one call for a few hundred items. A call per item, or a loop over
// bytes in JS, gets hot enough that the browser loads its optimizing compiler,
// which costs megabytes.
const BATCH = 16384;
let scratch = 0, capacity = 0, memBuf = null, memU8 = null, memU32 = null;
function memory(core, size) {
  if (capacity < size) {
    if (capacity) core.blood_free(scratch, capacity);
    capacity = 0;
    scratch = core.blood_alloc(size, 1) >>> 0;
    if (!scratch) throw Error('Out of memory');
    capacity = size;
  }
  if (core.memory.buffer !== memBuf) {
    memBuf = core.memory.buffer;
    memU8 = new Uint8Array(memBuf);
    memU32 = new Uint32Array(memBuf);
  }
  return memU8;
}
// Which texts contain the query, as indexes. The query, the hits and the texts
// share one buffer, zeroed before returning: no record or query outlives the
// call in WASM. UTF-8 needs at most 3 bytes per UTF-16 unit.
const encoder = new TextEncoder();
function searchBatch(core, texts, query) {
  const joined = texts.join('\0'), out = [];
  if (query.isWellFormed() && joined.isWellFormed()) {
    const from = query.length * 3, at = from + texts.length;
    // Most vaults need one size for good; the untouched end costs nothing.
    const buf = memory(core, Math.max(3 * BATCH + 4096, at + joined.length * 3));
    let used = at;
    try {
      const size = encoder.encodeInto(query, buf.subarray(scratch, scratch + from)).written;
      buf.fill(0, scratch + from, scratch + at);
      const { written } = encoder.encodeInto(joined, buf.subarray(scratch + at));
      used += written;
      if (texts.length === 1) {
        if (core.find(scratch + at, written, scratch, size)) out.push(0);
        return out;
      }
      if (!query.includes('\0') && core.search(scratch + at, written, scratch, size, scratch + from, texts.length) === texts.length) {
        for (let k = 0; k < texts.length; k++) if (buf[scratch + from + k]) out.push(k);
        return out;
      }
    } finally { buf.fill(0, scratch, scratch + used); }
  } else if (texts.length === 1) return joined.includes(query) ? [0] : out;
  // A NUL or a lone surrogate somewhere in the batch: one text at a time.
  texts.forEach((text, k) => searchBatch(core, [text], query).length && out.push(k));
  return out;
}
// Search a pre-encoded NUL-joined UTF-8 batch with zero per-keystroke string
// joins, allocations or encoding. WASM memory is still zeroed before returning.
function searchBytes(core, b, query, qBytes, kind, classify, add) {
  const n = b.items.length, qRoom = (qBytes.length + 3) & ~3, nRoom = (n + 3) & ~3;
  const buf = memory(core, Math.max(3 * BATCH + 4096, qRoom + 4 + nRoom + b.bytes.length));
  const from = ((scratch + qRoom + 3) & ~3) - scratch, at = from + nRoom, used = at + b.bytes.length;
  let fallback = false;
  try {
    buf.set(qBytes, scratch);
    buf.fill(0, scratch + from, scratch + at);
    buf.set(b.bytes, scratch + at);
    if (core.search(scratch + at, b.bytes.length, scratch, qBytes.length, scratch + from, n) !== n) {
      fallback = true;
    } else {
      for (let w = (scratch + from) >> 2, end = w + (nRoom >> 2), i = 0; w < end; w++, i += 4) {
        if (!memU32[w]) continue;
        for (let k = i, stop = Math.min(i + 4, n); k < stop; k++) {
          if (buf[scratch + from + k] && (!kind || classify(b.items[k], kind, true))) add(b.items[k]);
        }
      }
    }
  } finally { buf.fill(0, scratch, scratch + used); }
  if (fallback) for (const k of searchBatch(core, b.texts, query)) {
    const item = b.items[k];
    if (!kind || classify(item, kind, true)) add(item);
  }
}
function project(vault, here, recent, textOf, siteHost) {
  const core = bw.ward(), matches = new Set(here);
  const recentSet = new Set(recent);
  // `steps` keeps the hits of each query typed on the way here, so deleting a
  // character needs no second search. `batches` encodes each vault batch once
  // lazily on the first search so keystrokes avoid joining/encoding/GC.
  let previous, hits, filter, all, batches;
  const steps = [], sec = new Int8Array(32);
  const found = () => [[`${hits.length} match${hits.length === 1 ? '' : 'es'}`, hits]];
  const classify = (i, kind, searching) => {
    const t = typeOf(i), h = matches.size > 0 && matches.has(i), r = recentSet.size > 0 && recentSet.has(i);
    if ((t | 0) !== t || (t >>> 0) >= 8) return core.section(kind, t, h, r, searching);
    const sk = (t << 2) | (h ? 2 : 0) | (r ? 1 : 0);
    return sec[sk] < 0 ? (sec[sk] = core.section(kind, t, h, r, searching)) : sec[sk];
  };
  const buildBatches = () => {
    batches = [];
    let items = [], texts = [], units = 0;
    const push = () => {
      const joined = texts.join('\0');
      const ok = texts.length > 1 && joined.isWellFormed() && !texts.some(t => t.includes('\0'));
      batches.push({ items, texts, bytes: ok ? encoder.encode(joined) : null });
      items = []; texts = []; units = 0;
    };
    for (const i of vault) {
      const text = textOf(i);
      if (units && units + text.length > BATCH) push();
      items.push(i); texts.push(text);
      units += text.length + 1;
    }
    if (units) push();
  };

  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; hits = null; steps.length = 0; return all; }
    if (query && previous && kind === filter && previous.startsWith(query)) {
      while (steps.length && steps[steps.length - 1][0].length > query.length) steps.pop();
      const step = steps[steps.length - 1];
      if (step?.[0] === query) { previous = query; hits = step[1]; return found(); }
    }
    const top = [], rest = [], searching = !!query;
    const narrowing = !!(previous && query.startsWith(previous) && kind === filter);
    sec.fill(-1);
    const add = i => {
      const group = classify(i, kind, searching);
      if (group && group !== 2 && (searching || group !== 1)) (group === 1 ? top : rest).push(i);
    };
    if (searching) {
      if (!narrowing) {
        if (!batches) buildBatches();
        const qBytes = query.isWellFormed() && !query.includes('\0') ? encoder.encode(query) : null;
        for (const b of batches) {
          if (qBytes && b.bytes) searchBytes(core, b, query, qBytes, kind, classify, add);
          else {
            const list = kind ? b.items.filter(i => classify(i, kind, true)) : b.items;
            const texts = kind ? list.map(textOf) : b.texts;
            if (list.length) for (const k of searchBatch(core, texts, query)) add(list[k]);
          }
        }
      } else {
        let items = [], texts = [], units = 0;
        const flush = () => {
          for (const k of searchBatch(core, texts, query)) add(items[k]);
          items = []; texts = []; units = 0;
        };
        for (const i of hits) {
          if (kind && !classify(i, kind, true)) continue;
          const text = textOf(i);
          if (units && units + text.length > BATCH) flush();
          items.push(i); texts.push(text);
          units += text.length + 1;
        }
        if (units) flush();
      }
    } else for (const i of vault) add(i);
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
