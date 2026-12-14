// sign in after a fill (0.22.0); background.js injects it only after a fill asking for it (wardSignInStep).
if (globalThis.wardSignInStep && globalThis.wardPage) {
  const [fields, values, at] = globalThis.wardSignInStep, { visible, deepInputs, deepClosest } = globalThis.wardPage;
  globalThis.wardSignInStep = null;
  const SIGN_IN = /^\W*(log ?in|log ?on|sign ?in|sign ?on|continue|next|submit|verify|go|anmelden|weiter|connexion|se connecter|suivant|entrar|iniciar sesi[oó]n|siguiente|accedi|avanti)\W*$/i;
  const shown = (b) => b && !b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && b.getBoundingClientRect().width > 0 && getComputedStyle(b).visibility !== 'hidden';
  const label = (b) => (b.value && b.tagName === 'INPUT' ? b.value : b.textContent || b.getAttribute?.('aria-label') || '').trim();
  const submitter = (form, field) => {
    if (form) {
      const own = [...form.elements].filter((e) => (e.type === 'submit' || e.type === 'image') && shown(e));
      return own.find((x) => SIGN_IN.test(label(x))) || null;
    }
    // up the field's ancestors through every shadow root (8 elements at most); a button after the field only, compared
    // against the field's own ancestor in that button's tree
    const up = [];
    for (let n = field.parentNode || field.host; n && n.nodeType !== 9; n = n.parentNode || n.host) up.push(n);
    const after = (b) => { const r = b.getRootNode(), a = [field, ...up].find((n) => n !== r && n.getRootNode() === r); return a && a.compareDocumentPosition(b) & 4; };
    const pick = (el) => [...el.querySelectorAll('button, input[type=submit], [role=button]')].find((b) => shown(b) && SIGN_IN.test(label(b)) && after(b));
    let hit = null;
    for (let i = 0, n = 0; !hit && i < up.length && n < 8; i++) { if (up[i].nodeType === 1) n++; hit = pick(up[i]); }
    return hit || null;
  };
  const signIn = (fields, values, tries = 0) => {
    const [field] = fields, form = deepClosest(field, 'form');
    if (fields.some((f, i) => !f.isConnected || !f.value || f.value !== values[i])) return; // the page cleared or changed them: stop
    const scope = form ? [...form.elements] : deepInputs(document);
    if (scope.filter((i) => i.type === 'password' && visible(i)).length > 1) return; // sign-up or password change
    const empty = (i) => (i.type === 'radio' ? !scope.some((r) => (r === i || i.name && r.type === 'radio' && r.name === i.name) && r.checked)
      : i.type === 'checkbox' ? !i.checked : !i.value);
    if (scope.some((i) => !fields.includes(i) && (i.required || i.getAttribute?.('aria-required') === 'true') && i.type !== 'hidden' && visible(i) && empty(i))) return;
    const b = submitter(form, field);
    if (b) b.click();
    else if (tries < 4) setTimeout(() => signIn(fields, values, tries + 1), 250); // a button the page enables once it saw the input
  };
  setTimeout(() => signIn(fields, values), at + 100 - Date.now());
}
