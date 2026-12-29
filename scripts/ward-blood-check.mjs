import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {launch} from './cdp.mjs';
import * as base from '../bw.js';
import * as candidate from '../dist/chromium/bw.js';

for (const file of ['manifest.json','popup.html','send.js','page.js','bridge.js','menu.js','inpage.js','autofill.js','sync.js','pin.js','touch.js','otp.js','savebar.js']) {
  assert.deepEqual(readFileSync('dist/chromium/' + file), readFileSync(file), file);
}
const urls = ['https://example.com/a','http://example.com','https://example.com.evil.test',
  'https://example.com:8443','https://shop.example.com/','https://example.org/','https://a.github.io',
  'https://b.github.io','http://localhost:1234','http://localhost:12345','https://bücher.example','bad'];
const equiv = base.equivalents([['example.com','example.org']]);
const cases = [...urls, 'example.com', 'localhost:1234', '^https://example', '['].flatMap((u,i) =>
  [null,0,1,2,3,4,5].map((m,n) => ({id:String(i * 7 + n), a:String(i%3), uris:[u], m:[m]})));
const rank = a => +a, used = {'0:0':123, '1:9':123, '0:1':456};
for (const m of [0,1,2,3]) {
  base.setDefaultMatch(m);
  candidate.setDefaultMatch(m);
  for (const url of urls) assert.deepEqual(candidate.suggestions(cases, url, () => equiv, rank, used), base.forSite(cases, url, equiv, rank, used));
}
// The candidate reads the suffix list as text for its first lookups. A fresh module per few hosts stays on that path.
const lists = await import('../vendor/public_suffix_list.js');
const suffixes = [lists.PSL_EXACT, lists.PSL_WILDCARD, lists.PSL_EXCEPTION].flatMap(t => t.trim().split('\n').filter((_, i, all) => all.length < 50 || i % 40 === 0));
for (const [n, rule] of suffixes.entries()) {
  const fresh = await import('../dist/chromium/bw.js?' + n);
  for (const host of [rule, 'x' + rule, 'a.b.' + rule]) assert.equal(fresh.domainOf('https://' + host), base.domainOf('https://' + host), host);
}
const core = candidate.ward();
for (let bits = 0; bits < 16; ++bits) {
  const [named, any, same, dup] = [1,2,4,8].map(i => !!(bits & i));
  assert.equal(core.offer(named, any, same, dup), dup || (!named && !same && any) ? 0 : same ? 2 : 1);
}
console.log('Ward match, rank and capture parity ok');

