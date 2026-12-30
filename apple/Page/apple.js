// Only the bundled top-level Apple application owns this channel. Web pages
// never receive a bridge, vault data or an event handler.
const waiting = new Map();
let serial = 0, epoch = 0, vault = [], archived = [], context = {}, query = '', kind = 0, chosen, current, editing, closeNewMenu = null, onLayout = null, hostWidth = 0;
function reconcileLayout() {
  if (context.locked !== false || editing) return false;
  const mode = screen();
  const isSplit = !!app.querySelector('.split');
  const isSingle = !!app.querySelector('.back-btn');
  if (mode === 3 && !isSplit) { viewInstant = true; showList(current); return true; }
  if (mode === 2 && !isSingle) { viewInstant = true; single(false); return true; }
  if (mode === 1 && (isSplit || isSingle)) { viewInstant = true; showList(); return true; }
  return false;
}
window.wardLayout = (m) => {
  if (Number(m?.width) > 0) hostWidth = Number(m.width);
  if (reconcileLayout()) return;
  onLayout?.();
};
const NEW_TYPES = [[1, 'Login', 'key', 'var(--accent)'], [2, 'Secure Note', 'note', '#6b7280'], [3, 'Card', 'card', '#374151'], [4, 'Identity', 'person', '#0891b2']];
const CHIP_KINDS = [[0, 'All'], [1, 'Logins'], [2, 'Notes'], [3, 'Cards'], [4, 'IDs']];
const totpTimers = new Set();
function clearTotpTimers() {
  for (const id of totpTimers) clearInterval(id);
  totpTimers.clear();
}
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
// Instant clear for lock/pagehide: never animate locking so secrets never linger.
function reset() {
  closeNewMenu?.(false);
  clearTotpTimers();
  ++epoch;
  for (const call of waiting.values()) {
    clearTimeout(call.timer);
    call.reject(new Error('Vault locked.'));
  }
  waiting.clear();
  vault = archived = [];
  context = {};
  query = '';
  kind = 0;
  chosen = current = editing = null;
  viewSlide = 0;
  viewInstant = true;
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
  viewInstant = true;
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
  const all = result.items.map(i => ({...i, a:i.id}));
  vault = all.filter(i => !i.archivedDate); // every list, match and suggestion reads this
  archived = all.filter(i => i.archivedDate); // only the Archived chip
  chosen = all.find(i => i.id === id);
  current = editing = null;
  viewInstant = true;
  showList();
}
function lock(signedOut = false) {
  locked(signedOut === true);
  request('lock').catch(report);
}
window.addEventListener('pagehide', () => { if (context.locked === false) reset(); });
window.addEventListener('pageshow', e => { if (e.persisted && !app.children.length) refresh().catch(report); });

