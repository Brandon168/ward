// Only the bundled top-level Apple application owns this channel. Web pages
// never receive a bridge, vault data or an event handler.
const waiting = new Map();
let serial = 0, epoch = 0, vault = [], context = {}, query = '', kind = 0, chosen, current, editing, closeNewMenu = null;
const NEW_TYPES = [[1, 'Login', 'key', 'var(--accent)'], [2, 'Secure Note', 'note', '#6b7280'], [3, 'Card', 'card', '#374151'], [4, 'Identity', 'person', '#0891b2']];
function receive(message) {
  if (message?.v !== 1) return;
  if (message.id === '' && message.result?.locked === true) return locked(!!message.result.signedOut);
  if (message.id === '' && message.result?.locked === false) return void refresh().catch(report);
  const call = waiting.get(message.id);
  if (!call) return;
  waiting.delete(message.id);
  clearTimeout(call.timer);
  if (message.error) call.reject(new Error(String(message.error)));
  else call.resolve(message.result);
}
window.wardReceive = receive;

function request(action, payload = {}) {
  const id = String(++serial), message = {v:1, id, action, payload};
  return new Promise((resolve, reject) => {
    const fail = () => receive({v:1, id, error:'Ward could not reach the vault. Try again.'});
    waiting.set(id, {resolve, reject, timer:setTimeout(fail, 60000)});
    try {
      const host = window.webkit?.messageHandlers?.ward;
      host.postMessage(message);
    } catch { fail(); }
  });
}
const theme = matchMedia('(prefers-color-scheme: light)');
const appearance = () => document.documentElement.dataset.theme = theme.matches ? 'light' : 'dark';
appearance();
theme.addEventListener('change', appearance);
const alertLine = () => h('p', {className:'err', role:'alert'});
const button = (label, fn, cls = '') => h('button', {type:'button', className:cls, onclick:e => run(e.currentTarget, fn)}, label);
function vaultField(tag, props) {
  const el = h(tag, {...props, autocomplete:'off', autocapitalize:'none'});
  el.spellcheck = false;
  el.setAttribute('autocorrect', 'off');
  return el;
}
const input = (type = 'text', value = '') => vaultField('input', {type, value});
const submit = label => h('button', {className:'primary block', type:'submit'}, label);
function form(fn, ...fields) {
  return h('form', {autocomplete:'off', onsubmit:e => {
    e.preventDefault();
    run(e.currentTarget.querySelector('[type=submit]'), fn);
  }}, ...fields, alertLine());
}
function report(error) {
  const line = app.querySelector('.err');
  if (!line) return;
  line.textContent = error.message;
  // Safari's half-height sheet can cut the page off above it.
  line.scrollIntoView({block:'nearest'});
}
async function run(control, fn) {
  if (control.disabled) return;
  control.disabled = true;
  try { await fn(control); } catch (e) { if (control.isConnected) report(e); }
  finally { control.disabled = false; }
}
function reset() {
  closeNewMenu?.(false);
  ++epoch;
  for (const call of waiting.values()) {
    clearTimeout(call.timer);
    call.reject(new Error('Vault locked.'));
  }
  waiting.clear();
  vault = [];
  context = {};
  query = '';
  kind = 0;
  chosen = current = editing = null;
  app.replaceChildren();
}
function locked(signedOut = false) {
  reset();
  // type=url silently blocks form submission in WKWebView when a bare host
  // like bw.example.org is typed. A text field with a URL keyboard accepts it
  // and Ward adds https:// before sending it to the server layer.
  const server = input('text'), email = input('email'), password = input('password');
  server.inputMode = 'url';
  server.placeholder = 'https://vault.example.com';
  password.required = true;
  const address = () => {
    const value = server.value.trim();
    return value && !value.includes('://') ? 'https://' + value : value;
  };
  const login = () => authenticate(signedOut ? 'login' : 'unlock', signedOut
    ? {server:address(), email:email.value.trim(), password:password.value} : {password:password.value});
  const touch = button('Unlock with Face ID or Touch ID', () => authenticate('unlock', {}), 'primary block');
  const go = submit(signedOut ? 'Log in' : 'Unlock');
  if (!signedOut) go.className = 'block';
  render(gate(signedOut ? 'Log in to Ward' : 'Unlock Ward', '',
    !signedOut && touch, form(login, signedOut && field('Server', server), signedOut && field('Email', email),
      field('Master password', password), go)));
}
function twoStep(result) {
  const ways = {'-1':'New device email', 0:'Authenticator', 1:'Email', 3:'YubiKey OTP'};
  const provider = h('select', {}, ...result.providers.map(n => h('option', {value:String(n)}, ways[n])));
  const code = input();
  code.required = true;
  code.autocomplete = 'one-time-code';
  const mode = () => code.inputMode = provider.value === '3' ? 'text' : 'numeric';
  provider.onchange = mode;
  mode();
  render(gate('Two-step login', '', form(() => authenticate('twoStep', {
    challenge:result.challenge, provider:Number(provider.value), code:code.value.trim()
  }), field('Method', provider), field('One-time code', code), submit('Log in'),
  button('Cancel', () => lock(true), 'link'))));
  code.focus();
}
async function authenticate(action, payload) {
  const generation = epoch;
  const result = await request(action, payload);
  if (epoch !== generation) return;
  if (!result?.challenge) return refresh();
  twoStep(result);
}
async function refresh(id) {
  const generation = ++epoch;
  const result = await request('list');
  if (epoch !== generation) return;
  if (result?.challenge) return twoStep(result);
  if (result?.locked !== false || result.signedOut) return locked(!!result?.signedOut);
  context = result;
  vault = result.items.map(i => ({...i, a:i.id}));
  chosen = vault.find(i => i.id === id);
  current = editing = null;
  showList();
}
function lock(signedOut = false) {
  locked(signedOut === true);
  request('lock').catch(report);
}
window.addEventListener('pagehide', () => { if (context.locked === false) reset(); });
window.addEventListener('pageshow', e => { if (e.persisted && !app.children.length) refresh().catch(report); });

