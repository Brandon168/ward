// The host supplies WHATWG URL objects and the versioned Ward suffix list.
// The WASM module is bundled as bytes for file:// WebKit and MV3. Instantiate
// only on the first use, never during service worker listener registration.
//
// The tag is an empty-named custom section, which engines skip. Chromium counts
// how much a module has run across every document with the same bytes, so a few
// popups in a row would load its optimizing compiler (over 2 MiB). With a
// module of its own, a popup's count ends with it, as it does for its JS.
let instance;
export function ward() {
  if (instance) return instance;
  const tag = String.fromCharCode(0, 9, 0, ...crypto.getRandomValues(new Uint8Array(8)));
  return instance = new WebAssembly.Instance(new WebAssembly.Module(
    Uint8Array.from(atob('WARD_BYTES') + tag, c => c.charCodeAt(0)))).exports;
}

// Blood's verdict for each mode and set of comparisons, asked once. A vault
// has far fewer of them than items, and a call per item on every popup open
// is enough for the browser to load its optimizing compiler.
const verdicts = new Int8Array(40).fill(-1);
function verdict(mode, same, equivalent, origin) {
  const k = mode * 8 + (same ? 4 : 0) + (equivalent ? 2 : 0) + (origin ? 1 : 0);
  if (verdicts[k] < 0) verdicts[k] = ward().site(mode, true, same, equivalent, origin) ? 1 : 0;
  return verdicts[k] === 1;
}

export function suggestions(items, url, equiv, rank, used = {}) {
  const p = pageOf(url);
  if (!p || !Array.isArray(items)) return [];
  const core = ward();
  return items.filter(i => {
    if (!Array.isArray(i?.uris)) return false;
    const known = i.dv === DOMAINS_VERSION && Array.isArray(i.d) && i.d.length === i.uris.length;
    return i.uris.some((u, n) => {
      try {
        const mode = i.m?.[n] ?? defaultMatch;
        if (p.plainHttp && !httpAllowed(u)) return false;
        switch (mode) {
          case 0: {
            const d = known ? i.d[n] : domainOf(u);
            return !!d && verdict(mode, d === p.site,
              d !== p.site && !!equiv(i)?.get(p.site)?.has(d), false);
          }
          case 1: return verdict(mode, toURL(u).host === p.page.host, false, false);
          case 2: {
            const s = toURL(u);
            return verdict(mode, url.startsWith(u) || p.page.href.startsWith(s.href), false, s.origin === p.page.origin);
          }
          case 3: return verdict(mode, u === url, false, false);
          case 4: return verdict(mode, new RegExp(u, 'i').test(url), false, false);
          default: return false;
        }
      } catch { return false; }
    });
  }).sort((x, y) => core.compare(used[`${x.a}:${x.id}`] || 0, used[`${y.a}:${y.id}`] || 0, rank(x.a), rank(y.a)));
}