const fixture = `window.calls = []; window.signedOut = true;
window.items = [{id:'a',name:'Alpine',username:'tester',uris:['https://example.com'],hasTotp:true},
  {id:'b',name:'Bank',username:'demo',uris:['https://bank.example.com']},
  {id:'c',name:'Notebook',type:2,username:'',uris:[]}];
window.webkit = {messageHandlers:{ward:{postMessage({v,id,action,payload}) {
  calls.push(action);
  let result = {};
  if (action === 'list') result = {locked:signedOut,signedOut,items:signedOut?[]:items,site:'https://bank.example.com',canFill:true,fillOnly:!!window.picker};
  if (action === 'login') result = {challenge:'once',providers:[0,1]};
  if (action === 'twoStep' || action === 'unlock') signedOut = false;
  if (action === 'detail') { const hit = items.find(i => i.id === payload.id); result = {...hit,password:hit.type&&hit.type!==1?undefined:'sample',revision:hit.revision||'r1'}; }
  if (action === 'copy') window.copied = {id:payload.id,field:payload.field};
  if (action === 'fill') window.mode = payload.mode;
  if (action === 'save') {
    const next = structuredClone(payload.item);
    window.lastSaved = next;
    if (!next.id) { next.id = 'new-' + items.length; next.revision = 'r1'; items.push(next); }
    else { const at = items.findIndex(i => i.id === next.id); items[at] = {...items[at], ...next, revision:'r2'}; }
    result.id = next.id;
  }
  if (action === 'detail' && window.delay) {window.late = {v,id,result};return;}
  queueMicrotask(() => wardReceive({v,id,result}));
}}}};`;
const size = (p, width, height = 700) => p.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
const scheme = (p,value) => p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value}]});
async function shot(p, name) {
  // Capture the settled view, including overflow after the entry animation.
  await p.eval('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)');
  assert.ok(await p.eval('document.documentElement.scrollWidth <= innerWidth'), name + ' fits the viewport');
  writeFileSync('dist/' + name + '.png', await p.screenshot());
}
const errors = [];
function listen(p) {
  p.on('Runtime.exceptionThrown', ({exceptionDetails:d}) => { errors.push(d.exception?.description || d.text); console.error(errors.at(-1)); });
}
async function apple(b) {
  const p = await b.newPage(pathToFileURL(resolve('dist/shared/index.html')).href, {before:async p => {
    listen(p);
    await size(p,380);
    await scheme(p,'light');
    await p.send('Page.addScriptToEvaluateOnNewDocument',{source:fixture});
  }});
  const click = label => p.eval(`[...document.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)}).click()`);
  const submit = () => p.eval("document.querySelector('form').dispatchEvent(new Event('submit',{cancelable:true})),0");
  await p.waitFor('!!document.querySelector("form")',3000);
  await submit();
  await p.waitFor('!!document.querySelector("select")',2000);
  await p.key('Escape','Escape',27);
  assert.deepEqual(await p.eval('calls'), ['list','login','lock']);
  await submit();
  await p.waitFor('!!document.querySelector("select")',2000);
  await click('Cancel');
  await submit();
  await p.waitFor('!!document.querySelector("select")',2000);
  await submit();
  await p.waitFor('!!document.querySelector("#search")',2000);
  assert.deepEqual(await p.eval('calls'), ['list','login','lock','login','lock','login','twoStep','list']);
  await shot(p,'apple-list');
  await p.eval(`document.querySelector('#search').focus()`);
  await p.type('bank');
  await p.eval("document.querySelector('#search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'})),0");
  await p.waitFor("document.querySelector('.dhead h1')?.textContent === 'Bank'",2000);
  assert.equal(await p.eval("document.body.innerText.includes('sample')"), false);
  await click('Fill');
  assert.equal(await p.eval('mode'), 'form');
  await click('Edit');
  assert.ok(await p.eval(`[...document.querySelectorAll('input,textarea')].every(x =>
    !x.spellcheck && x.getAttribute('autocorrect') === 'off')`));
  await p.eval("document.querySelector('form input').value='Bank updated'");
  await click('Save');
  await p.waitFor("document.body.innerText.includes('Bank updated')",2000);
  // New item type picker from All: compact menu, keyboard navigation, Escape restores focus.
  await p.eval("document.querySelector('button[title=\"New item\"]').click()");
  await p.waitFor("document.querySelectorAll('[role=\"menuitem\"]').length === 4",2000);
  assert.deepEqual(await p.eval("[...document.querySelectorAll('[role=\"menuitem\"]')].map(b=>b.innerText.trim())"), ['Login','Secure Note','Card','Identity']);
  await shot(p,'apple-newmenu-light');
  await p.key('ArrowDown','ArrowDown',40);
  assert.equal(await p.eval('document.activeElement.innerText.trim()'), 'Secure Note');
  await p.key('End','End',35);
  assert.equal(await p.eval('document.activeElement.innerText.trim()'), 'Identity');
  await p.key('Home','Home',36);
  assert.equal(await p.eval('document.activeElement.innerText.trim()'), 'Login');
  await p.key('Escape','Escape',27);
  await p.waitFor("!document.querySelector('[role=\"menu\"]')",2000);
  assert.equal(await p.eval("document.activeElement?.title"), 'New item');
  // Narrow menu bounds stay inside viewport; backdrop click and Tab dismiss cleanly.
  await p.eval("document.querySelector('button[title=\"New item\"]').click()");
  await p.waitFor("!!document.querySelector('.menu-back')",2000);
  const narrowRect = await p.eval("(() => { const r = document.querySelector('[role=\"menu\"]').getBoundingClientRect(); return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:innerWidth,h:innerHeight}; })()");
  assert.ok(narrowRect.l >= 12 && narrowRect.r <= narrowRect.w - 12 && narrowRect.t >= 12 && narrowRect.b <= narrowRect.h - 12, JSON.stringify(narrowRect));
  await p.eval("document.querySelector('.menu-back').click()");
  await p.waitFor("!document.querySelector('[role=\"menu\"]')",2000);
  await p.eval("document.querySelector('button[title=\"New item\"]').click()");
  await p.waitFor("!!document.querySelector('[role=\"menu\"]')",2000);
  await p.key('Tab','Tab',9);
  await p.waitFor("!document.querySelector('[role=\"menu\"]')",2000);
  assert.equal(await p.eval("document.activeElement?.textContent"), 'Send');
  // Create Secure Note from All via menu, verify view/edit/sync/copy.
  await p.eval("document.querySelector('button[title=\"New item\"]').click()");
  await p.waitFor("!!document.querySelector('[role=\"menu\"]')",2000);
  await p.eval("[...document.querySelectorAll('[role=\"menuitem\"]')].find(b=>b.innerText.trim()==='Secure Note').click()");
  await p.waitFor("document.querySelector('h1')?.textContent === 'New note'",2000);
  assert.equal(await p.eval("!!document.querySelector('textarea') && !document.querySelector('input[type=\"password\"]') && document.querySelectorAll('form input').length === 1"), true);
  await p.eval("document.querySelector('form input').value='Synthetic Note'; document.querySelector('form textarea').value='Note secret line';");
  await click('Save');
  await p.waitFor("document.body.innerText.includes('Synthetic Note')",2000);
  assert.equal(await p.eval("window.lastSaved.type === 2 && !('password' in window.lastSaved) && !('username' in window.lastSaved) && window.lastSaved.notes === 'Note secret line'"), true);
  await p.eval("document.querySelector('button[title=\"Sync now\"]').click()");
  await p.waitFor("document.body.innerText.includes('Synthetic Note')",2000);
  await p.eval("[...document.querySelectorAll('.item')].find(b=>b.innerText.includes('Synthetic Note')).click()");
  await p.waitFor("document.querySelector('.dhead h1')?.textContent === 'Synthetic Note'",2000);
  assert.equal(await p.eval("document.body.innerText.includes('Note secret line')"), false);
  await click('Show');
  assert.equal(await p.eval("document.body.innerText.includes('Note secret line')"), true);
  await p.eval("document.querySelector('button[aria-label=\"Copy notes\"]').click()");
  await p.waitFor("window.copied?.field === 'notes'",2000);
  assert.deepEqual(await p.eval('copied'), {id:'new-3', field:'notes'});
  await click('Edit');
  await p.waitFor("document.querySelector('h1')?.textContent === 'Edit item'",2000);
  await p.eval("document.querySelector('form textarea').value='Edited note body';");
  await click('Save');
  await p.waitFor("document.body.innerText.includes('Synthetic Note')",2000);
  await p.eval("[...document.querySelectorAll('.item')].find(b=>b.innerText.includes('Synthetic Note')).click()");
  await p.waitFor("document.querySelector('.dhead h1')?.textContent === 'Synthetic Note'",2000);
  await click('Show');
  assert.equal(await p.eval("document.body.innerText.includes('Edited note body')"), true);
  await click('Back');
  // Lock and reopen vault to confirm persisted note reopens cleanly.
  await p.waitFor("!!document.querySelector('button[title=\"Lock vault\"]')",2000);
  await p.eval("document.querySelector('button[title=\"Lock vault\"]').click()");
  await p.waitFor("!!document.querySelector('.gate')",2000);
  await click('Unlock with Face ID or Touch ID');
  await p.waitFor("!!document.querySelector('#search')",2000);
  await p.eval("[...document.querySelectorAll('.item')].find(b=>b.innerText.includes('Synthetic Note')).click()");
  await p.waitFor("document.querySelector('.dhead h1')?.textContent === 'Synthetic Note'",2000);
  await click('Show');
  assert.equal(await p.eval("document.body.innerText.includes('Edited note body')"), true);
  await click('Back');
  // Direct creation when already filtered (Notes, Cards, Identities, Logins) skips menu.
  await p.waitFor("!!document.querySelector('nav.kinds')",2000);
  for (const [chip, heading, typeCheck] of [
    ['Notes','New note',"!!document.querySelector('textarea') && document.querySelectorAll('form input').length === 1"],
    ['Cards','New card',"document.querySelectorAll('form input').length === 7"],
    ['Identities','New identity',"document.querySelectorAll('form input').length === 19"],
    ['Logins','New login',"!!document.querySelector('input[type=\"password\"]')"]
  ]) {
    await p.eval(`[...document.querySelectorAll('nav.kinds button')].find(b=>b.textContent===${JSON.stringify(chip)}).click()`);
    await p.eval("document.querySelector('button[title=\"New item\"]').click()");
    await p.waitFor(`document.querySelector('h1')?.textContent === ${JSON.stringify(heading)}`,2000);
    assert.equal(await p.eval("!!document.querySelector('[role=\"menu\"]')"), false);
    assert.equal(await p.eval(typeCheck), true);
    await click('Cancel');
    await p.waitFor("!!document.querySelector('nav.kinds')",2000);
  }
  // Wide dark layout + menu check.
  await p.eval("[...document.querySelectorAll('nav.kinds button')].find(b=>b.textContent==='All').click()");
  await size(p,680,580);
  await scheme(p,'dark');
  await p.waitFor("!!document.querySelector('.pane .kv')",2000);
  await shot(p,'apple-wide');
  await p.eval("document.querySelector('button[title=\"New item\"]').click()");
  await p.waitFor("!!document.querySelector('[role=\"menu\"]')",2000);
  const wideRect = await p.eval("(() => { const r = document.querySelector('[role=\"menu\"]').getBoundingClientRect(); return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:innerWidth,h:innerHeight}; })()");
  assert.ok(wideRect.l >= 12 && wideRect.r <= wideRect.w - 12 && wideRect.t >= 12 && wideRect.b <= wideRect.h - 12, JSON.stringify(wideRect));
  await shot(p,'apple-newmenu-dark');
  await p.key('Escape','Escape',27);
  await p.waitFor("!document.querySelector('[role=\"menu\"]')",2000);
  await p.eval("window.delay=true; document.querySelector('.item').click()");
  await p.eval("wardReceive({v:1,id:'',result:{locked:true}});wardReceive(late)");
  assert.equal(await p.eval("!!document.querySelector('.gate') && !document.querySelector('.item')"),true);
  await p.eval('window.delay=false; window.picker=true');
  await click('Unlock with Face ID or Touch ID');
  await p.waitFor("!!document.querySelector('.pane .kv')",2000);
  assert.equal(await p.eval(`[...document.querySelectorAll('button')].some(b =>
    /^(Show|Copy|Edit|Sync|New item)/.test(b.title || b.textContent))`), false);
  assert.ok(!(await p.eval("document.querySelector('.details').innerText.includes('Password')")));
  await shot(p,'apple-picker');
  await click('Fill username');
  assert.equal(await p.eval('mode'), 'username');
  await click('Fill password');
  assert.equal(await p.eval('mode'), 'password');
  await p.close();
  console.log('Local host login, two-step, list, detail, fill, edit, fold and lock ok');
}

