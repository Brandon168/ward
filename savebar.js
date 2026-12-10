// the save bar, injected by background.js only to offer a save (bwliteBar).
if (globalThis.wardPage && !globalThis.wardSaveBar) {
  globalThis.wardSaveBar = 1;
  const { ask, THEME, fadeOut } = globalThis.wardPage;
  let bar;
  const removeBar = () => { fadeOut(bar); bar = null; };
  const button = (root, text, onclick) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', onclick);
    root.append(b);
    return b;
  };
  const showSave = (key, what) => {
    removeBar();
    bar = document.createElement('div');
    bar.dataset.wardSave = '';
    bar.style.cssText = 'all: initial; position: fixed; top: 12px; right: 12px; z-index: 2147483647;';
    const root = bar.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `${THEME}
      .box { display: flex; align-items: center; gap: 12px; max-width: calc(100vw - 24px); padding: 8px 8px 8px 14px; }
      p { flex: 1; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      button { font: inherit; cursor: pointer; border-radius: 8px; white-space: nowrap; }
      .primary { padding: 6px 11px; border: 1px solid var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
      .primary:hover:not(:disabled) { filter: brightness(1.08); }
      .primary:disabled { opacity: .45; cursor: default; }
      .quiet { width: 28px; height: 28px; padding: 0; border: 0; background: none; color: var(--muted); font-size: 18px; line-height: 1; }
      .quiet:hover { background: var(--raised); color: var(--fg); }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }`;
    root.append(style);
    const box = document.createElement('div');
    box.className = 'box';
    const message = document.createElement('p');
    message.textContent = `Ward found ${what === 'card' ? 'a card' : what === 'address' ? 'an address' : what === 'card and address' ? 'a card and an address' : what === 'code' ? 'a two-step setup code' : 'a login'} to save.`;
    box.append(message);
    const review = button(box, 'Review save', async (e) => {
      if (!e.isTrusted) return;
      review.disabled = true;
      const result = await ask({ bwliteSaveOpen: key });
      if (result?.opened) removeBar();
      else review.disabled = false;
    });
    review.className = 'primary';
    const dismiss = button(box, '×', (e) => e.isTrusted && removeBar());
    dismiss.className = 'quiet';
    dismiss.title = 'Dismiss';
    root.append(box);
    document.documentElement.append(bar);
  };
  chrome.runtime.onMessage.addListener((m) => {
    if (typeof m?.bwliteBar !== 'string' || !/^[0-9a-f-]{20,100}$/.test(m.bwliteBar) || window !== top) return;
    showSave(m.bwliteBar, m.what);
  });
}
