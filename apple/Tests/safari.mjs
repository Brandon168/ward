import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {launch} from '../../scripts/cdp.mjs';
const script = readFileSync(new URL('../Web/safari.js',import.meta.url),'utf8');
const manifest = JSON.parse(readFileSync(new URL('../Web/manifest.json',import.meta.url)));
assert.deepEqual(manifest.permissions,['activeTab','scripting','nativeMessaging']);
assert.equal(manifest.content_scripts,undefined);
assert.equal(manifest.host_permissions,undefined);
const browser = await launch();
try {
  const p = await browser.newPage('about:blank');
  const test = (html,mode,data,after='',focus='input') => p.eval(`(() => {
    const location = new URL('https://example.org/login');
    document.body.innerHTML = ${JSON.stringify(html)};
    document.querySelector(${JSON.stringify(focus)})?.focus();
    const fields = ${script.slice(script.indexOf('function fields('),script.indexOf('let items ='))}
    const site = location.href;
    fields(site,'nonce',null,null);
    ${after}
    const result = fields(site,'nonce',${JSON.stringify(data)},${JSON.stringify(mode)});
    return [result,...Array.from(document.querySelectorAll('input,select'),i=>i.value)];
  })()`);
  const login = {kind:'login',username:'fixture',password:'example-only'};
  const field = '<input name=odd>';
  const form = '<form><input name=email><input type=password></form>';
  assert.deepEqual(await test(field,'username',login),[true,'fixture']);
  assert.deepEqual(await test(field,'password',login),[true,'example-only']);
  assert.deepEqual(await test(form,'form',login),[true,'fixture','example-only']);
  assert.deepEqual(await test('<form><input name=u1 autocomplete="username webauthn"><input type=password name=p1 autocomplete="off webauthn"></form>','form',login),[true,'fixture','example-only']);
  assert.deepEqual(await test('<form><input name=u1 autocomplete="username webauthn"><input type=password name=p1 autocomplete="off webauthn"></form>','username',login,'','input[name=u1]'),[true,'fixture','']);
  assert.deepEqual(await test('<input type=email>','form',login),[true,'fixture']);
  assert.deepEqual(await test('<input type=password>','form',login),[true,'example-only']);
  assert.deepEqual(await test(form,'password',login,'document.querySelectorAll("input")[1].focus()'),[false,'','']);
  assert.deepEqual(await test(field,'password',login,'location.hash="changed"'),[false,'']);
  assert.deepEqual(await test(field,'password',login,'document.body.innerHTML="<input>"'),[false,'']);
  assert.deepEqual(await test(field,'password',login,'document.querySelector("input").hidden=true'),[false,'']);
  assert.deepEqual(await test('<input type=password autocomplete=one-time-code>','form',login),[false,'']);
  assert.deepEqual(await test('<input autocomplete=cc-number><input autocomplete=cc-csc>','form',
    {kind:'card',fields:{number:'4111111111111111',code:'123'}}),[true,'4111111111111111','123']);
  assert.deepEqual(await test('<input autocomplete=address-line1><input autocomplete=postal-code>','form',
    {kind:'identity',fields:{address1:'Example Street',postalCode:'00000'}}),[true,'Example Street','00000']);
  assert.deepEqual(await test('<div style="opacity:0">'+field+'</div>','password',login),[false,'']);
  assert.deepEqual(await test('<input autocomplete=cc-number><input autocomplete=cc-number>','form',
    {kind:'card',fields:{number:'4111111111111111'}}),[false,'','']);
  assert.deepEqual(await test('<form><input autocomplete=cc-number><select autocomplete=cc-exp-month><option value="">Month</option><option value="4">April</option></select></form>',
    'form',{kind:'card',fields:{number:'4111111111111111',expMonth:'04'}}),[true,'4111111111111111','4']);
  assert.deepEqual(await test(form,'form',login,'document.querySelector("input").oninput=()=>document.querySelector("input[type=password]").name="changed"'),[true,'fixture','']);
  console.log('Safari isolated field checks passed in synthetic Chromium documents');
} finally { await browser.close(); }
process.exit(0);