const width = matchMedia('(min-width: 600px)');
const screen = () => bw.ward().screen(innerWidth, !!current, !!editing);
width.addEventListener('change', () => {
  if (context.locked === false && !editing) {
    if (screen() === 2) single();
    else showList();
  }
});
function openNewMenu(anchor) {
  if (closeNewMenu) return closeNewMenu(true);
  const back = h('div', {className:'menu-back', onclick:() => closeNewMenu?.(true)});
  const menu = h('div', {className:'newmenu'});
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'New item');
  const dismiss = (restoreFocus) => {
    if (closeNewMenu !== dismiss) return;
    closeNewMenu = null;
    removeEventListener('resize', place);
    back.remove();
    menu.remove();
    if (anchor.isConnected) {
      anchor.setAttribute('aria-expanded', 'false');
      if (restoreFocus) anchor.focus();
    }
  };
  const options = NEW_TYPES.map(([type, label, glyph, bg]) => {
    const opt = h('button', {type:'button', className:'item', onclick:() => { dismiss(false); edit({type}); }},
      h('span', {className:'av', style:'background:' + bg}, icon(glyph, 15)),
      h('span', {className:'info'}, h('b', {}, label)));
    opt.setAttribute('role', 'menuitem');
    return opt;
  });
  menu.append(...options);
  menu.addEventListener('keydown', e => {
    const at = options.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      options[(at + step + options.length) % options.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault(); options[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault(); options.at(-1).focus();
    } else if (e.key === 'Tab') {
      dismiss(true);
    }
  });
  function place() {
    const rect = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth || 196, mh = menu.offsetHeight || 192;
    const left = Math.max(12, Math.min(rect.right - mw, innerWidth - mw - 12));
    const top = rect.bottom + 6 + mh <= innerHeight - 12 ? rect.bottom + 6 : Math.max(12, rect.top - mh - 6);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }
  closeNewMenu = dismiss;
  anchor.setAttribute('aria-expanded', 'true');
  document.body.append(back, menu);
  place();
  addEventListener('resize', place);
  options[0].focus();
}
function showList() {
  closeNewMenu?.(false);
  const split = screen() === 3;
  const detail = split && h('div', {className:'detail'});
  const pane = split && h('div', {className:'pane'}, detail);
  const used = Object.create(null), ranks = new Map();
  for (const i of vault) { used[i.a + ':' + i.id] = i.used || 0; ranks.set(i.a, i.rank || 0); }
  const site = context.site;
  const here = site ? bw.suggestions(vault, site, () => null, a => ranks.get(a), used) : [];
  const recent = vault.filter(i => i.used && !here.includes(i)).sort((a,b) => b.used - a.used).slice(0,5);
  const groupsFor = project(vault, here, recent, i => {
    if (!searchText.has(i)) searchText.set(i, [i.name, i.username, ...(i.uris || [])].filter(Boolean).join(' ').toLowerCase());
    return searchText.get(i);
  }, site && new URL(site).host);
  const q = input('search', query);
  q.id = 'search';
  q.placeholder = q.ariaLabel = 'Search Ward';
  const kinds = h('nav', {className:'kinds', ariaLabel:'Item type'});
  const list = h('div', {className:'list'});
  const status = alertLine();
  const tool = (name, title, fn) => h('button', {title, ariaLabel:title, onclick:e => run(e.currentTarget, fn)}, icon(name, 17));
  const add = !context.fillOnly && tool('plus', 'New item', () => kind ? edit({type:kind}) : openNewMenu(add));
  const syncAdd = () => {
    if (!add) return;
    if (kind) { add.removeAttribute('aria-haspopup'); add.setAttribute('aria-expanded', 'false'); }
    else { add.setAttribute('aria-haspopup', 'menu'); add.setAttribute('aria-expanded', closeNewMenu ? 'true' : 'false'); }
  };
  const buttons = context.fillOnly ? [tool('lock', 'Lock vault', lock)] : [add,
    button('Send', () => request('openSend')),
    tool('sync', 'Sync now', async () => { await request('sync'); await refresh(chosen?.id); }),
    tool('lock', 'Lock vault', lock)];
  let rows = [], drawn, selected;
  function select(item, open) {
    chosen = item;
    selected?.classList.remove('sel');
    selected?.removeAttribute('aria-current');
    selected = rows.find(r => r.item === item)?.el;
    if (selected) {
      selected.classList.add('sel');
      selected.setAttribute('aria-current', 'true');
      selected.scrollIntoView({block:'nearest'});
    }
    if (!open) return;
    current = null;
    const target = ++epoch;
    if (detail) detail.replaceChildren();
    if (!item) return;
    request('detail', {id:item.id}).then(full => {
      if (target !== epoch || !list.isConnected || chosen !== item || full.id !== item.id) return;
      // Safari confirms selection with detail. Only the list summary may
      // reach the picker, even if a host returns extra fields in its reply.
      current = context.fillOnly ? item : full;
      if (screen() === 2) single();
      else detail.replaceChildren(...facts(current));
    }).catch(e => { if (target === epoch) report(e); });
  }
  function more() {
    const end = Math.min(rows.length, drawn + 24);
    while (drawn < end) {
      const row = rows[drawn++], i = row.item;
      if (row.group) list.append(h('div', {className:'group'}, row.group));
      const sub = i.username || i.uris?.[0] || '';
      row.el = h('button', {className:'item', onclick:() => select(i, true)}, avatar(i),
        h('span', {className:'info'}, h('b', {title:i.name}, i.name || '(no name)'), h('small', {title:sub}, sub)));
      list.append(row.el);
    }
  }
  function draw() {
    closeNewMenu?.(false);
    syncAdd();
    kinds.replaceChildren(...chips(kind, t => { kind = t; chosen = null; draw(); }));
    rows = [];
    drawn = 0;
    ++epoch;
    current = null;
    status.textContent = '';
    for (const [label, items] of groupsFor(kind, query.trim().toLowerCase())) {
      for (const [n, item] of items.entries()) rows.push({item, group:n === 0 ? label : ''});
    }
    list.replaceChildren();
    if (!rows.length) list.append(h('p', {className:'empty'}, query ? 'Nothing matches.' : 'No items yet.'));
    const keep = rows.findIndex(r => r.item === chosen);
    do { more(); } while (drawn <= keep);
    select(rows[Math.max(0, keep)]?.item, split);
  }
  list.onscroll = () => { if (list.scrollTop + list.clientHeight + 200 >= list.scrollHeight) more(); };
  q.oninput = () => { query = q.value; chosen = null; draw(); };
  q.onkeydown = e => {
    if (e.isComposing || !rows.length) return;
    if (e.key === 'Enter') select(chosen, true);
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const next = moveRow(rows.findIndex(r => r.item === chosen), rows, e.key);
    if (!next.el) more();
    select(next.item, split);
  };
  vaultLayout(pane, h('header', {}, icon('search'), q), buttons, kinds, list, status);
  draw();
  if (matchMedia('(pointer:fine)').matches) q.focus();
  performance.mark('ward:list');
}

