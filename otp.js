// Ward: fills the one-time code on a site's two-step page after Ward filled one of its logins that has a TOTP secret
// (Settings > Autofill, "Fill the one-time code on the next page"). autofill.js (watchOtp) injects this file only into
// frames whose own URL matches that login, for two minutes after the fill: on the page it filled (a single-page app
// that swaps the form) and, after a navigation, on the next page of the same site. It looks for the code field
// (autocomplete=one-time-code, one short field labelled as a code, or 4 to 8 one-digit boxes), then asks background.js
// for the code, which checks the tab, the frame's site and the time again. No page script sees anything before that.
if (!globalThis.wardOtpWatch) {
  const HINT = /one.?time|otp|totp|2fa|mfa|two.?(factor|step)|second.?factor|verif|authenticat|passcode|security.?code|(^|[^a-z])code/i;
  const NOT = /cc-|card|cvv|cvc|csc|postal|zip|promo|coupon|gift|voucher|discount|referr|invite|search|captcha|phone|email|sms|text.?message/i;
  const shown = (i) => {
    if (i.disabled || i.readOnly || i.type === 'hidden') return false;
    const r = i.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    for (let el = i, n = 0; el && n++ < 24; el = el.parentElement || el.getRootNode?.()?.host) {
      if (el.nodeType !== 1) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
    }
    return true;
  };
  const inputs = (root, out = [], depth = 0) => {
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLInputElement) out.push(el);
      if (el.shadowRoot && depth < 12) inputs(el.shadowRoot, out, depth + 1);
    }
    return out;
  };
  const hints = (i) => [i.autocomplete, i.name, i.id, i.placeholder, i.getAttribute('aria-label'),
    ...[...(i.labels || [])].map((l) => l.textContent)].join(' ');
  // The code field(s), or null: never on a page that still shows a password field (the sign-in form itself)
  const find = () => {
    const all = inputs(document).filter(shown);
    if (all.some((i) => i.type === 'password')) return null;
    const boxes = all.filter((i) => /^(text|tel|number)$/.test(i.type));
    const ones = boxes.filter((i) => i.maxLength === 1 && !NOT.test(hints(i)));
    if (ones.length >= 4 && ones.length <= 8) return ones;
    const named = boxes.filter((i) => i.autocomplete === 'one-time-code' && !NOT.test(hints(i)));
    if (named.length === 1) return named;
    const coded = boxes.filter((i) => { const h = hints(i); return HINT.test(h) && !NOT.test(h) && (i.maxLength < 0 || (i.maxLength >= 4 && i.maxLength <= 12)); });
    return coded.length === 1 ? coded : null;
  };
  const set = (el, v) => {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let until = 0, timer = 0, asked = false, observer = null;
  const stop = () => { observer?.disconnect(); observer = null; clearTimeout(timer); until = 0; };
  const check = async () => {
    timer = 0;
    if (asked) return;
    if (Date.now() > until) return stop();
    const fields = find();
    if (!fields || fields.some((f) => f.value)) return; // not there yet, or the user is already typing it
    asked = true;
    stop();
    let code = null;
    try { code = (await chrome.runtime.sendMessage({ wardOtpCode: true }))?.code; } catch {}
    if (typeof code !== 'string' || !/^\d{4,10}$/.test(code) || !fields.every((f) => f.isConnected && !f.value)) return;
    if (fields.length === 1) set(fields[0], code);
    else if (fields.length === code.length) fields.forEach((f, n) => set(f, code[n]));
  };
  // ms: how long the fill's two minutes still run. A second fill restarts the watch.
  globalThis.wardOtpWatch = (ms) => {
    until = Date.now() + Math.min(Math.max(+ms || 0, 0), 120e3);
    asked = false;
    observer ||= new MutationObserver(() => (timer ||= setTimeout(check, 150)));
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    clearTimeout(timer);
    timer = setTimeout(check, 150);
    setTimeout(() => Date.now() >= until && stop(), until - Date.now() + 50);
  };
}
