// Ward's passkey pill (0.14.0): when a site asks for a passkey (a modal navigator.credentials.get) and an open vault holds
// one for it, background.js injects this file into the page's top frame and calls wardPill(). It shows a small bar centred
// at the top of the page: the passkey's login, "Use passkey" and ×, with "Other logins" under it when there are more.
// One genuine click signs in (background.js signs and answers the page, as for the menu's passkey rows); × or Esc hands
// the request to the browser's own prompt. A closed shadow root keeps the names out of the page's reach, and a click
// counts only on the visible pill (the checks menu.js makes); a page that moves or restyles it gets Ward's window instead.
if (!globalThis.wardPill) {
  const THEME = `
    :host { all: initial; }
    .box { --bg: #14171c; --panel: #1b1f26; --raised: #232831; --fg: #e8ebf0; --muted: #8b93a1; --line: #2a303a; --accent: #4f8cff;
      box-sizing: border-box; background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 12px;
      box-shadow: 0 8px 24px #0000004d, 0 1px 3px #00000033; font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    @media (prefers-color-scheme: light) { .box { --bg: #fff; --panel: #f6f7f9; --raised: #eef0f3; --fg: #14171c; --muted: #6b7280;
      --line: #e3e6ea; --accent: #2f6fec; box-shadow: 0 8px 24px #0f172a1f, 0 1px 3px #0f172a14; } }
    .box { animation: ward-in .14s cubic-bezier(.2, 0, 0, 1); }
    @keyframes ward-in { from { opacity: 0; transform: translateY(-4px) scale(.98); } }
    button { transition: background-color .1s, color .1s, filter .1s; }
    @media (prefers-reduced-motion: reduce) { .box { animation: none; } button { transition: none; } }`;
  const PALETTE = ['#2f6fec', '#e2553f', '#16a34a', '#9333ea', '#ea8a0c', '#0891b2', '#db2777', '#4b5563']; // popup.js
  const hue = (s) => PALETTE[[...String(s || '?')].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];
  const ICON = { // popup.js ICONS
    shield: 'M12 3l7 2.8V11c0 4.6-2.9 8-7 10-4.1-2-7-5.4-7-10V5.8zM9.6 11.4h4.8v3.6H9.6zM10.6 11.4V10a1.4 1.4 0 0 1 2.8 0v1.4',
    passkey: 'M9 4a3.5 3.5 0 1 0 0 7a3.5 3.5 0 0 0 0-7M3 20a6 6 0 0 1 9.5-4.9M17.5 11a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5M17.5 16v5M17.5 19h2',
    x: 'M6 6l12 12M18 6 6 18', down: 'M6 9l6 6 6-6',
  };
  const el = (tag, text, className) => Object.assign(document.createElement(tag), { textContent: text ?? '', className: className || '' });
  const icon = (name, size = 16) => {
    const svg = (n) => document.createElementNS('http://www.w3.org/2000/svg', n), s = svg('svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
    s.appendChild(svg('path')).setAttribute('d', ICON[name]);
    return s;
  };
  const send = (m) => { try { return chrome.runtime.sendMessage(m).catch(() => null); } catch { return Promise.resolve(null); } };
  const styleHides = (cs) => cs.opacity !== '1' || cs.visibility !== 'visible' || cs.filter !== 'none' || cs.clipPath !== 'none'
    || cs.mixBlendMode !== 'normal' || (cs.mask && cs.mask !== 'none') || cs.transform !== 'none' || cs.webkitTextFillColor !== cs.color;
  // the page can't reach inside, but it could paint over the whole thing with the host element's own ::before or ::after
  const paintedOver = (h) => ['::before', '::after'].some((p) => !/^(none|normal)$/.test(getComputedStyle(h, p).content));
  const rectOf = (x) => { const r = x.getBoundingClientRect(); return `${r.left},${r.top},${r.width},${r.height}`; };

  let host = null, done = null;
  // data: { key, site, expires (ms left), rows: [{ k, name, username, vault }] }, the site's passkeys, most recently used first
  globalThis.wardPill = ({ key, site, expires, rows }) => {
    done?.();
    if (typeof key !== 'string' || !Array.isArray(rows) || !rows.length) return false;
    let shownAt = 0, visible = null, rect = '', watch, guard, timer, open = false;
    const close = () => {
      if (!host) return;
      const h = host; // fades out (100 ms, opacity only), taking no clicks; at once with reduced motion
      watch?.disconnect(), guard?.disconnect(), clearTimeout(timer), (h.style.pointerEvents = 'none');
      matchMedia('(prefers-reduced-motion: reduce)').matches ? h.remove() : h.animate({ opacity: [1, 0] }, 100).finished.finally(() => h.remove());
      removeEventListener('keydown', onKey, true), removeEventListener('resize', moved);
      host = done = null;
    };
    const pick = (k) => (close(), send({ wardPill: key, pick: k }));
    const onKey = (e) => e.isTrusted && e.key === 'Escape' && host && pick('device');
    // 'ok' acts, 'wait' ignores the press (too early, visibility not known yet), 'no' hands the sign-in to Ward's window
    const genuine = (e, b) => {
      if (!e.isTrusted || !host) return 'no';
      if (performance.now() - shownAt < 400) return 'wait';
      if (visible === false) return 'no';
      if (visible === null && 'isVisible' in IntersectionObserverEntry.prototype) return 'wait';
      if (rectOf(host) !== rect) return 'no';
      const root = getComputedStyle(document.documentElement);
      if (styleHides(getComputedStyle(host)) || paintedOver(host) || root.opacity !== '1' || root.filter !== 'none') return 'no';
      // a key press (Enter or Space on a focused button) has no point; the focus inside the closed root is Ward's own
      return e.detail === 0 ? (shadow.activeElement === b ? 'ok' : 'no') : document.elementFromPoint(e.clientX, e.clientY) === host ? 'ok' : 'no';
    };
    const act = (b, k) => b.addEventListener('click', (e) => {
      const v = genuine(e, b);
      if (v !== 'wait') pick(v === 'ok' ? k : 'window');
    });

    host = document.createElement('div');
    host.setAttribute('data-ward-pill', '');
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; top: 12px; left: 0; right: 0; margin: 0 auto; width: max-content; max-width: calc(100vw - 24px);';
    // the window resized or the list opened: the pill moved under the pointer, so the same pause before it acts
    const moved = (e) => e?.isTrusted !== false && ((rect = rectOf(host)), (shownAt = performance.now()));
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.append(el('style', `${THEME}
      .wrap { display: flex; flex-direction: column; align-items: center; }
      .box.pill { display: flex; align-items: center; gap: 10px; padding: 6px 6px 6px 8px; border-radius: 999px; border-color: var(--accent);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent), 0 8px 24px #0000004d; max-width: 100%; }
      .mark { width: 28px; height: 28px; border-radius: 999px; flex: none; display: flex; align-items: center; justify-content: center; background: var(--accent); color: #fff; }
      .av { width: 28px; height: 28px; border-radius: 7px; flex: none; display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; }
      .info { min-width: 0; max-width: 220px; }
      b, small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      b { font-weight: 600; } small { color: var(--muted); font-size: 11.5px; }
      button { font: inherit; cursor: pointer; white-space: nowrap; border-radius: 999px; }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      .primary { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
      .primary:hover { filter: brightness(1.08); }
      .quiet { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; background: none; color: var(--muted); }
      .quiet:hover { background: var(--raised); color: var(--fg); }
      .box.tab { display: inline-flex; align-items: center; gap: 4px; margin-top: -1px; padding: 3px 12px 4px; border-top: 0;
        border-radius: 0 0 10px 10px; box-shadow: 0 4px 12px #0000002e; color: var(--muted); font-size: 12px; }
      .tab:hover { color: var(--fg); }
      .tab.on svg { transform: rotate(180deg); }
      .box.more { margin-top: 6px; padding: 4px; width: 300px; max-width: 100%; }
      .row { all: unset; display: flex; align-items: center; gap: 10px; box-sizing: border-box; width: 100%; padding: 6px; border-radius: 8px; cursor: pointer; }
      .row:hover { background: var(--raised); }
      .row:active, .quiet:active { background: var(--line); } .primary:active { filter: brightness(.94); }
      .row:focus-visible { outline: 2px solid var(--accent); }
      .row .info { flex: 1; max-width: none; }
      .link { all: unset; display: block; box-sizing: border-box; width: 100%; margin-top: 4px; padding: 7px 8px 3px; border-top: 1px solid var(--line);
        color: var(--muted); font-size: 12px; cursor: pointer; }
      .link:hover { color: var(--fg); }
      .link:focus-visible { outline: 2px solid var(--accent); }`));
    const wrap = shadow.appendChild(el('div', '', 'wrap'));
    const info = (r) => {
      const sub = [r.username || '(no username)', r.vault].filter(Boolean).join(' · ');
      const out = el('span', '', 'info');
      out.append(el('b', r.name || '(no name)'), el('small', sub));
      out.title = `${r.name || '(no name)'}\n${sub}`;
      return out;
    };
    const [first, ...others] = rows;
    const pill = wrap.appendChild(el('div', '', 'box pill'));
    pill.setAttribute('role', 'dialog');
    pill.setAttribute('aria-label', `Ward: sign in to ${site} with a passkey`);
    const mark = pill.appendChild(el('span', '', 'mark'));
    mark.append(icon('shield'));
    mark.title = 'Ward';
    pill.append(info(first));
    const use = pill.appendChild(el('button', '', 'primary'));
    use.append(icon('passkey', 15), 'Use passkey');
    use.title = `Sign in to ${site} as ${first.username || first.name}`;
    act(use, first.k);
    const x = pill.appendChild(el('button', '', 'quiet'));
    x.append(icon('x'));
    x.title = x.ariaLabel = 'Close: the browser\'s own passkey prompt opens';
    x.addEventListener('click', (e) => e.isTrusted && pick('device')); // dismissing needs no visibility proof
    if (others.length) {
      const tab = wrap.appendChild(el('button', 'Other logins', 'box tab'));
      tab.append(icon('down', 13));
      tab.ariaExpanded = 'false';
      let more;
      tab.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        open = !open;
        tab.classList.toggle('on', open);
        tab.ariaExpanded = String(open);
        if (!open) return more?.remove(), moved();
        more = wrap.appendChild(el('div', '', 'box more'));
        for (const r of others) {
          const b = more.appendChild(el('button', '', 'row'));
          const av = b.appendChild(el('span', (r.name || '?').trim()[0]?.toUpperCase() || '?', 'av'));
          av.style.background = hue(r.name);
          b.append(info(r));
          act(b, r.k);
        }
        const dev = more.appendChild(el('button', 'Use device or security key', 'link'));
        dev.title = 'Hand this sign-in to the browser: a phone, security key or the computer\'s own passkeys';
        dev.addEventListener('click', (e) => e.isTrusted && pick('device'));
        moved();
      });
    }
    // the page never sees presses on the pill
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu', 'keydown', 'keyup']) {
      shadow.addEventListener(t, (e) => e.stopPropagation());
    }
    document.documentElement.append(host);
    moved();
    addEventListener('keydown', onKey, true);
    addEventListener('resize', moved);
    // any change the page makes to the pill element (position, style, attributes) hands the sign-in to Ward's window
    guard = new MutationObserver(() => pick('window'));
    guard.observe(host, { attributes: true });
    try {
      watch = new IntersectionObserver((en) => { const e = en.at(-1); visible = 'isVisible' in e ? e.isVisible : null; }, { trackVisibility: true, delay: 100 });
      watch.observe(host);
    } catch { watch = null; }
    timer = setTimeout(close, Math.max(0, Number(expires) || 0)); // the page's request timed out meanwhile
    done = close;
    return true;
  };
}