function facts(i) {
  const actions = bw.ward().actions(typeOf(i), !!context.canFill, !!context.fillOnly);
  const cells = [];
  function value(label, text, key, secret = false) {
    if (!text && key !== 'totp') return;
    const val = h('div', {className:'val' + (secret ? ' mono' : '')}, secret ? '••••••••' : text);
    let visible = false;
    const eye = secret && text && button('Show', b => {
      visible = !visible;
      val.textContent = visible ? text : '••••••••';
      b.textContent = visible ? 'Hide' : 'Show';
    }, 'quiet');
    const copy = !context.fillOnly && key && button(icon('copy'), async b => {
      await request('copy', {id:i.id, field:key});
      b.classList.add('done');
    }, 'quiet');
    if (copy) copy.title = copy.ariaLabel = 'Copy ' + label.toLowerCase();
    cells.push(h('div', {className:'kv'}, h('div', {className:'info'}, h('small', {}, label), val),
      h('div', {className:'actions'}, eye, copy)));
  }
  value('Username', i.username, 'username');
  if (!context.fillOnly) {
    value('Password', i.password, 'password', true);
    if (i.hasTotp || i.totp) value('One-time code', '', 'totp', true);
  }
  for (const url of i.uris || []) value('Website', url);
  if (!context.fillOnly) {
    // Swift dictionaries arrive in random order. The editor's order is fixed.
    const data = i.card || i.identity || {};
    for (const key of i.card ? CARD_FIELDS : IDENTITY_FIELDS) value(caption(key), data[key], null, true);
    value('Notes', i.notes, 'notes', true);
  }
  const fill = mode => request('fill', {id:i.id, mode});
  return [detailHead(i,
    (actions & 2) && button('Edit', () => edit(i))), (actions & 1) &&
    h('div', {className:'inline wrap'}, button('Fill', () => fill('form'), 'primary'),
      (actions & 4) && button('Fill username', () => fill('username')), (actions & 8) && button('Fill password', () => fill('password'))),
    !context.fillOnly && i.type === 2 && i.notes && h('div', {className:'inline'}, button('Share with Send', () => request('openSend', {id:i.id}))),
    h('div', {className:'details card'}, ...cells), alertLine()].filter(Boolean);
}
function back() {
  if (editing) {
    editing = null;
    if (current && screen() === 2) return single();
  }
  current = null;
  showList();
}
function single() {
  closeNewMenu?.(false);
  render(h('div', {className:'bar'}, button('Back', back, 'link'), button('Lock', lock)), ...facts(current));
  app.querySelector('button').focus();
}
function caption(key) {
  return key[0].toUpperCase() + key.slice(1).replace(/[A-Z]/g, c => ' ' + c.toLowerCase());
}
function edit(i) {
  closeNewMenu?.(false);
  ++epoch;
  editing = i;
  const name = input('text', i.name), user = input('text', i.username), password = input('password', i.password);
  const notes = vaultField('textarea', {value:i.notes || '', rows:typeOf(i) === 2 ? 10 : 4}), totp = input('password', i.totp);
  name.required = true;
  const urls = (i.uris?.length ? i.uris : ['']).map(url => input('text', url));
  const fields = bw.ward().fields(typeOf(i));
  const login = fields === 1;
  const section = fields === 2 ? 'card' : fields === 4 ? 'identity' : null;
  const keys = fields === 2 ? CARD_FIELDS : fields === 4 ? IDENTITY_FIELDS : [];
  const extras = keys.map(key => {
    const masked = ['ssn','number','code','passportNumber','licenseNumber'].includes(key);
    return [key, input(masked ? 'password' : 'text', i[section]?.[key])];
  });
  const urlRows = h('div', {className:'urls'}, urls.map(u => field('Website',u)));
  const add = button('Add URL', () => {
    const url = input();
    urls.push(url);
    urlRows.append(field('Website',url));
    url.focus();
  }, 'link');
  const itemKind = KINDS.find(([k]) => k === typeOf(i))[2];
  render(h('div', {className:'bar'}, title(i.id ? 'Edit item' : 'New ' + itemKind), button('Lock', lock)),
    form(async () => {
      const item = {...i, name:name.value, notes:notes.value};
      if (section) item[section] = Object.fromEntries(extras.map(([key, control]) => [key,control.value]));
      if (login) {
        const entries = urls.map((u,n) => [u.value.trim(), i.m?.[n] ?? null]).filter(([url]) => url);
        Object.assign(item, {username:user.value, password:password.value, totp:totp.value,
          uris:entries.map(([url]) => url), m:entries.map(([,mode]) => mode)});
      }
      const result = await request('save', {item});
      query = ''; kind = 0;
      await refresh(result.id);
    }, field('Name', name), login && field('Username', user), login && field('Password', password),
    login && urlRows, login && add, login && field('One-time code secret', totp),
    extras.map(([key, control]) => field(caption(key),control)),
    field('Notes', notes), submit('Save'), button('Cancel', back, 'link')));
  name.focus();
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing) return;
  if (closeNewMenu) { e.preventDefault(); closeNewMenu(true); return; }
  if (app.querySelector('input[autocomplete="one-time-code"]')) lock(true);
  else if (editing || screen() === 2) back();
});
render(alertLine());
refresh().catch(report);
