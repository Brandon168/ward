// Filling a tab, shared by the popup and background.js (shortcut). The work in the page is inpage.js's bwliteFill.
import { matches, baseDomain, siteUrl } from './bw.js';

// Fills every frame of the tab whose own URL matches the login, so a login form in an iframe is reached but a frame
// from another site never gets the password. code: TOTP to put on the clipboard from the page.
// claim: { origins, site } when the tab is a trusted app's sign-in card (bw.cardApps): its top frame, if its own origin is
// one of those, matches as the card's site and fills that card's form only.
// otpNext: Settings > Autofill "Fill the one-time code on the next page" (armOtp below, for a login with a TOTP).
// submit: sign in after the fill (Settings > Autofill, not on the sites listed there); inpage.js decides if the form allows it.
// Or a function of each frame's URL (a sign-in card's claimed site).
export async function fillTab(tabId, item, equiv, code = null, guard = async () => true, claim = null, otpNext = false, submit = false) {
  const all = { tabId, allFrames: true };
  if (!await guard()) return false;
  await chrome.scripting.executeScript({ target: all, files: ['inpage.js'] });
  if (!await guard()) return false;
  const claimed = claim && siteUrl(claim.site);
  const frames = (await chrome.scripting.executeScript({ target: all, func: () => [location.href, self.origin] }))
    .map((r) => ({ ...r, result: r.result?.[0], site: claimed && r.frameId === 0 && claim.origins.includes(r.result?.[1]) ? claim.site : null }))
    .filter((r) => /^https?:/.test(r.result) && matches(item, r.site ? claimed : r.result, equiv));
  const res = await Promise.all(frames.map(async ({ frameId, result: href, documentId: frameDocumentId, site }) => {
    // Lock/revocation and navigation can happen during TOTP generation or
    // while another frame is being injected. Check immediately before each
    // credential handoff as well as inside the page.
    if (!await guard()) return [];
    return chrome.scripting.executeScript({
      target: frameDocumentId ? { tabId, documentIds: [frameDocumentId] } : { tabId, frameIds: [frameId] },
      args: [href, item.username, item.password, code, site, (typeof submit === 'function' ? submit(site ? claimed : href) === true : submit === true) && !item.reprompt],
      func: (expected, u, p, c, s, go) => location.href === expected && bwliteFill(u, p, c, s, go), // the frame may have navigated meanwhile
    }).catch(() => []); // a frame that went away must not hide the fill that worked in another
  }));
  const ok = res.some(([r]) => r?.result);
  if (ok && otpNext && item.totp && !claim && await guard()) await armOtp(tabId, item, equiv);
  return ok;
}

// Right-click > Fill username here / Fill password here: one value into the field that was clicked (a right-click focuses
// it), whatever loginFields makes of the page. Only that frame, and only while its own URL matches the login. masked: a
// password its owner may not see goes only into a password field.
export async function fillHere(tabId, frameId, item, equiv, value, guard, masked = false) {
  if (!await guard()) return false;
  const target = { tabId, frameIds: [frameId || 0] };
  await chrome.scripting.executeScript({ target, files: ['inpage.js'] });
  const [f] = await chrome.scripting.executeScript({ target, func: () => location.href });
  if (!/^https?:/.test(f?.result) || !matches(item, f.result, equiv) || !await guard()) return false;
  const [r] = await chrome.scripting.executeScript({
    target: f.documentId ? { tabId, documentIds: [f.documentId] } : target, args: [f.result, value, masked],
    func: (expected, v, m) => {
      const i = wardPage.deepActive();
      if (location.href !== expected || !(i instanceof HTMLInputElement) || i.disabled || i.readOnly
        || !(m ? /^password$/ : /^(text|email|tel|password|search|url|number)$/).test(i.type)) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, v);
      i.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      i.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
  });
  return r?.result === true;
}

