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
    const token = el => (el.autocomplete || '').toLowerCase().trim().split(/\s+/).filter(t => t !== 'webauthn').at(-1) || '';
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
  let sendUploading = false, expirePending = false;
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
    sendUploading = false;
    expirePending = false;
    closeSend();
    opener?.remove();
    clearTimeout(timer);
    ticket = selected = null;
    items = [];
  }
  function expire() {
    if (sendUploading) { expirePending = true; return; }
    clear();
    window.wardReceive({v:1,id:'',result:{locked:true}});
  }
  function lockTicketOnly() {
    clearTimeout(timer);
    ticket = selected = null;
    items = [];
    opener?.remove();
    expirePending = false;
  }
  addEventListener('pagehide',clear);
  async function native(action,payload) {
    const tab = await checked();
    const response = await browser.runtime.sendNativeMessage('ward',{v:1,action,tab:tab.id,target:tab.url,...payload});
    if (!response || response.error) throw Error(response?.error || 'Open Ward and try again.');
    return response;
  }
  // Send stays outside the shared bridge and page scripts.
  let panel, opener;
  function closeSend() {
    panel?.remove();
    panel = null;
    const app = document.getElementById('app');
    if (app) app.hidden = false;
  }
  function installSend() {
    const lock = document.querySelector('#app .bar button[title="Lock vault"]');
    if (!ticket || !lock || opener?.isConnected) return;
    opener = document.createElement('button');
    opener.textContent = 'Send';
    opener.onclick = () => {
      if (!ticket || !navigator.userActivation.isActive || panel || filling) return;
      document.getElementById('app').hidden = true;
      panel = document.createElement('main');
      document.body.append(panel);
      sendView(panel);
    };
    lock.before(opener);
  }
  addEventListener('DOMContentLoaded', () => {
    new MutationObserver(installSend).observe(document.getElementById('app'),{childList:true,subtree:true});
  });
  function sendView(root) {
    const start = generation;
    const current = () => panel === root && ticket && generation === start;
    let busy = false;
    const status = document.createElement('p');
    status.setAttribute('role','status');
    async function request(op, params = {}) {
      if (!current()) throw Error();
      const result = await native('send',{op,ticket,...params});
      if (!current()) throw Error();
      await checked();
      if (result.locked && current()) expire();
      if (!current()) throw Error();
      return result;
    }
    async function run(fn, keepMessage = false) {
      if (busy || !current() || !navigator.userActivation.isActive) return;
      busy = true;
      status.textContent = 'Working…';
      root.inert = true;
      try {
        await fn();
        if (!keepMessage) status.textContent = '';
      } catch (err) {
        if (err?.wardUserMessage) status.textContent = err.wardUserMessage;
        else status.textContent = 'Check your connection and server limits. Reopen Ward and refresh before retrying.';
      } finally {
        root.inert = busy = false;
      }
    }
    function button(label, fn, style = '') {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.className = style;
      b.onclick = () => run(fn);
      return b;
    }
    function view(title,back) {
      const h = document.createElement('h1');
      h.textContent = title;
      root.replaceChildren(button(back ? 'Back' : 'Done',back || closeSend,'link'),h,status);
      // Safari retains the scrolled editor offset when showing the new Send.
      window.scrollTo(0, 0);
    }
    async function list() {
      view('Send');
      const {items,notes} = await request('list');
      root.append(button('New Send',() => edit(),'primary'),button('Refresh',list));
      const group = title => {
        const h = document.createElement('h2');
        h.textContent = title;
        root.append(h);
        const rows = document.createElement('form');
        root.append(rows);
        return rows;
      };
      const sends = group(items.length ? 'Your Sends' : 'No Sends');
      for (const item of items) sends.append(button(item.name,() => detail(item)));
      if (notes.length) {
        const copies = group('Share a Secure Note copy');
        for (const note of notes) copies.append(button(note.name,async () => edit(await request('note',{id:note.id}))));
      }
    }
    function edit(note = {}) {
      view('New Send',list);
      const form = document.createElement('form');
      form.autocomplete = 'off';
      form.innerHTML = `
        <label>Name<input name="title" required></label>
        <label>Text<textarea name="message" rows="4"></textarea></label>
        <label class="check"><input type="checkbox" name="conceal" checked>Hide text until revealed</label>
        <label>Or choose a file<input type="file" name="attachment"></label>
        <small>Recipients see the name and content. This is a separate copy.</small>
        <label>Delete after (days)<input type="number" min="1" max="30" name="days" value="7" required></label>
        <label>View limit (0 for unlimited)<input type="number" min="0" name="views" value="0" required></label>
        <label class="check"><input type="checkbox" name="hideEmail">Hide my email</label>
        <label>Optional password<input type="password" autocomplete="new-password" name="pass"></label>
        <button class="primary">Create</button>`;
      const f = form.elements;
      f.title.value = note.name || '';
      f.message.value = note.text || '';
      function update() {
        const file = f.attachment.files[0];
        f.message.disabled = f.conceal.disabled = !!file;
        f.message.required = !file;
        f.attachment.disabled = !!f.message.value;
        if (file && !f.title.value) f.title.value = file.name;
        if (file && file.size === 0) status.textContent = 'Choose a non-empty file.';
        else if (status.textContent === 'Choose a non-empty file.') status.textContent = '';
      }
      update();
      f.message.oninput = f.attachment.onchange = update;
      form.onsubmit = e => {
        e.preventDefault();
        run(async () => {
          const draft = {name:f.title.value,text:f.message.value,days:f.days.valueAsNumber,limit:f.views.valueAsNumber,
            password:f.pass.value,hidden:f.conceal.checked,hideEmail:f.hideEmail.checked};
          const file = f.attachment.files[0];
          let created = null;
          let lockedAfterUpload = false;
          if (file) {
            if (file.size === 0) {
              const err = Error('empty');
              err.wardUserMessage = 'Choose a non-empty file.';
              throw err;
            }
            sendUploading = true;
            try {
              draft.transfer = crypto.randomUUID();
              draft.filename = file.name;
              draft.chunks = 0;
              const size = 256 * 1024;
              for (let pos = 0; pos < file.size; pos += size) {
                const bytes = await new Promise((resolve,reject) => {
                  const reader = new FileReader();
                  reader.onload = () => resolve(reader.result.split(',')[1]);
                  reader.onerror = reject;
                  reader.readAsDataURL(file.slice(pos,pos + size));
                });
                await request('chunk',{transfer:draft.transfer,index:draft.chunks++,bytes});
                status.textContent = 'Preparing file… ' + Math.min(100,Math.floor((pos+size)*100/file.size)) + '%';
              }
              const {items} = await request('create',draft);
              created = items[0];
              lockedAfterUpload = expirePending;
            } finally {
              sendUploading = false;
              if (expirePending) {
                if (created) lockTicketOnly();
                else expire();
              }
            }
          } else {
            const {items} = await request('create',draft);
            created = items[0];
          }
          detail(created,lockedAfterUpload);
        }, true);
      };
      root.append(form);
    }
    function detail(item, lockedAfterUpload = false) {
      if (lockedAfterUpload) {
        const h = document.createElement('h1');
        h.textContent = item.name;
        const done = document.createElement('button');
        done.type = 'button';
        done.className = 'link';
        done.textContent = 'Done';
        done.onclick = () => { clear(); window.wardReceive({v:1,id:'',result:{locked:true}}); };
        root.replaceChildren(done,h,status);
        status.textContent = 'Vault locked after upload. Reopen Ward to copy or manage Sends.';
      } else {
        view(item.name,list);
        status.textContent = '';
      }
      const content = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Content';
      content.append(summary,item.content);
      root.append(content,'Deletes ' + item.deletion + ' UTC · ' + item.accesses + ' views');
      const actions = document.createElement('form');
      root.append(actions);
      if (lockedAfterUpload) {
        actions.append(item.protected ? 'Share the password separately.' : 'Anyone with the link can open it.');
      } else if (!item.disabled) {
        const copy = button('Copy link',async () => {
          const text = request('check').then(() => new Blob([item.link],{type:'text/plain'}));
          await navigator.clipboard.write([new ClipboardItem({'text/plain':text})]);
          copy.textContent = 'Copied';
        },'primary');
        actions.append(item.protected ? 'Share the password separately.' : 'Anyone with the link can open it.',copy);
      } else actions.append('Disabled');
      if (!lockedAfterUpload) actions.append(button('Delete Send',() => {
        view('Stop sharing and delete this Send?',() => detail(item));
        root.append(button('Delete Send',async () => { await request('delete',{id:item.id}); await list(); }));
      }));
    }
    run(list);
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