const width = matchMedia('(min-width: 600px)');
const screen = () => screenOf(hostWidth || innerWidth, !!current, !!editing);
const onResize = () => { hostWidth = 0; reconcileLayout(); };
addEventListener('resize', onResize);
width.addEventListener('change', onResize);
function tool(name, label, fn) {
  return h('button', {type:'button', title:label, ariaLabel:label, onclick:e => run(e.currentTarget, fn)}, icon(name, 17));
}
function confirmCopy(b) {
  request('haptic', {style:'light'}).catch(() => {});
  clearTimeout(b._t);
  b.classList.add('done');
  b.replaceChildren(icon('check'));
  b._t = setTimeout(() => {
    if (!b.isConnected) return;
    b.classList.remove('done');
    b.replaceChildren(icon('copy'));
  }, 1200);
}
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
    const rail = document.documentElement.dataset.duoRail || '';
    const railW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--duo-rail')) || 0;
    let left, top;
    if (rail === 'right') {
      left = Math.max(12, Math.min(rect.left, innerWidth - railW) - mw - 8);
      top = Math.max(12, Math.min(rect.top, innerHeight - mh - 12));
    } else if (rail === 'left') {
      left = Math.min(innerWidth - mw - 12, Math.max(rect.right, railW) + 8);
      top = Math.max(12, Math.min(rect.top, innerHeight - mh - 12));
    } else {
      left = Math.max(12, Math.min(rect.right - mw, innerWidth - mw - 12));
      top = rect.bottom + 6 + mh <= innerHeight - 12 ? rect.bottom + 6 : Math.max(12, rect.top - mh - 6);
    }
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
function showList(initialDetail = null) {
  closeNewMenu?.(false);
  clearTotpTimers();
  const split = screen() === 3;
  const detail = split && h('div', {className:'detail'});
  const pane = split && h('div', {className:'pane'}, detail);
  const used = Object.create(null), ranks = new Map();
  for (const i of vault) { used[i.a + ':' + i.id] = i.used || 0; ranks.set(i.a, i.rank || 0); }
  const site = context.site;
  const here = site ? bw.suggestions(vault, site, () => null, a => ranks.get(a), used) : [];
  const recent = vault.filter(i => i.used && !here.includes(i)).sort((a,b) => b.used - a.used).slice(0,5);
  const textOf = i => {
    if (!searchText.has(i)) searchText.set(i, [i.name, i.username, ...(i.uris || [])].filter(Boolean).join(' ').toLowerCase());
    return searchText.get(i);
  };
  const groupsFor = project(vault, here, recent, textOf, site && new URL(site).host);
  const q = input('search', query);
  q.id = 'search';
  q.placeholder = q.ariaLabel = 'Search Ward';
  const kinds = h('nav', {className:'kinds', ariaLabel:'Item type'});
  // An older app can't archive (context.archive), and Safari's picker is for filling.
  if (kind === ARCHIVED && !(context.archive && !context.fillOnly)) kind = 0;
  const chipBtns = [...CHIP_KINDS, ...(context.archive && !context.fillOnly ? [[ARCHIVED, 'Archived']] : [])].map(([t, label]) => {
    const b = h('button', {
      type:'button', className:t === kind ? 'on' : '', ariaPressed:String(t === kind),
      onclick:() => {
        if (kind === t) return;
        kind = t;
        chosen = null;
        updateChips(true);
        draw(false);
      }
    }, label);
    b.dataset.kind = String(t);
    return b;
  });
  kinds.append(...chipBtns);
  const updateChips = (animate) => {
    let active = chipBtns[0];
    for (const b of chipBtns) {
      const on = Number(b.dataset.kind) === kind;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      if (on) active = b;
    }
    glidePill(kinds, active, animate);
  };
  const list = h('div', {className:'list'});
  const status = alertLine();
  const add = !context.fillOnly && tool('plus', 'New item', () => kind && kind !== ARCHIVED ? edit({type:kind}) : openNewMenu(add));
  const syncAdd = () => {
    if (!add) return;
    if (kind && kind !== ARCHIVED) { add.removeAttribute('aria-haspopup'); add.setAttribute('aria-expanded', 'false'); }
    else { add.setAttribute('aria-haspopup', 'menu'); add.setAttribute('aria-expanded', closeNewMenu ? 'true' : 'false'); }
  };
  const syncBtn = tool('sync', 'Sync now', async b => {
    b.classList.add('spinning');
    try { await request('sync'); await refresh(chosen?.id); }
    finally { b.classList.remove('spinning'); }
  });
  const buttons = context.fillOnly ? [tool('lock', 'Lock vault', lock)] : [add,
    tool('send', 'Send', () => request('openSend')),
    syncBtn,
    tool('lock', 'Lock vault', lock)];
  let rows = [], drawn, selected;
  function select(item, open, fromTyping = false) {
    chosen = item;
    selected?.classList.remove('sel');
    selected?.removeAttribute('aria-current');
    selected = split ? rows.find(r => r.item === item)?.el : null;
    if (selected) {
      selected.classList.add('sel');
      selected.setAttribute('aria-current', 'true');
      selected.scrollIntoView({block:'nearest'});
    }
    if (!open) return;
    current = null;
    const target = ++epoch;
    if (!item) {
      clearTotpTimers();
      if (detail) detail.replaceChildren();
      return;
    }
    request('detail', {id:item.id}).then(full => {
      if (target !== epoch || !list.isConnected || chosen !== item || full.id !== item.id) return;
      // Safari confirms selection with detail. Only the list summary may
      // reach the picker, even if a host returns extra fields in its reply.
      current = context.fillOnly ? item : full;
      if (screen() === 2) single(true);
      else if (!detail) { viewInstant = true; showList(current); }
      else {
        clearTotpTimers();
        const had = !!detail.firstChild;
        detail.replaceChildren(...facts(current));
        if (had && !fromTyping) fadeEl(detail, 140);
      }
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
  function draw(fromTyping = false) {
    closeNewMenu?.(false);
    syncAdd();
    rows = [];
    drawn = 0;
    ++epoch;
    current = null;
    status.textContent = '';
    const trimmed = query.trim();
    let groups;
    if (kind === ARCHIVED) {
      const hits = archived.filter(i => textOf(i).includes(trimmed.toLowerCase()));
      groups = [[trimmed ? `${hits.length} match${hits.length === 1 ? '' : 'es'}` : `Archived · ${hits.length}`, hits]];
    } else groups = groupsFor(kind, trimmed.toLowerCase());
    for (const [label, items] of groups) {
      for (const [n, item] of items.entries()) rows.push({item, group:n === 0 ? label : ''});
    }
    list.replaceChildren();
    if (!rows.length) {
      const clearBtn = (trimmed || kind) && h('button', {
        type:'button',
        onclick:() => {
          query = '';
          q.value = '';
          if (!trimmed && kind) { kind = 0; updateChips(true); }
          draw(false);
          if (matchMedia('(pointer:fine)').matches) q.focus();
        }
      }, trimmed ? 'Clear search' : 'Show all');
      const newBtn = !context.fillOnly && kind !== ARCHIVED && h('button', {
        type:'button', className:'primary',
        onclick:() => edit({type:1, name:trimmed})
      }, 'New login');
      const msg = trimmed ? `No items match "${trimmed}".` : kind === ARCHIVED ? 'Nothing archived.' : kind ? 'No items in this category.' : 'No items yet.';
      list.append(h('div', {className:'empty-state'}, h('p', {className:'empty'}, msg),
        (clearBtn || newBtn) && h('div', {className:'inline'}, clearBtn, newBtn)));
    }
    const keep = rows.findIndex(r => r.item === chosen);
    do { more(); } while (drawn <= keep);
    // Highlight and auto-open the selected item ONLY in split view (>= 600px).
    if (split) {
      const target = rows[Math.max(0, keep)]?.item;
      if (initialDetail && target && target.id === initialDetail.id) {
        select(target, false, fromTyping);
        current = initialDetail;
        detail.replaceChildren(...facts(current));
        initialDetail = null;
      } else {
        initialDetail = null;
        select(target, true, fromTyping);
      }
    } else { chosen = rows[Math.max(0, keep)]?.item || null; selected = null; }
  }
  list.onscroll = () => { if (list.scrollTop + list.clientHeight + 200 >= list.scrollHeight) more(); };
  q.oninput = () => { query = q.value; chosen = null; draw(true); };
  q.onkeydown = e => {
    if (e.isComposing || !rows.length) return;
    if (e.key === 'Enter') select(chosen || rows[0]?.item, true);
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const next = moveRow(rows.findIndex(r => r.item === chosen), rows, e.key);
    if (!next.el) more();
    select(next.item, split);
  };
  vaultLayout(pane, h('header', {}, icon('search'), q), buttons, kinds, list, status);
  onLayout = () => {
    if (!kinds.isConnected) return;
    updateChips(false);
    if (closeNewMenu) dispatchEvent(new Event('resize'));
  };
  updateChips(false);
  draw(false);
  if (matchMedia('(pointer:fine)').matches) q.focus();
  performance.mark('ward:list');
}

function formatTotp(code) {
  return String(code || '').replace(/^(\d{3})(\d{3})$/, '$1 $2').replace(/^(\d{4})(\d{4})$/, '$1 $2');
}
function totpRow(i) {
  const val = h('div', {className:'val mono'}, '••••••••');
  const copy = button(icon('copy'), async b => {
    await request('copy', {id:i.id, field:'totp'});
    confirmCopy(b);
  }, 'quiet');
  copy.title = copy.ariaLabel = 'Copy one-time code';
  const row = h('div', {className:'kv'}, h('div', {className:'info'}, h('small', {}, 'One-time code'), val),
    h('div', {className:'actions'}, copy));
  let timer = null, fetching = false;
  const stop = () => { if (timer != null) { clearInterval(timer); totpTimers.delete(timer); timer = null; } };
  const NS = 'http://www.w3.org/2000/svg', R = 8, C = 2 * Math.PI * R;
  function makeRing() {
    const svg = document.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({class:'totp-ring', viewBox:'0 0 20 20', width:18, height:18, fill:'none', 'aria-hidden':'true'})) svg.setAttribute(k, v);
    const track = document.createElementNS(NS, 'circle');
    for (const [k, v] of Object.entries({class:'track', cx:10, cy:10, r:R, 'stroke-width':2.2})) track.setAttribute(k, v);
    const prog = document.createElementNS(NS, 'circle');
    for (const [k, v] of Object.entries({class:'prog', cx:10, cy:10, r:R, 'stroke-width':2.2, 'stroke-linecap':'round', 'stroke-dasharray':C.toFixed(2), 'stroke-dashoffset':'0'})) prog.setAttribute(k, v);
    svg.append(track, prog);
    return {svg, prog};
  }
  async function loadTotp() {
    if (fetching || !row.isConnected) return;
    fetching = true;
    try {
      const res = await request('totp', {id:i.id});
      if (!row.isConnected || !res || typeof res.code !== 'string' || !res.code) return;
      const period = Number(res.period) > 0 ? Number(res.period) : 30;
      const left = Math.max(1, Math.min(period, Number(res.left) || period));
      const endsAt = Date.now() + left * 1000;
      const codeEl = h('span', {className:'totp-code'}, formatTotp(res.code));
      const {svg, prog} = makeRing();
      const secEl = h('span', {className:'totp-sec'}, `${left}s`);
      const paint = () => {
        if (!row.isConnected) return stop();
        const rem = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
        const frac = Math.max(0, Math.min(1, rem / period));
        prog.setAttribute('stroke-dashoffset', (C * (1 - frac)).toFixed(2));
        const low = rem <= 5;
        svg.classList.toggle('low', low);
        secEl.classList.toggle('low', low);
        secEl.textContent = `${rem}s`;
        if (rem <= 0) { stop(); loadTotp(); }
      };
      val.className = 'val mono totp-live';
      val.replaceChildren(codeEl, svg, secEl);
      paint();
      stop();
      timer = setInterval(paint, 1000);
      totpTimers.add(timer);
    } catch {
      // Build 8 native host does not implement 'totp'; keep the clean copy row.
      stop();
    } finally { fetching = false; }
  }
  queueMicrotask(loadTotp);
  return row;
}

function deleteControl(i) {
  if (context.fillOnly || !i.id || i.edit === false) return null;
  const wrap = h('div', {className:'delete-row'});
  const showIdle = () => {
    const trigger = h('button', {
      type:'button', className:'danger', title:'Move to trash (restorable for 30 days)',
      onclick:showConfirm
    }, 'Move to trash');
    wrap.replaceChildren(trigger);
  };
  const showConfirm = () => {
    const confirmBtn = button('Confirm move to trash', async () => {
      await request('delete', {id:i.id});
      request('haptic', {style:'success'}).catch(() => {});
      current = editing = chosen = null;
      await refresh();
    }, 'danger confirm');
    const cancelBtn = h('button', {type:'button', className:'link', onclick:showIdle}, 'Cancel');
    wrap.replaceChildren(
      h('span', {className:'delete-note'}, 'Moves to Vaultwarden trash (30 days).'),
      h('div', {className:'inline'}, confirmBtn, cancelBtn)
    );
    confirmBtn.focus();
  };
  showIdle();
  return wrap;
}

// Archive keeps an item but takes it out of the list, search and AutoFill. Light and reversible, unlike the trash.
function archiveControl(i) {
  if (context.fillOnly || !context.archive || !i.id) return null;
  const on = !i.archivedDate;
  return h('div', {className:'archive-row'}, button(on ? 'Archive' : 'Unarchive', async () => {
    await request(on ? 'archive' : 'unarchive', {id:i.id});
    request('haptic', {style:'success'}).catch(() => {});
    current = editing = chosen = null;
    await refresh();
    const line = app.querySelector('.err');
    if (line) {
      line.classList.add('ok');
      line.textContent = `${on ? 'Archived' : 'Unarchived'} ${i.name || 'item'}.`;
      setTimeout(() => { if (line.isConnected) { line.classList.remove('ok'); line.textContent = ''; } }, 2500);
    }
  }, 'link'));
}

function facts(i) {
  const actions = actionsFor(typeOf(i), !!context.canFill, !!context.fillOnly);
  const cells = [];
  function value(label, text, key, secret = false) {
    if (!text && key !== 'totp') return;
    const val = h('div', {className:'val' + (secret ? ' mono masked' : '')}, secret ? '••••••••' : text);
    let visible = false;
    const toggle = b => {
      visible = !visible;
      val.textContent = visible ? text : '••••••••';
      val.classList.toggle('masked', !visible);
      fadeEl(val, 140);
      b.classList.toggle('shown', visible);
      b.setAttribute('aria-pressed', String(visible));
      b.title = b.ariaLabel = (visible ? 'Hide ' : 'Show ') + label.toLowerCase();
    };
    const eye = secret && text && h('button', {
      type:'button', className:'quiet', title:'Show ' + label.toLowerCase(), ariaLabel:'Show ' + label.toLowerCase(),
      ariaPressed:'false', onclick:e => toggle(e.currentTarget)
    }, icon('eye'));
    if (eye) val.addEventListener('click', () => !visible && toggle(eye));
    const copy = !context.fillOnly && key && button(icon('copy'), async b => {
      await request('copy', {id:i.id, field:key});
      confirmCopy(b);
    }, 'quiet');
    if (copy) copy.title = copy.ariaLabel = 'Copy ' + label.toLowerCase();
    cells.push(h('div', {className:'kv'}, h('div', {className:'info'}, h('small', {}, label), val),
      h('div', {className:'actions'}, eye, copy)));
  }
  value('Username', i.username, 'username');
  if (!context.fillOnly) {
    value('Password', i.password, 'password', true);
    if (i.hasTotp || i.totp) cells.push(totpRow(i));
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
    (actions & 2) && i.edit !== false && button('Edit', () => edit(i))), (actions & 1) &&
    h('div', {className:'inline wrap'}, button('Fill', () => fill('form'), 'primary'),
      (actions & 4) && button('Fill username', () => fill('username')), (actions & 8) && button('Fill password', () => fill('password'))),
    !context.fillOnly && i.type === 2 && i.notes && h('div', {className:'inline'}, button('Share with Send', () => request('openSend', {id:i.id}))),
    h('div', {className:'details card'}, ...cells), archiveControl(i), deleteControl(i), alertLine()].filter(Boolean);
}
function back() {
  viewSlide = -1;
  if (editing) {
    editing = null;
    if (current && screen() === 2) return single(false);
  }
  current = null;
  showList();
}
function single(slideIn = true) {
  closeNewMenu?.(false);
  clearTotpTimers();
  onLayout = null;
  if (slideIn) viewSlide = 1;
  const backBtn = h('button', {type:'button', className:'back-btn', title:'Back', ariaLabel:'Back', onclick:back}, icon('back', 18));
  const actions = h('div', {className:'rail-actions'}, tool('lock', 'Lock vault', lock));
  render(h('div', {className:'bar'}, backBtn, actions), ...facts(current));
  if (matchMedia('(pointer:fine)').matches) backBtn.focus();
}
function caption(key) {
  return key[0].toUpperCase() + key.slice(1).replace(/[A-Z]/g, c => ' ' + c.toLowerCase());
}
function edit(i) {
  closeNewMenu?.(false);
  clearTotpTimers();
  ++epoch;
  editing = i;
  const name = input('text', i.name), user = input('text', i.username), password = input('password', i.password);
  const notes = vaultField('textarea', {value:i.notes || '', rows:typeOf(i) === 2 ? 10 : 4}), totp = input('password', i.totp);
  name.required = true;
  const urls = (i.uris?.length ? i.uris : ['']).map(url => input('text', url));
  const fields = fieldsFor(typeOf(i));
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
  onLayout = null;
  viewSlide = 1;
  render(h('div', {className:'bar'}, title(i.id ? 'Edit item' : 'New ' + itemKind), h('div', {className:'rail-actions'}, tool('lock', 'Lock vault', lock))),
    form(async () => {
      const item = {...i, name:name.value, notes:notes.value};
      if (section) item[section] = Object.fromEntries(extras.map(([key, control]) => [key,control.value]));
      if (login) {
        const entries = urls.map((u,n) => [u.value.trim(), i.m?.[n] ?? null]).filter(([url]) => url);
        Object.assign(item, {username:user.value, password:password.value, totp:totp.value,
          uris:entries.map(([url]) => url), m:entries.map(([,mode]) => mode)});
      }
      const result = await request('save', {item});
      query = ''; kind = i.archivedDate ? ARCHIVED : 0;
      await refresh(result.id);
    }, field('Name', name), login && field('Username', user), login && field('Password', password),
    login && urlRows, login && add, login && field('One-time code secret', totp),
    extras.map(([key, control]) => field(caption(key),control)),
    field('Notes', notes), submit('Save'), button('Cancel', back, 'link'), deleteControl(i)));
  name.focus();
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing) return;
  if (closeNewMenu) { e.preventDefault(); closeNewMenu(true); return; }
  if (app.querySelector('input[autocomplete="one-time-code"]')) lock(true);
  else if (editing || screen() === 2) back();
});
viewInstant = true;
render(alertLine());
refresh().catch(report);
