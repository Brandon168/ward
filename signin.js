// sign in after a fill (0.22.0); background.js injects it only after a fill asking for it (wardSignInStep).
if (globalThis.wardSignInStep && globalThis.wardPage) {
  const [fields, values, at] = globalThis.wardSignInStep, { visible, deepInputs, deepClosest } = globalThis.wardPage;
  globalThis.wardSignInStep = null;
  const SIGN_IN = /^\W*(log ?in|log ?on|sign ?in|sign ?on|continue|next|submit|verify|go|anmelden|weiter|connexion|se connecter|suivant|entrar|iniciar sesi[oó]n|siguiente|accedi|avanti)\W*$/i;
  const shown = (b) => b && !b.disabled && b.getAttribute?.('aria-disabled') !== 'true' && b.getBoundingClientRect().width > 0 && getComputedStyle(b).visibility !== 'hidden';
  const NOT_SIGN_IN = /sign ?up|register|create|join|forgot|reset/i;
  const label = (b) => (b.value && b.tagName === 'INPUT' ? b.value : b.textContent || b.getAttribute?.('aria-label') || '').trim();
  const submitter = (form, field) => {
    if (form) {
      const own = [...form.elements].filter((e) => (e.type === 'submit' || e.type === 'image') && shown(e));
      const b = own.find((x) => SIGN_IN.test(label(x))) || (own.length === 1 ? own[0] : null);
      return b && !NOT_SIGN_IN.test(label(b)) ? b : null;
    }
    for (let el = field.getRootNode?.()?.host || field, n = 0; (el = el.parentElement || el.getRootNode?.()?.host) && n++ < 8;) {
      const hit = [...el.querySelectorAll('button, input[type=submit], [role=button]')].find((b) => shown(b) && SIGN_IN.test(label(b)));
      if (hit) return hit;
    }
    return null;
  };
  const signIn = (fields, values, tries = 0) => {
    const [field] = fields, form = deepClosest(field, 'form');
    if (fields.some((f, i) => !f.isConnected || f.value !== values[i])) return; // the page cleared or changed them: stop
    const scope = form ? [...form.elements] : deepInputs(document);
    if (scope.filter((i) => i.type === 'password' && visible(i)).length > 1) return; // sign-up or password change
    const empty = (i) => (i.type === 'checkbox' || i.type === 'radio' ? !i.checked : !i.value);
    if (scope.some((i) => !fields.includes(i) && (i.required || i.getAttribute?.('aria-required') === 'true') && i.type !== 'hidden' && visible(i) && empty(i))) return;
    const b = submitter(form, field);
    if (b) b.click();
    else if (tries < 4) setTimeout(() => signIn(fields, values, tries + 1), 250); // a button the page enables once it saw the input
  };
  setTimeout(() => signIn(fields, values), at + 100 - Date.now());
}
