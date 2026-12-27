// Extension popup only. There are no content-script message listeners.
(() => {
  if (top !== window || location.protocol !== 'safari-web-extension:') return;

  // Serialized into Safari's isolated world. Capture the actual element references
  // at popup open. A different document, URL, form or replacement input fails closed.
  function fields(url, nonce, data, mode) {
    if (top !== window || location.href !== url || location.protocol !== 'https:' || document.visibilityState === 'hidden') return false;
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const visible = el => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2 || rect.right <= 0 || rect.bottom <= 0) return false;
      for (let node = el; node; node = node.parentElement || node.getRootNode().host) {
        if (node.matches('[inert],[data-ward-ignore],[hidden]') || getComputedStyle(node).opacity === '0') return false;
      }
      return getComputedStyle(el).visibility === 'visible';
    };
    const usable = el => el && el.isConnected && !el.matches(':disabled') && !el.readOnly &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && /^(text|password|email|tel|number|url|textarea|select-one)$/.test(el.type) &&
      visible(el);
    const token = el => (el.autocomplete || '').toLowerCase().split(/\s+/).at(-1);
    const fingerprint = el => JSON.stringify([el.name,el.id,el.type,el.autocomplete,el.form?.action]);
    const password = el => el.type === 'password' && !['one-time-code','new-password'].includes(token(el));
    const username = el => el.tagName === 'INPUT' && el.type !== 'password' &&
      !['one-time-code','new-password','current-password'].includes(token(el)) &&
      (/^(username|email)$/.test(token(el)) || el.type === 'email' || /user|email|login/i.test(el.name+' '+el.id));
    if (!data) {
      const focus = usable(active) ? active : null;
      const root = focus?.form || focus?.getRootNode() || document;
      const inputs = [...root.querySelectorAll('input,textarea,select')].filter(usable);
      globalThis.wardSelection = {nonce, focus, inputs:inputs.map(el => [el, el.form, fingerprint(el)])};
      return {tokens:[...new Set(inputs.map(token))],username:inputs.some(username),password:inputs.some(password)};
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
      const passwords = candidates.filter(password);
      const users = candidates.filter(username);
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
      if (new Set(plan.map(([el]) => el.form)).size > 1 || new Set(plan.map(([el])=>token(el))).size !== plan.length) return false;
    } else return false;
    let count = 0;
    for (const [el,value] of plan) {
      if (!value || !valid(inputs.find(row => row[0] === el))) continue;
      let next = value;
      if (el.tagName === 'SELECT') {
        const norm = s => s.trim().toLowerCase().replace(/^0+(?=\d)/,'');
        const option = [...el.options].find(o => !o.disabled && [o.value,o.text].some(v => norm(v) === norm(value)));
        if (!option) continue;
        next = option.value;
      }
      const proto = el.tagName === 'INPUT' ? HTMLInputElement.prototype :
        el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,next);
      if (el.value !== next) continue;
      el.dispatchEvent(new Event('input',{bubbles:true}));
      el.dispatchEvent(new Event('change',{bubbles:true}));
      count++;
    }
    return count > 0;
  }

  let items = [], ticket, timer, selected;
  let generation = 0, unlocking = false, filling = false;
  const nonce = crypto.randomUUID();
  const active = async () => (await browser.tabs.query({active:true,currentWindow:true}))[0];
  const target = active().then(async tab => {
    if (!tab?.url?.startsWith('https://')) return null;
    const [frame] = await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:fields,args:[tab.url,nonce,null,null]});
    return frame?.result ? {...tab,fields:frame.result} : null;
  }).catch(() => null);
  async function checked() {
    const tab = await target, current = await active();
    if (!tab || current?.id !== tab.id || current.url !== tab.url) throw Error('Open Ward again on the HTTPS page to fill.');
    return tab;
  }
  function clear() {
    generation++;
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
      if (unlocking || ticket) throw Error('Unlock already requested.');
      unlocking = true;
      const start = generation;
      try {
        const result = await native(action,p.password ? {password:p.password} : {});
        if (start !== generation) throw Error('Unlock cancelled.');
        ticket = result.ticket;
        items = result.items;
        timer = setTimeout(expire,60000);
        return {};
      } finally { unlocking = false; }
    }
    if (action === 'list') return {locked:!ticket,items:items.map(i => ({...i})),canFill:true,fillOnly:true,site:(await target)?.url};
    const item = items.find(i => i.id === p.id);
    if (ticket && item && action === 'detail') { selected = item; return item; }
    if (ticket && item && action === 'fill' && navigator.userActivation.isActive && selected === item) {
      const mode = p.mode ?? 'form';
      if (filling) throw Error('Fill already requested.');
      filling = true;
      try {
        const {fields:targets} = await checked();
        // Split login pages get just the component they can use.
        const part = mode === 'form' && item.type === 1 && targets.username !== targets.password
          ? (targets.username ? 'username' : 'password') : mode;
        const data = await native('fill',{id:p.id,ticket,mode:part,tokens:targets.tokens});
        const tab = await checked();
        if (!ticket || selected !== item) throw Error('Unlock Ward again.');
        const [frame] = await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:fields,args:[tab.url,nonce,data,mode]});
        if (!frame?.result) throw Error('Select the field and reopen Ward.');
        clear();
        window.close();
        return {};
      } finally { filling = false; }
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