async function desktop(path) {
  const b = await launch({extensions:[resolve(path)]});
  try {
    const sw = await b.waitTarget(t=>t.type==='service_worker' && t.url.includes("nnejaecbmnadljdpinaljbdpfcoocain"));
    const url = new URL('popup.html',sw.url).href;
    const seed = await b.newPage(url);
    await seed.waitFor("!!document.querySelector('form')",3000);
    await seed.eval(`(async () => {
      const list = Array.from({length:2000}, (_,n) => ({a:'v', id:String(n), name: n%10 ? 'Mail '+n : 'Bank '+n,
        username:'user'+String(n).padStart(4,'0'), password:'test', uris:['https://example.com/']} ));
      await chrome.storage.local.set({accounts:[{id:'v',server:'https://vault.example',label:'Test',email:'demo@example.com',lastSync:Date.now()}]});
      await chrome.storage.session.set({'v:key':btoa(String.fromCharCode(...new Uint8Array(64))), 'v:list':JSON.stringify(list)});
    })()`);
    const p = await b.newPage(url, {before:async p => {listen(p); await size(p,680,580); await scheme(p,'light');}});
    await p.waitFor("!!document.querySelector('#search')",4000).catch(async e => {console.log(await p.eval("document.body.innerText.slice(0,160)"));throw e;});
    assert.equal(await p.eval('document.activeElement.id'),'search');
    const timing = !process.argv.includes('--functional');
    const results = await p.eval(`(() => {
      const timing = ${timing};
      const q=document.querySelector('#search'), out = {};
      for (let n=0;n<(timing ? 9 : 1);n++) for (const s of ['b','bank','user0042','zzz','']) {
        const start=timing && performance.now(); q.value=s;q.dispatchEvent(new Event('input'));
        document.querySelector('.list').offsetHeight;
        if (timing) (out[s]??=[]).push(performance.now()-start);
        if ((s==='zzz') !== !document.querySelector('.item')) throw Error('search mismatch');
      }
      if (timing) return {listed:performance.getEntriesByName('ward:list')[0].startTime,ms:Object.fromEntries(Object.entries(out).map(([k,v])=>[k,v.sort((a,b)=>a-b)[4]]))};
    })()`);
    if (timing) console.log(path, 'synthetic 2000', JSON.stringify(results));
    await p.eval("document.querySelector('#search').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'})),0");
    assert.equal(await p.eval("document.querySelector('.sel b').textContent"),'Mail 1');
    await p.waitFor("document.querySelector('.dhead h1')?.textContent==='Mail 1'",3000);
    if (path !== '.') {
      assert.equal(await p.eval("document.documentElement.dataset.theme"), 'light');
      await shot(p,'desktop');
      // theme.js reads the system preference once, before the first paint.
      await scheme(p,'dark');
      await p.goto(url);
      await p.waitFor("!!document.querySelector('.list .item')",4000);
      assert.ok(await p.eval("document.documentElement.dataset.theme !== 'light'"));
      await shot(p,'desktop-dark');
      for (const width of [380,500,680]) {
        await size(p,width,560);
        await p.waitFor(`!!document.querySelector('.split') === ${width >= 600}`,2000);
        assert.ok(await p.eval("document.querySelector('.list').clientHeight > 100"));
        await shot(p,'desktop-' + width);
      }
      // Send loads when opened, never for the list, a search or an item.
      // Resource timing leaves out extension modules, so watch the requests.
      const asked = [];
      const loaded = name => asked.some(u => u.endsWith('/' + name));
      p.on('Network.requestWillBeSent', e => asked.push(e.request.url));
      await p.send('Network.enable');
      await p.goto(url);
      await p.waitFor("!!document.querySelector('.list .item')",4000);
      const open = `[...document.querySelectorAll('button')].find(b => (b.title || b.textContent) === 'Send')`;
      await p.eval("document.querySelector('#search').value='bank';document.querySelector('#search').dispatchEvent(new Event('input'))");
      await p.waitFor("document.querySelector('.item b')?.textContent.startsWith('Bank')",2000);
      await p.waitFor("document.querySelector('.dhead h1')?.textContent.startsWith('Bank')",2000);
      assert.ok(loaded('popup.js') && !loaded('send.js'));
      await p.eval(open + '.click()');
      await p.waitFor("document.querySelector('h1')?.textContent === 'Send'",3000);
      assert.ok(loaded('send.js'));
      await p.goto(url);
      await p.waitFor("!!document.querySelector('.list .item')",4000);
      await p.clickSel('button[title="Settings"]');
      await p.waitFor("!!document.querySelector('h1')",2000);
      assert.ok(await p.eval("document.body.innerText.includes('Settings')"));
      await apple(b);
    }
  } finally { await b.close(); }
}
if (process.argv.includes('--webkit')) {
  const {webkit} = await import(process.argv[process.argv.indexOf('--webkit')+1]);
  const b = await webkit.launch();
  try {
    const p = await b.newPage({viewport:{width:390,height:740},isMobile:true,hasTouch:true,colorScheme:'dark'});
    p.setDefaultTimeout(4000);
    p.on('pageerror',e => console.error(e.message));
    p.on('console',m => { if (m.type()==='error') console.error(m.text()); });
    await p.addInitScript(fixture.replace('signedOut = true','signedOut = false'));
    await p.goto(pathToFileURL(resolve('dist/shared/index.html')).href);
    await p.locator('#search').fill('bank');
    await p.locator('.item').tap();
    await p.locator('.dhead').waitFor();
    await p.screenshot({animations:'disabled',path:'dist/webkit-detail.png'});
    await p.getByText('Edit', {exact:true}).tap();
    await p.getByLabel('Name',{exact:true}).fill('New name');
    await p.getByText('Save',{exact:true}).tap();
    await p.getByText('New name',{exact:true}).waitFor();
    await p.emulateMedia({colorScheme:'light'});
    await p.setViewportSize({width:700,height:580});
    await p.locator('.pane .kv').first().waitFor();
    await p.screenshot({animations:'disabled',path:'dist/webkit-wide.png'});
    await p.getByTitle('Lock vault').tap();
    await p.locator('.gate').waitFor();
    console.log('WebKit file URL, touch search, editing, fold and lock ok');
  } finally { await b.close(); }
  process.exit(0);
}
if (process.argv.includes('--compare')) await desktop('.');
await desktop('dist/chromium');
assert.deepEqual(errors, []);
console.log('Chromium popup ok');
process.exit(0);
