// Extension popup only. There are no content-script message listeners.
(() => {
  if (top !== window || location.protocol !== 'safari-web-extension:') return;

  // Serialized into Safari's isolated world. Capture the actual element references
  // at popup open. A different document, URL, form or replacement input fails closed.
  function fields(url, nonce, data, mode) {
    if (top !== window || location.href !== url || location.protocol !== 'https:' || document.visibilityState === 'hidden') return false;
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const usable = el => el && el.isConnected && !el.disabled && !el.readOnly && !el.closest('[inert],[data-ward-ignore]') &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && /^(text|password|email|tel|number|url|textarea|select-one)$/.test(el.type) &&
      el.getClientRects().length && getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0';
    const token = el => (el.autocomplete || '').toLowerCase().split(/\s+/).at(-1);
    const fingerprint = el => JSON.stringify([el.name,el.id,el.type,el.autocomplete,el.form?.action]);
    if (!data) {
      const focus = usable(active) ? active : null;
      const root = focus?.form || focus?.getRootNode() || document;
      const inputs = [...root.querySelectorAll('input,textarea,select')].filter(usable);
      globalThis.wardSelection = {nonce, focus, inputs:inputs.map(el => [el, el.form, fingerprint(el)])};
      return {tokens:[...new Set(inputs.map(token))]};
    }
    const state = globalThis.wardSelection;
    if (!state || nonce !== state.nonce) return false;
    delete globalThis.wardSelection;
    const {focus,inputs} = state;
    if (focus && focus !== active) return false;
    const valid = ([el,form,sig]) => usable(el) && el.form === form && fingerprint(el) === sig && location.href === url;
    const candidates = inputs.filter(valid).map(row => row[0]);
    const plan = [];
    if (mode === 'username' || mode === 'password') {
      if (mode === 'username' && focus?.type === 'password') return false;
      if (!focus || focus.tagName !== 'INPUT' || !candidates.includes(focus) || data.kind !== 'login') return false;
      plan.push([focus,data[mode]]);
    } else if (mode === 'form' && data.kind === 'login') {
      const passwords = candidates.filter(el => el.type === 'password' && !['one-time-code','new-password'].includes(token(el)));
      const users = candidates.filter(el => el.tagName === 'INPUT' && el.type !== 'password' &&
        (/^(username|email)$/.test(token(el)) || el.type === 'email' || /user|email|login/i.test(el.name+' '+el.id)));
      if (passwords.length > 1 || users.length > 1 || (passwords.length && users.length && passwords[0].form !== users[0].form)) return false;
      if (users[0]?.value && users[0].value !== data.username) return false;
      if (users.length && !users[0].value) plan.push([users[0],data.username]);
      if (passwords.length) plan.push([passwords[0],data.password]);
    } else if (mode === 'form' && ['card','identity'].includes(data.kind)) {
      const d = data.fields;
      const values = data.kind === 'card' ? {
        'cc-name':d.cardholderName,'cc-number':d.number,'cc-csc':d.code,'cc-exp-month':d.expMonth,'cc-exp-year':d.expYear,
        'cc-exp':d.expMonth && d.expYear && d.expMonth.padStart(2,'0')+'/'+d.expYear.slice(-2)
      } : {
        name:[d.firstName,d.middleName,d.lastName].filter(Boolean).join(' '),'given-name':d.firstName,'family-name':d.lastName,
        'additional-name':d.middleName,organization:d.company,'address-line1':d.address1,'address-line2':d.address2,
        'address-line3':d.address3,'street-address':[d.address1,d.address2,d.address3].filter(Boolean).join('\n'),
        'address-level2':d.city,'address-level1':d.state,'postal-code':d.postalCode,country:d.country,
        'country-name':d.country,email:d.email,tel:d.phone
      };
      for (const el of candidates) {
        const key = token(el);
        if (Object.hasOwn(values,key) && values[key] && (el.type !== 'password' || key === 'cc-csc')) plan.push([el,values[key]]);
      }
      if (new Set(plan.map(([el]) => el.form)).size > 1) return false;
    } else return false;
    let count = 0;
    for (const [el,value] of plan) {
      if (!value || !valid(inputs.find(row => row[0] === el))) continue;
      const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype :
        el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);
      el.dispatchEvent(new Event('input',{bubbles:true}));
      el.dispatchEvent(new Event('change',{bubbles:true}));
      count++;
    }
    return count > 0;
  }

  let items = [], ticket, timer, selected;
  const nonce = crypto.randomUUID();
  const active = async () => (await browser.tabs.query({active:true,currentWindow:true}))[0];
  const target = active().then(async tab => {
    if (!tab?.url?.startsWith('https://')) return null;
    const [frame] = await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:fields,args:[tab.url,nonce,null,null]});
    return frame?.result ? {...tab,tokens:frame.result.tokens} : null;
  }).catch(() => null);
  async function checked() {
    const tab = await target, current = await active();
    if (!tab || current?.id !== tab.id || current.url !== tab.url) throw Error('Open Ward again on the HTTPS page to fill.');
    return tab;
  }
  function clear() {
    clearTimeout(timer);
    ticket = selected = null;
    items = [];
  }
  function expire() {
    clear();
    window.wardReceive({v:1,id:'',result:{locked:true}});
  }
  addEventListener('pagehide',clear);
  async function native(action,payload) {
    const tab = await checked();
    const response = await browser.runtime.sendNativeMessage('ward',{v:1,action,tab:tab.id,target:tab.url,...payload});
    if (!response || response.error) throw Error(response?.error || 'Open Ward and try again.');
    return response;
  }
  async function dispatch({action,payload:p}) {
    if (action === 'lock') { clear(); return native('lock',{}); }
    if (action === 'unlock') {
      clear();
      const result = await native(action,p.password ? {password:p.password} : {});
      ticket = result.ticket;
      items = result.items;
      timer = setTimeout(expire,60000);
      return {};
    }
    if (action === 'list') return {locked:!ticket,items:items.map(i => ({...i})),canFill:true,fillOnly:true,site:(await target)?.url};
    const item = items.find(i => i.id === p.id);
    if (ticket && item && action === 'detail') { selected = item; return item; }
    if (ticket && item && action === 'fill' && navigator.userActivation.isActive && selected === item) {
      const mode = p.mode ?? 'form';
      const data = await native('fill',{id:p.id,ticket,mode,tokens:(await checked()).tokens});
      const tab = await checked();
      if (!ticket || selected !== item) throw Error('Unlock Ward again.');
      const [frame] = await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:fields,args:[tab.url,nonce,data,mode]});
      if (!frame?.result) throw Error('Select the field and reopen Ward.');
      clear();
      window.close();
      return {};
    }
    throw Error('Open the Ward app for this action.');
  }
  const ward = {postMessage(message) {
    const reply = x => window.wardReceive({v:1,id:message.id,...x});
    dispatch(message).then(result => reply({result}),e => reply({error:e.message}));
  }};
  if (!window.webkit) window.webkit = {};
  if (!window.webkit.messageHandlers) window.webkit.messageHandlers = {};
  window.webkit.messageHandlers.ward = ward;
})();
