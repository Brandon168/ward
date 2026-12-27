// The host supplies WHATWG URL objects and the versioned Ward suffix list.
// The WASM module is bundled as bytes for file:// WebKit and MV3. Instantiate
// only on the first use, never during service worker listener registration.
let instance;
export function ward() {
  return instance ??= new WebAssembly.Instance(new WebAssembly.Module(
    Uint8Array.from(atob('WARD_BYTES'), c => c.charCodeAt(0)))).exports;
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
            return !!d && core.site(mode, true, d === p.site,
              d !== p.site && !!equiv(i)?.get(p.site)?.has(d), false);
          }
          case 1: return core.site(mode, true, toURL(u).host === p.page.host, false, false);
          case 2: {
            const s = toURL(u);
            return core.site(mode, true, url.startsWith(u) || p.page.href.startsWith(s.href), false, s.origin === p.page.origin);
          }
          case 3: return core.site(mode, true, u === url, false, false);
          case 4: return core.site(mode, true, new RegExp(u, 'i').test(url), false, false);
          default: return false;
        }
      } catch { return false; }
    });
  }).sort((x, y) => core.compare(used[`${x.a}:${x.id}`] || 0, used[`${y.a}:${y.id}`] || 0, rank(x.a), rank(y.a)));
}
