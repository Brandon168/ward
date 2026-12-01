// Runs before first paint (classic script in <head>) so the popup never flashes the wrong theme.
// Follows the system unless Settings > Appearance chose light or dark.
try {
  const t = localStorage.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  if (t === 'light') document.documentElement.dataset.theme = 'light';
} catch {}
// The toolbar popup (not a tab, nor a window Ward opens for a page: those have a #hash): a fixed two-pane size
// (popup.css :root.popup). Marked here, before the first paint, so the popup opens at its size.
try {
  if (!location.hash && chrome.extension?.getViews?.({ type: 'popup' }).includes(window)) document.documentElement.classList.add('popup');
} catch {}
