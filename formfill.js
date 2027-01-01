// Fills checkout and address forms with a card or an identity (Ward). Injected on demand, only into the frames
// autofill.js chose, when you press Fill on a card or identity (popup, in-page menu, right-click menu), and into a frame
// where the in-page menu asks what kind of field was clicked; it is not loaded on every page.
// Fields are recognised by their autocomplete token first (the standard), then by name/id/placeholder/label text.
(() => {
  if (globalThis.wardFillForm) return;

  const AC = new Set(['cc-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type', 'honorific-prefix',
    'given-name', 'additional-name', 'family-name', 'name', 'organization', 'street-address', 'address-line1', 'address-line2',
    'address-line3', 'address-level2', 'address-level1', 'postal-code', 'country', 'country-name', 'email', 'tel', 'tel-national']);
  // Order matters: the first rule that matches wins (expiry month/year before plain expiry, middle name before name).
  const CARD_RULES = [
    ['cc-csc', /\b(cvc2?|cvv2?|cvn|csc|cid)\b|security.?code|card.?code|verification.?(code|number|value)|card.?verification/],
    ['cc-exp', /\bmm\s*[\/-]?\s*yy|month\s*\/\s*year/], // one field for both, e.g. placeholder "MM / YY"
    ['cc-exp-month', /(exp|expir|valid|card).{0,12}(month|\bmm\b)|\b(cc|card)[-_ ]?month\b|^mm$|^month$/],
    ['cc-exp-year', /(exp|expir|valid|card).{0,12}(year|\byy(yy)?\b)|\b(cc|card)[-_ ]?year\b|^yy(yy)?$|^year$/],
    ['cc-exp', /expir|\bexp\b|exp[-_ ]?date|valid.?(thru|until)|mm\s*\/\s*yy/],
    ['cc-name', /name.?on.?card|card.?holder|holder.?name|cc[-_ ]?name|nameoncard|card[-_ ]?name/],
    ['cc-number', /card.?(number|no\b|num)|cc[-_ ]?(number|num|no)\b|cardnumber|ccnumber|credit.?card|debit.?card|\bpan\b|acct.?num/],
    ['cc-type', /card.?(type|brand)|cc[-_ ]?type/],
  ];
  const IDENTITY_RULES = [
    ['email', /e-?mail/],
    ['tel', /phone|mobile|\btel\b|telephone|cell/],
    ['honorific-prefix', /\b(title|salutation|honorific|prefix)\b/],
    ['additional-name', /middle.?(name|initial)|\bmname\b/],
    ['given-name', /first.?name|\bfname\b|given.?name|forename/],
    ['family-name', /last.?name|\blname\b|surname|family.?name/],
    ['organization', /company|organi[sz]ation|business.?name|employer/],
    ['address-line2', /address.?(line)?.?2|\baddr2\b|apartment|\bapt\b|suite|\bunit\b|building|flat\b/],
    ['address-line3', /address.?(line)?.?3|\baddr3\b/],
    // zip, city, country and state before the plain address rule: "address[zip]", "billing-address-city"
    ['postal-code', /zip|postal|post.?code|postcode/],
    ['address-level2', /\bcity\b|town|locality|suburb/],
    ['country', /country|nation/],
    ['address-level1', /\bstate\b|province|region|county|prefecture/],
    ['address-line1', /address.?(line)?.?1|\baddr1\b|street|^address$|billing.?address$|shipping.?address$|\baddress\b/],
    ['name', /full.?name|your.?name|^name$|\bname\b/],
  ];

  // hints: { ac, type, text } -> a field kind, or null. Exported for tests.
  function classify({ ac = '', type = '', text = '' }, want) {
    const token = ac.toLowerCase().split(/\s+/).filter((t) => !/^(section-|shipping$|billing$|home$|work$|mobile$)/.test(t)).at(-1);
    if (token && AC.has(token)) return ok(token, want);
    if (/^(new-password|current-password|username|one-time-code)$/.test(token || '')) return null; // "off" falls through: sites set it to stop the browser's own autofill
    const t = text.toLowerCase();
    if (type === 'email') return ok('email', want);
    if (type === 'tel' && !/card|cc|cvc|cvv|zip|postal/.test(t)) return ok('tel', want);
    for (const [kind, re] of want === 'card' ? CARD_RULES : IDENTITY_RULES) if (re.test(t)) return kind;
    return null;
  }
  const ok = (kind, want) => ((want === 'card') === kind.startsWith('cc-') ? kind : null);
  globalThis.wardClassify = classify;
  globalThis.wardValueFor = (kind, d, el = {}) => valueFor(kind, d, { getAttribute: () => '', ...el });

  // A state <select> may list "TX" or "Texas": both spellings for a US state, as saved first.
  const US = 'AL Alabama,AK Alaska,AZ Arizona,AR Arkansas,CA California,CO Colorado,CT Connecticut,DE Delaware,DC District of Columbia,'
    + 'FL Florida,GA Georgia,HI Hawaii,ID Idaho,IL Illinois,IN Indiana,IA Iowa,KS Kansas,KY Kentucky,LA Louisiana,ME Maine,MD Maryland,'
    + 'MA Massachusetts,MI Michigan,MN Minnesota,MS Mississippi,MO Missouri,MT Montana,NE Nebraska,NV Nevada,NH New Hampshire,NJ New Jersey,'
    + 'NM New Mexico,NY New York,NC North Carolina,ND North Dakota,OH Ohio,OK Oklahoma,OR Oregon,PA Pennsylvania,PR Puerto Rico,'
    + 'RI Rhode Island,SC South Carolina,SD South Dakota,TN Tennessee,TX Texas,UT Utah,VT Vermont,VA Virginia,WA Washington,'
    + 'WV West Virginia,WI Wisconsin,WY Wyoming';
  const usState = (s) => {
    const t = String(s || '').trim().toLowerCase(), hit = t && US.split(',').find((e) => e.slice(0, 2).toLowerCase() === t || e.slice(3).toLowerCase() === t);
    return hit ? [s, hit.slice(0, 2), hit.slice(3)] : s;
  };
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  // What to put in a field of this kind; an array is a list of acceptable spellings (for <select>).
  function valueFor(kind, d, el) {
    const ph = `${el.placeholder || ''} ${el.getAttribute?.('aria-label') || ''}`.toLowerCase();
    const max = el.maxLength > 0 ? el.maxLength : 99;
    const m = parseInt(d.expMonth, 10), y = String(d.expYear || '');
    const y4 = y.length === 2 ? `20${y}` : y, y2 = y4.slice(-2);
    const mm = m ? String(m).padStart(2, '0') : '';
    switch (kind) {
      case 'cc-name': return d.cardholderName;
      case 'cc-number': return (d.number || '').replace(/\s+/g, '');
      case 'cc-csc': return d.code;
      case 'cc-type': return [d.brand, d.brand === 'Amex' ? 'American Express' : d.brand];
      case 'cc-exp-month': return mm && [mm, String(m), MONTHS[m - 1], MONTHS[m - 1]?.slice(0, 3), `${mm} - ${MONTHS[m - 1]}`];
      case 'cc-exp-year': return y4 && (max === 2 || (/\byy\b/.test(ph) && !/yyyy/.test(ph)) ? [y2, y4] : [y4, y2]);
      case 'cc-exp': return mm && y4 && (/yyyy/.test(ph) || max === 7 ? `${mm}/${y4}` : max === 4 ? `${mm}${y2}` : `${mm}/${y2}`);
      case 'honorific-prefix': return d.title;
      case 'given-name': return d.firstName;
      case 'additional-name': return d.middleName;
      case 'family-name': return d.lastName;
      case 'name': return [d.firstName, d.middleName, d.lastName].filter(Boolean).join(' ');
      case 'organization': return d.company;
      case 'address-line1': return d.address1;
      case 'address-line2': return d.address2;
      case 'address-line3': return d.address3;
      case 'street-address': return [d.address1, d.address2, d.address3].filter(Boolean).join(el.tagName === 'TEXTAREA' ? '\n' : ', ');
      case 'address-level2': return d.city;
      case 'address-level1': return usState(d.state);
      case 'postal-code': return d.postalCode;
      case 'country': case 'country-name': return d.country;
      case 'email': return d.email;
      case 'tel': case 'tel-national': return d.phone;
      default: return null;
    }
  }

  const shadowOf = (el) => el?.shadowRoot || (globalThis.HTMLElement && el instanceof HTMLElement && el.tagName.includes('-')
    ? chrome?.dom?.openOrClosedShadowRoot?.(el) || null : null);
  const deepFields = (root, out = [], depth = 0) => {
    if (depth > 12) return out;
    for (const el of root.querySelectorAll('*')) {
      if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) out.push(el);
      const s = shadowOf(el);
      if (s) deepFields(s, out, depth + 1);
    }
    return out;
  };
  const deepActive = () => {
    let a = document.activeElement, s, n = 0;
    while (n++ < 16 && (s = shadowOf(a))?.activeElement && s.activeElement !== a) a = s.activeElement;
    return a;
  };
  const deepClosest = (el, sel) => {
    for (let cur = el, n = 0; cur && n++ < 16; cur = cur.getRootNode?.()?.host) {
      const hit = cur.closest?.(sel);
      if (hit) return hit;
    }
    return null;
  };

  const labelText = (el) => [...(el.labels || [])].map((l) => l.textContent).join(' ')
    || el.closest?.('label')?.textContent
    || (el.getRootNode?.()?.getElementById?.(el.getAttribute('aria-labelledby') || '') || document.getElementById(el.getAttribute('aria-labelledby') || ''))?.textContent
    || floatingLabel(el);
  // A floating label that isn't tied to its field (<div><input><span>First name</span></div>): the short text of the
  // nearest wrapper around this field and no other.
  const floatingLabel = (el) => {
    let box = el;
    for (let i = 0; i < 3 && (box = box.parentElement); i++) {
      if (box.querySelectorAll('input:not([type=hidden]), select, textarea').length > 1) return '';
      const t = box.textContent.replace(el.textContent, '').replace(/\s+/g, ' ').trim(); // not a select's own options
      if (t) return t.length <= 60 ? t : '';
    }
    return '';
  };
  const hints = (el) => {
    const h = el.getRootNode?.()?.host, ownAc = el.getAttribute('autocomplete') || '';
    return {
      ac: ownAc && ownAc !== 'off' ? ownAc : h?.getAttribute?.('autocomplete') || ownAc,
      type: (el.type || '').toLowerCase(),
      text: [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.getAttribute('data-testid'), labelText(el),
        h?.getAttribute?.('name'), h?.id, h?.getAttribute?.('placeholder'), h?.getAttribute?.('label-text'), h?.getAttribute?.('aria-label'),
        el.tagName === 'SELECT' && el.options[0]?.value === '' && el.options[0].text] // a select's "State" placeholder option
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
    };
  };
  const usable = (el) => {
    if (el.disabled || el.readOnly || el.type === 'hidden') return false;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    // off the page's left or top edge: a honeypot, or a page collecting more than it shows (as in inpage.js)
    return r.width > 0 && r.height > 0 && r.right + scrollX > 0 && r.bottom + scrollY > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const SKIP = /^(submit|button|reset|checkbox|radio|file|image|range|color|search)$/;

  function setValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }
  function setSelect(el, wanted) {
    const want = (Array.isArray(wanted) ? wanted : [wanted]).filter(Boolean).map((w) => String(w).toLowerCase().trim());
    const opts = [...el.options];
    const norm = (s) => String(s || '').toLowerCase().trim();
    const hit = opts.find((o) => want.includes(norm(o.value)) || want.includes(norm(o.textContent)))
      || opts.find((o) => want.some((w) => w.length > 2 && norm(o.textContent).startsWith(w)));
    if (!hit) return false;
    el.value = hit.value;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  // --- reading forms (Ward): "Save from this page" and save offers after a checkout/address form is submitted ---
  const IDENTITY_KEY = { 'honorific-prefix': 'title', 'given-name': 'firstName', 'additional-name': 'middleName', 'family-name': 'lastName',
    organization: 'company', 'address-line1': 'address1', 'address-line2': 'address2', 'address-line3': 'address3', 'address-level2': 'city',
    'address-level1': 'state', 'postal-code': 'postalCode', country: 'country', 'country-name': 'country', email: 'email', tel: 'phone', 'tel-national': 'phone' };
  const monthOf = (v) => {
    const t = String(v || '').trim().toLowerCase();
    const n = parseInt(t, 10);
    if (n >= 1 && n <= 12) return String(n);
    const i = MONTHS.findIndex((m) => t.startsWith(m.slice(0, 3)));
    return i >= 0 ? String(i + 1) : '';
  };
  const yearOf = (v) => { const t = String(v || '').replace(/\D/g, ''); return t.length === 2 ? `20${t}` : t.length === 4 ? t : ''; };
  // A select's value, or its text when the value is an internal id; short codes (US, IL) are kept as codes.
  const selected = (el) => { const o = el.selectedOptions?.[0]; if (!o || !o.value) return ''; return o.value.length <= 3 || !/^\d+$/.test(o.value) ? o.value : o.textContent.trim(); };
  // typedOnly: only values the user entered (inpage.js records trusted input), so a page can't plant data to save.
  function readForm(want, typedOnly) {
    const typed = globalThis.bwliteTyped;
    const out = {};
    for (const el of deepFields(document)) {
      if (!usable(el) || SKIP.test(el.type || '')) continue;
      const kind = classify(hints(el), want);
      if (!kind || (el.type === 'password' && kind !== 'cc-csc')) continue;
      const raw = el.tagName === 'SELECT' ? selected(el) : String(el.value || '').trim();
      if (!raw || raw.length > 200) continue;
      if (typedOnly && typed?.get(el) !== el.value) continue;
      const set = (k, v) => v && !out[k] && (out[k] = v);
      if (want === 'card') {
        if (kind === 'cc-number') set('number', raw.replace(/[\s-]/g, ''));
        else if (kind === 'cc-name') set('cardholderName', raw);
        else if (kind === 'cc-csc') set('code', raw);
        else if (kind === 'cc-exp-month') set('expMonth', monthOf(raw));
        else if (kind === 'cc-exp-year') set('expYear', yearOf(raw));
        else if (kind === 'cc-exp') {
          const m = raw.replace(/\s+/g, '').match(/^(\d{1,2})[/-]?(\d{2}|\d{4})$/);
          if (m) set('expMonth', monthOf(m[1])), set('expYear', yearOf(m[2]));
        }
      } else if (kind === 'name') {
        const parts = raw.split(/\s+/);
        set('firstName', parts[0]);
        if (parts.length > 1) set('lastName', parts.slice(1).join(' '));
      } else if (kind === 'street-address') {
        const [l1, l2, l3] = raw.split(/\n|,\s*/);
        set('address1', l1), set('address2', l2), set('address3', l3);
      } else if (IDENTITY_KEY[kind]) set(IDENTITY_KEY[kind], raw);
    }
    if (want === 'card' && out.number && !/^\d{12,19}$/.test(out.number)) delete out.number;
    return out;
  }
  globalThis.wardReadForm = (want, typedOnly = false) => readForm(want, typedOnly);

  // Watching a frame where the user typed into a card/address field (background.js injects this on request from
  // inpage.js): typed values go to background.js as a per-tab draft, so card fields in a payment iframe and the
  // address in the page add up to one offer when the page's form is submitted.
  globalThis.wardWatch = () => {
    if (globalThis.wardOnSubmit) return;
    let timer;
    const draft = (submit) => {
      const card = readForm('card', true), identity = readForm('identity', true);
      if (!submit && !Object.keys(card).length && !Object.keys(identity).length) return;
      try { chrome.runtime.sendMessage({ wardDraft: { card, identity, submit: !!submit } }).catch(() => {}); } catch {} // Ward reloaded under the page
    };
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => draft(false), 400); };
    document.addEventListener('input', (e) => e.isTrusted && soon(), true);
    document.addEventListener('change', (e) => e.isTrusted && soon(), true);
    globalThis.wardOnSubmit = () => { clearTimeout(timer); draft(true); }; // called by inpage.js's submit capture
    soon();
  };

  // The focused field's kind for Ward's in-page menu (background.js asks after a click in a likely field): 'card',
  // 'identity' or null. Card first: "Name on card" is a card field, not the identity's name.
  globalThis.wardFieldKind = () => {
    const el = deepActive();
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || SKIP.test(el.type || '') || !usable(el)) return null;
    const h = hints(el);
    if (classify(h, 'card')) return 'card';
    return el.type !== 'password' && personal(el, h) ? 'identity' : null;
  };
  // "Name", "Title", "Region" also label profiles, files and servers: words like these count as about you only when the
  // site tags the field, or beside a field that is (email, phone, first/last name, street, city, ZIP).
  const SURE = /^(email|tel|given-name|family-name|street-address|address-line1|address-level2|postal-code)$/;
  const sure = (h) => { const k = classify(h, 'identity'); return SURE.test(k) || (k && (classify({ ac: h.ac }, 'identity') || /(full|your).?name/i.test(h.text))); };
  const personal = (el, h) => classify(h, 'identity') && (sure(h) || deepFields(deepClosest(el, 'form') || document)
    .some((f) => f !== el && f.type !== 'password' && !SKIP.test(f.type || '') && usable(f) && sure(hints(f))));

  // want: 'card' | 'identity'; d: the card or identity fields. Returns how many fields were filled.
  globalThis.wardFillForm = (want, d) => {
    if (!d || (want !== 'card' && want !== 'identity')) return 0;
    const root = deepClosest(deepActive(), 'form') || document;
    let n = 0;
    for (const el of deepFields(root)) {
      if (!usable(el) || SKIP.test(el.type || '')) continue;
      const kind = classify(hints(el), want);
      if (!kind || (el.type === 'password' && kind !== 'cc-csc')) continue; // never touch a login password
      const v = valueFor(kind, d, el);
      if (v == null || v === '' || (Array.isArray(v) && !v.some(Boolean))) continue;
      if (el.tagName === 'SELECT' ? setSelect(el, v) : (setValue(el, Array.isArray(v) ? v.find(Boolean) : v), true)) n++;
    }
    return n;
  };
})();