// Ward: the one-time code on the site's two-step page. A fill of a login with a TOTP leaves a record for its tab
// (session otpNext:<tabId>, two minutes); otp.js watches the login's own frames for the code field, here at once (a
// page that swaps its form) and again from background.js after each page load in that tab. background.js hands the
// code over (wardOtpCode) only to a frame of that tab whose URL matches the login, within those two minutes.
export const OTP_NEXT_MS = 120e3;
export async function armOtp(tabId, item, equiv) {
  const at = Date.now();
  await chrome.storage.session.set({ [`otpNext:${tabId}`]: { a: item.a, id: item.id, at } });
  await watchOtp(tabId, item, equiv, at);
}
export async function watchOtp(tabId, item, equiv, at) {
  const frames = (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => location.href }).catch(() => []))
    .filter((r) => /^https?:/.test(r.result) && matches(item, r.result, equiv));
  await Promise.all(frames.map(async ({ frameId, documentId, result: href }) => {
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] };
    await chrome.scripting.executeScript({ target, files: ['otp.js'] });
    await chrome.scripting.executeScript({ target, args: [href, at + OTP_NEXT_MS - Date.now()],
      func: (expected, ms) => location.href === expected && globalThis.wardOtpWatch(ms) });
  }).map((p) => p.catch(() => {})));
}

// --- cards and identities (Ward) ---------------------------------------------------------------------------
// Card fields often sit in a payment provider's iframe. A card may fill frames of the page's own site and of these
// providers only; an identity only the page's own site. The top page must be https.
const PAYMENT_DOMAINS = ['stripe.com', 'stripecdn.com', 'braintreegateway.com', 'braintree-api.com', 'adyen.com', 'adyenpayments.com',
  'checkout.com', 'paypal.com', 'squareup.com', 'squarecdn.com', 'shopifycs.com', 'recurly.com', 'chargebee.com', 'authorize.net',
  'worldpay.com', 'globalpay.com', 'cybersource.com', 'spreedly.com', 'bluesnap.com', 'paddle.com', 'mollie.com', 'vgs.io',
  'verygoodvault.com', 'basistheory.com', 'clover.com', 'helcim.com'];
export const PAYMENT_HOSTS = new RegExp(`(^|\\.)(${PAYMENT_DOMAINS.join('|').replace(/\./g, '\\.')})$`, 'i');
// The same hosts as match patterns, for right-click menu entries shown only inside a payment provider's frame.
export const PAYMENT_PATTERNS = PAYMENT_DOMAINS.map((d) => `https://*.${d}/*`);

export function formFrameAllowed(kind, topUrl, frameUrl) {
  let top, f;
  try { top = new URL(topUrl); f = new URL(frameUrl); } catch { return false; }
  if (top.protocol !== 'https:' || f.protocol !== 'https:') return false;
  if (baseDomain(f.hostname) === baseDomain(top.hostname)) return true;
  return kind === 'card' && PAYMENT_HOSTS.test(f.hostname);
}

// item: a decrypted card (type 3) or identity (type 4). Returns the number of fields filled across frames.
export async function fillFormTab(tabId, item, guard = async () => true) {
  const kind = item.type === 3 ? 'card' : item.type === 4 ? 'identity' : null;
  const data = kind === 'card' ? item.card : item.identity;
  if (!kind || !data) return 0;
  if (!await guard()) return 0;
  const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => location.href });
  const top = frames.find((r) => r.frameId === 0)?.result;
  if (!top || !/^https:/.test(top)) throw new Error('Cards and identities fill only on https pages');
  const chosen = frames.filter((r) => formFrameAllowed(kind, top, r.result));
  const res = await Promise.all(chosen.map(async ({ frameId, result: href, documentId }) => {
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] };
    if (!await guard()) return 0;
    try {
      await chrome.scripting.executeScript({ target, files: ['formfill.js'] });
      if (!await guard()) return 0;
      const [r] = await chrome.scripting.executeScript({
        target, args: [href, kind, data],
        func: (expected, k, d) => (location.href === expected ? wardFillForm(k, d) : 0), // the frame may have navigated meanwhile
      });
      return r?.result || 0;
    } catch { return 0; } // a frame that went away must not hide the fill that worked in another
  }));
  return res.reduce((a, b) => a + b, 0);
}
