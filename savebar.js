// the save bar, injected by background.js only to offer a save (bwliteBar).
if (globalThis.wardPage && !globalThis.wardSaveBar) {
  globalThis.wardSaveBar = 1;
  const { ask, THEME, fadeOut } = globalThis.wardPage;
  let bar, stop;
  const removeBar = () => { stop?.(); fadeOut(bar); bar = stop = null; };
  const button = (root, text, onclick) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', onclick);
    root.append(b);
    return b;
  };
  // Is this click on the bar the user saw? The checks menu.js and pill.js make: a real press, 400 ms after the bar appeared
  // or moved with the window, on a bar that is visible, uncovered (IntersectionObserver v2), where Ward put it and not
  // restyled. 'ok' saves, 'wait' ignores the press, 'no' leaves it to the review window.
  const styleHides = (cs) => cs.opacity !== '1' || cs.visibility !== 'visible' || cs.filter !== 'none' || cs.clipPath !== 'none'
    || cs.mixBlendMode !== 'normal' || (cs.mask && cs.mask !== 'none') || cs.transform !== 'none';
  const rectOf = (x) => { const r = x.getBoundingClientRect(); return `${r.left},${r.top},${r.width},${r.height}`; };
  function watchBar(host, root) {
    let visible = null, touched = false, rect, shownAt, watch;
    const placed = () => { rect = rectOf(host); shownAt = performance.now(); };
    const resized = (e) => e.isTrusted && placed();
    const guard = new MutationObserver(() => { touched = true; });
    guard.observe(host, { attributes: true });
    addEventListener('resize', resized);
    placed();
    try {
      watch = new IntersectionObserver((en) => { const e = en.at(-1); visible = 'isVisible' in e ? e.isVisible : null; }, { trackVisibility: true, delay: 100 });
      watch.observe(host);
    } catch {}
    stop = () => { guard.disconnect(); watch?.disconnect(); removeEventListener('resize', resized); };
    return (e, b) => {
      if (!e.isTrusted || performance.now() - shownAt < 400) return 'wait';
      if (visible === null && 'isVisible' in IntersectionObserverEntry.prototype) return 'wait';
      const page = getComputedStyle(document.documentElement);
      if (touched || visible === false || rectOf(host) !== rect || styleHides(getComputedStyle(host)) || page.opacity !== '1' || page.filter !== 'none') return 'no';
      // a key press (Enter or Space on a focused button) has no point; the focus inside the closed root is Ward's own
      return (e.detail === 0 ? root.activeElement === b : document.elementFromPoint(e.clientX, e.clientY) === host) ? 'ok' : 'no';
    };
  }
  const WHAT = { card: 'a card', address: 'an address', 'card and address': 'a card and an address', code: 'a two-step setup code' };
  // what 'new': a new login for site (user), which Save stores from here; anything else, and Review, opens Ward's window.
  const showSave = ({ bwliteBar: key, what, site, user }) => {
    removeBar();
    const host = bar = document.createElement('div');
    bar.dataset.wardSave = '';
    bar.style.cssText = 'all: initial; position: fixed; top: 12px; right: 12px; z-index: 2147483647;';
    const root = bar.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `${THEME}
      .box { --ok: #34c759; display: flex; align-items: center; gap: 12px; max-width: calc(100vw - 24px); padding: 8px 8px 8px 14px; }
      @media (prefers-color-scheme: light) { .box { --ok: #16a34a; } }
      .info { flex: 1; min-width: 0; max-width: 300px; }
      b, small { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      b { font-weight: 600; } small { color: var(--muted); font-size: 11.5px; }
      p { flex: 1; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      button { font: inherit; cursor: pointer; border-radius: 8px; white-space: nowrap; }
      .primary { padding: 6px 11px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
      .primary:hover:not(:disabled) { filter: brightness(1.08); }
      .primary:disabled { opacity: .45; cursor: default; }
      .primary.done { opacity: 1; border-color: var(--ok); background: none; color: var(--ok); }
      .link { padding: 6px 2px; border: 0; background: none; color: var(--muted); }
      .link:hover { color: var(--fg); }
      .quiet { width: 28px; height: 28px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 18px; line-height: 1; }
      .quiet:hover { background: var(--raised); color: var(--fg); }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }`;
    root.append(style);
    const box = document.createElement('div');
    box.className = 'box';
    const isNew = what === 'new' && typeof site === 'string';
    const message = document.createElement(isNew ? 'div' : 'p');
    message.setAttribute('role', 'status');
    if (isNew) {
      message.className = 'info';
      const line = (tag, text) => message.appendChild(Object.assign(document.createElement(tag), { textContent: text, title: text }));
      line('b', `Save this login for ${site}?`);
      line('small', user || '(no username)');
    } else message.textContent = `Ward found ${WHAT[what] || 'a login'} to save.`;
    box.append(message);
    const openReview = async () => {
      review.disabled = true;
      const result = await ask({ bwliteSaveOpen: key });
      if (bar !== host) return;
      if (result?.opened) removeBar();
      else review.disabled = false;
    };
    let genuine, expired;
    const save = isNew && button(box, 'Save', async (e) => {
      const verdict = genuine(e, save);
      if (verdict === 'wait') return;
      if (verdict === 'no') return openReview();
      save.disabled = review.disabled = true;
      save.textContent = 'Saving…';
      const result = await ask({ wardSaveNow: key });
      if (bar !== host) return; // dismissed, or a newer offer
      review.disabled = false;
      if (!result?.saved) {
        if (expired) return removeBar();
        save.disabled = false;
        message.replaceChildren('Ward could not save this login.');
        review.className = 'primary';
        return save.remove();
      }
      message.style.minWidth = `${message.offsetWidth}px`; // the bar keeps its size
      message.firstChild.textContent = message.firstChild.title = 'Saved in Ward';
      review.remove();
      save.textContent = 'Saved';
      save.className = 'primary done';
      setTimeout(() => bar === host && removeBar(), 1600);
    });
    if (save) save.className = 'primary';
    const review = button(box, isNew ? 'Review' : 'Review save', (e) => e.isTrusted && openReview());
    review.className = isNew ? 'link' : 'primary';
    const dismiss = button(box, '×', (e) => e.isTrusted && removeBar());
    dismiss.className = 'quiet';
    dismiss.title = 'Dismiss';
    root.append(box);
    document.documentElement.append(bar);
    if (!isNew) return;
    genuine = watchBar(host, root);
    setTimeout(() => { expired = true; if (bar === host && !save.disabled) removeBar(); }, 60e3); // background.js drops the offer then
  };
  chrome.runtime.onMessage.addListener((m) => {
    if (typeof m?.bwliteBar !== 'string' || !/^[0-9a-f-]{20,100}$/.test(m.bwliteBar) || window !== top) return;
    showSave(m);
  });
}
