// Content script: carries page.js's passkey requests to background.js and the answers back into the page.
// This is only a transport boundary. background.js owns the authoritative
// WebAuthn validation; bridge.js copies a fixed passkey allowlist and never
// forwards arbitrary page message fields.
const idOf = (id) => typeof id === 'string' && id.length > 0 && id.length < 200;
const createFields = ['challenge', 'timeout', 'rp', 'user', 'pubKeyCredParams', 'excludeCredentials', 'extensions',
  'authenticatorSelection', 'attestation'];
const getFields = ['challenge', 'timeout', 'rpId', 'allowCredentials', 'extensions', 'userVerification'];
const options = (kind, source) => {
  if (!source || typeof source !== 'object' || !['create', 'get'].includes(kind)) return null;
  const fields = kind === 'create' ? createFields : getFields;
  const out = {};
  for (const key of fields) if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  // This cheap check lets malformed requests fall back immediately. The
  // background validator checks all nested descriptors and protocol rules.
  return typeof out.challenge === 'string' && out.challenge.length > 0 && out.challenge.length <= 16384 ? out : null;
};
const response = (m, id) => {
  if (!m || m.bwliteRes !== id) return null;
  const out = { bwliteRes: id };
  if (m.fallback === true) out.fallback = true;
  if (m.hold === true) out.hold = true; // passkey autofill (page.js conditional): Ward holds it
  if (m.device === true) out.device = true; // "Use device or security key" in Ward's menu
  if (m.error && typeof m.error.name === 'string' && typeof m.error.message === 'string')
    out.error = { name: m.error.name, message: m.error.message };
  if (m.result && typeof m.result === 'object') {
    const r = m.result, rr = r.response;
    if (typeof r.id === 'string' && typeof r.rawId === 'string' && r.type === 'public-key' && rr && typeof rr === 'object') {
      const names = rr.attestationObject
        ? ['clientDataJSON', 'attestationObject', 'authenticatorData', 'publicKey', 'publicKeyAlgorithm', 'transports']
        : ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle'];
      const clean = Object.fromEntries(names.filter((k) => rr[k] !== undefined).map((k) => [k, rr[k]]));
      const extensions = r.clientExtensionResults?.credProps && typeof r.clientExtensionResults.credProps === 'object'
        ? { credProps: { rk: r.clientExtensionResults.credProps.rk === true } } : {};
      out.result = { id: r.id, rawId: r.rawId, type: r.type, authenticatorAttachment: r.authenticatorAttachment,
        clientExtensionResults: extensions, response: clean };
    }
  }
  return out;
};
// wardHeld: the passkey autofill request Ward holds here; inpage.js (same world and frame) then asks for passkey rows
const send = (m, id) => {
  const r = response(m, id);
  if (!r) return;
  if (r.hold) globalThis.wardHeld = id;
  else if (globalThis.wardHeld === id) globalThis.wardHeld = null;
  postMessage(r, location.origin);
};

// Passkey requests come from the top frame only (page.js is registered there); other frames get just the paste report below.
if (window === top) {
  addEventListener('message', (e) => {
    if (e.source !== window || !e.data) return;
    const { bwliteReq: id, kind, wardCondEnd: gone } = e.data;
    if (idOf(gone)) { // the page aborted its passkey autofill request
      if (globalThis.wardHeld === gone) globalThis.wardHeld = null;
      try { chrome.runtime.sendMessage({ wardCondEnd: gone }).catch(() => {}); } catch {}
      return;
    }
    if (!idOf(id)) return;
    const o = options(kind, e.data.options);
    if (!o) return send({ bwliteRes: id, fallback: true }, id);
    const fallback = () => send({ bwliteRes: id, fallback: true }, id);
    try {
      chrome.runtime.sendMessage({ bwliteReq: id, kind, options: o, ...(e.data.conditional === true && kind === 'get' && { conditional: true }) }).then((r) => r && send(r, id), fallback);
    } catch { fallback(); } // "Extension context invalidated": Ward was reloaded or updated under this page
  });
  chrome.runtime.onMessage.addListener((m) => m?.bwliteRes && send(m, m.bwliteRes));
}
// A trusted paste into an input field, in any frame (secure forms often sit in an iframe), tells background.js, which may
// then put the next value on the clipboard (Settings > Copying: a login's password after its username, then its code).
// Not a textarea or rich text (chat, mail): a login goes in an input. The message carries nothing about the paste.
addEventListener('paste', (e) => {
  if (e.isTrusted && (e.composedPath?.()[0] || e.target)?.tagName === 'INPUT') try { chrome.runtime.sendMessage({ wardPaste: true }).catch(() => {}); } catch {} // Ward was reloaded under this page
}, true);
