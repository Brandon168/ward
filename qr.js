// Ward: reads a two-step setup QR code (otpauth://totp/…) off the page in front, only when the user asks (the Scan
// button by a login's one-time code field, or Scan QR code in the right-click menu). The visible tab is captured once
// (captureVisibleTab, allowed by activeTab after that click) and decoded here with the vendored jsQR (Apache-2.0,
// vendor/jsQR.js, loaded on first use). Nothing leaves the device and the screenshot is not kept.
import { totp } from './bw.js';

let loading;
const load = () => (globalThis.jsQR ? Promise.resolve() : (loading ||= new Promise((resolve, reject) =>
  document.head.append(Object.assign(document.createElement('script'), { src: 'vendor/jsQR.js', onload: resolve,
    onerror: () => { loading = null; reject(new Error('Ward could not load its QR reader; try again')); } })))));

// The QR code's text in RGBA pixels, or null when there is none.
export const decode = (rgba, width, height) => globalThis.jsQR(rgba, width, height)?.data ?? null;

// Accepts a TOTP setup link as Ward stores it (the otpauth:// URI keeps issuer, digits and period); says what to do
// with anything else.
export async function otpUri(text) {
  const t = String(text || '').trim();
  if (/^otpauth:\/\/hotp\//i.test(t)) throw new Error('That QR code is for counter-based codes (HOTP); Ward keeps time-based ones. Ask the site for an authenticator app (TOTP) code');
  if (/^otpauth-migration:/i.test(t)) throw new Error('That QR code moves accounts between authenticator apps; scan the site\'s own setup code instead');
  if (!/^otpauth:\/\/totp\//i.test(t)) throw new Error('That QR code is not a one-time code setup; scroll the site\'s setup code into view and try again');
  try { await totp(t); } catch { throw new Error('That setup code has no usable secret; type the site\'s text key instead'); }
  return t;
}

// Captures the visible tab of windowId and returns the otpauth:// URI in it. page: { tabId, url } of the page the form
// is for; another tab in front (or another site there) is never captured.
export async function scanTab(windowId, page = null) {
  const cant = 'Ward can\'t see this page; click Ward\'s toolbar icon on the setup page and scan from there';
  if (page) {
    const [t] = await chrome.tabs.query({ active: true, windowId }).catch(() => []), at = (u) => { try { return new URL(u).origin; } catch { return null; } };
    if (!t || (page.tabId != null && t.id !== page.tabId) || !at(t.url) || at(t.url) !== at(page.url)) throw new Error('Switch back to the setup page\'s tab and try again');
  }
  let shot;
  try { shot = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }); } catch { throw new Error(cant); }
  if (typeof shot !== 'string' || !shot.startsWith('data:image/png;base64,')) throw new Error(cant);
  const bin = atob(shot.slice(shot.indexOf(',') + 1));
  const img = await createImageBitmap(new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: 'image/png' }));
  const g = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true });
  try { g.drawImage(img, 0, 0); } finally { img.close(); }
  await load();
  const text = decode(g.getImageData(0, 0, g.canvas.width, g.canvas.height).data, g.canvas.width, g.canvas.height);
  if (!text) throw new Error('No QR code found; scroll the setup code into view and try again');
  return otpUri(text);
}
