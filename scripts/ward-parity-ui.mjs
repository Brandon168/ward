// Runs in the throwaway browser. This is the binding to Ward's visible UI. No extension performance marks,
// storage, unpublished messages or changes to the loaded files. See docs/ward-parity.md for other renderers.
export function observe({ surface, expectations, username, password }) {
  const p = globalThis.parity = { documentStart: !document.body && document.readyState === 'loading', typed: 0 };
  const now = () => performance.now();
  const one = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const frame = () => new Promise(requestAnimationFrame);
  const visible = e => {
    if (!e || document.hidden || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const b = e.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && e.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
  };
  p.button = text => all('button').find(b => b.textContent.trim() === text && !b.disabled && b.getClientRects().length);
  p.press = text => {
    const button = p.button(text);
    if (!button) return null;
    button.scrollIntoView({ block: 'center' });
    if (!visible(button)) return null;
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };
  // The sample must be present on both sides of a rendering opportunity. A spinner's FCP is not sufficient.
  const painted = async check => {
    const end = now() + 20000;
    while (now() < end) {
      await frame();
      if (!check()) continue;
      const list = now();
      await frame(); // a timer posted from rAF can still fire before that frame paints
      const shown = now();
      if (check()) return { list, shown };
    }
    throw Error('expected fixture content did not become visible and usable');
  };

  for (const type of ['layout-shift', 'long-animation-frame', 'paint']) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) throw Error('missing PerformanceObserver type ' + type);
  }
  function watch(type, buffered) {
    const entries = [];
    const o = new PerformanceObserver(l => entries.push(...l.getEntries()));
    o.observe({ type, buffered });
    return () => { o.disconnect(); return entries.concat(o.takeRecords()); };
  }
  const sum = entries => entries.reduce((s, e) => s + e.value, 0);
  let motion;
  p.arm = async ms => {
    const ts = [await frame()];
    const shifts = watch('layout-shift', false);
    motion = { ts };
    requestAnimationFrame(function tick(t) {
      ts.push(t);
      if (!motion.start || t < motion.start + ms) return requestAnimationFrame(tick);
      const gaps = ts.slice(1).map((x, i) => Math.round((x - ts[i]) * 10) / 10);
      motion.finish({
        frames: ts.length, cls: sum(shifts().filter(e => e.startTime >= motion.start)),
        dropped: gaps.reduce((s, gap) => s + Math.max(0, Math.round(gap / (1000 / 60)) - 1), 0),
        worstMs: Math.max(...gaps),
      });
      motion = null;
    });
    p.motion = new Promise(resolve => { motion.finish = resolve; });
  };
  addEventListener('pointerdown', e => {
    if (!e.isTrusted) return;
    p.down = now();
    if (motion && !motion.start) {
      motion.start = p.down;
      motion.ts.splice(0, motion.ts.length - 1);
    }
  }, true);

  if (surface === 'page') {
    // The only site is testfront's plain login fixture. Keep it in place through automatic sign-in.
    addEventListener('submit', e => e.preventDefault(), true);
    p.opened = new Promise(resolve => {
      new MutationObserver((_, observer) => {
        if (!one('[data-ward-menu]')) return;
        resolve(now() - p.down);
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    });
    // CDP passes the closed root of this synthetic page's menu. Do not open or replace the shadow root.
    p.menuVisible = async root => {
      const start = p.down;
      const { shown } = await painted(() => {
        const btn = [...root.querySelectorAll('button')].find(b =>
          b.textContent.includes('Login Test') && b.textContent.includes(username));
        if (!btn || btn.disabled || !btn.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
        const r = btn.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        return r.width > 0 && r.height > 0 && btn.contains(root.elementFromPoint(x, y)) &&
          document.elementFromPoint(x, y) === root.host;
      });
      return shown - start;
    };
    addEventListener('input', () => {
      if (!p.fillMs && one('#u').value === username && one('#p').value === password) p.fillMs = now() - p.down;
    }, true);
    p.blank = () => !one('#u').value && !one('#p').value;
    p.empty = () => visible(one('#u')) && visible(one('#p')) && p.blank();
    p.filled = () => one('#u').value === username && one('#p').value === password;
    return;
  }

  const toolbar = surface === 'toolbar';
  p.list = (query = '') => {
    const search = one('#search');
    if (!visible(search) || search.disabled || search.readOnly || search.value !== query) return false;
    const { count, rows: expected } = expectations[query];
    const rows = all('.list .item');
    if (!count) return !rows.length && visible(one('.list .empty')) && one('.list .empty').textContent === 'Nothing matches.';
    const label = query ? count + (count === 1 ? ' match' : ' matches') : 'All items · ' + count;
    if (!all('.list .group').some(h => h.textContent === label && visible(h))) return false;
    const first = !query && toolbar ? [['Login Test', username], ...expected.slice(0, 3)] : expected;
    if (rows.length < first.length || !first.every(([name, user], i) => {
      const title = rows[i].querySelector('.info b'), sub = rows[i].querySelector('.info small');
      return visible(title) && visible(sub) && title.textContent === name && sub.textContent === user;
    })) return false;
    if (!query && toolbar) {
      const fill = all('button[title="Fill · Login Test"]').find(visible);
      return !!fill && !fill.disabled;
    }
    return true;
  };
  p.afterClick = async () => {
    const start = p.down;
    const { shown } = await painted(() => p.list());
    return shown - start;
  };
  if (!toolbar) return;
  const shifts = watch('layout-shift', true), frames = watch('long-animation-frame', true);
  p.ready = painted(() => p.list());
  p.open = async () => {
    const { list, shown } = await p.ready;
    const fcpMs = performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
    const long = frames().filter(e => e.duration > 50);
    return {
      origin: performance.timeOrigin, listMs: list, visibleMs: Math.max(shown, fcpMs), fcpMs,
      longFrames: long.length, longestMs: Math.max(0, ...long.map(e => e.duration)),
      cls: sum(shifts().filter(e => !e.hadRecentInput)), documentStart: p.documentStart, visible: p.list(),
      viewport: [innerWidth, innerHeight, devicePixelRatio],
    };
  };
  // Start each command at a new frame. Otherwise work left by the previous key changes where the next input
  // falls relative to vsync. Record the actual event phase to make that residual scheduling noise visible.
  p.armKey = async () => { p.key = null; p.frame = await frame(); };
  addEventListener('input', e => {
    if (!e.isTrusted || e.target !== one('#search')) return;
    const query = e.target.value, start = now(), index = ++p.typed;
    const phaseMs = start - p.frame;
    p.key = painted(() => p.list(query)).then(({ shown }) => ({ query, index, phaseMs, visibleMs: shown - start }));
  }, true);
}
