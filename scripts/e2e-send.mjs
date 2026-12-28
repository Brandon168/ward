// SERVER=http://127.0.0.1:<fresh Vaultwarden port> FRONT_PORT=<free TLS port> node scripts/e2e-send.mjs
import assert from 'node:assert/strict';
import { hkdfSync, pbkdf2Sync, createDecipheriv, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { launch } from './cdp.mjs';
import { register, startFront, VAULT } from './testfront.mjs';
import * as bw from '../bw.js';

const upstream = process.env.SERVER;
assert.match(upstream, /^http:\/\/127\.0\.0\.1:\d+$/);
const email = crypto.randomUUID() + '@example.org', password = crypto.randomUUID();
await register(upstream, email, password);
const owner = await bw.login(upstream, email, password, crypto.randomUUID());
const session = { server: upstream, tokens: owner.tokens };
const note = await bw.saveCipher(session, owner.userKey, null, { type: 2, name: 'Synthetic', notes: 'Original' });

await bw.api(session, '/ciphers/' + note.id, 'PUT', { ...note, attachments: undefined, reprompt: 1, encryptedFor: (await bw.api(session, '/sync')).profile.id });

// Independent recipient using only the copied fragment, password and Node crypto.
async function receive(link, file) {
  assert.ok(link.startsWith(VAULT + '/#/send/'));
  const [, , access, secret] = new URL(link).hash.split('/');
  const seed = Buffer.from(secret, 'base64url');
  assert.equal(seed.length, 16);
  const key = Buffer.from(hkdfSync('sha256', seed, 'bitwarden-send', 'send', 64));
  function open(iv, ciphertext, mac) {
    const signature = createHmac('sha256', key.subarray(32)).update(iv).update(ciphertext).digest();
    assert.ok(signature.equals(mac));
    const d = createDecipheriv('aes-256-cbc', key.subarray(0, 32), iv);
    return Buffer.concat([d.update(ciphertext), d.final()]);
  }
  const text = (s) => open(...s.slice(2).split('|').map((v) => Buffer.from(v, 'base64'))).toString();
  const grant = new URLSearchParams({ client_id: 'mobile', grant_type: 'send_access', send_id: access });
  if (!file) grant.set('password_hash_b64', pbkdf2Sync('test password', seed, 100000, 32, 'sha256').toString('base64'));
  const auth = await fetch(upstream + '/identity/connect/token', { method: 'POST', body: grant, redirect: 'error',
    headers: { 'Device-Type': '1', 'Bitwarden-Client-Name': 'mobile', 'Bitwarden-Client-Version': '2026.12.0' } });
  assert.ok(auth.ok);
  const token = (await auth.json()).access_token;
  const get = (part = '') => fetch(upstream + '/api/sends/access' + part, { method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' });
  const row = await (await get()).json();
  assert.equal(text(row.name), file ? 'sample.bin' : 'Synthetic');
  if (!file) {
    assert.equal(text(row.text.text), 'Edited 🔐');
    assert.ok(!(await get()).ok);
    return;
  }
  assert.equal(text(row.file.fileName), 'sample.bin');
  const { url } = await (await get('/file/' + row.file.id)).json();
  assert.equal(new URL(url).origin, upstream);
  const bytes = Buffer.from(await (await fetch(url, { redirect: 'error' })).arrayBuffer());
  assert.equal(bytes[0], 2);
  assert.deepEqual(open(bytes.subarray(1, 17), bytes.subarray(49), bytes.subarray(17, 49)), Buffer.from([0, 255, 1]));
}

const front = await startFront({ upstream });
const b = await launch({ extensions: [fileURLToPath(new URL('../', import.meta.url))], args: front.args });
try {
  await b.waitTarget((t) => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain'));
  const p = await b.newPage('chrome-extension://nnejaecbmnadljdpinaljbdpfcoocain/popup.html');
  const click = async (label) => {
    const expr = `[...document.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)})`;
    await p.waitFor('!!' + expr, 5000);
    await p.eval(expr + '.click()');
  };
  await p.waitFor("document.querySelectorAll('form input').length >= 3");
  await p.eval(`document.querySelector('form input').value = '${VAULT}';
    document.querySelector('input[type=email]').value = '${email}';
    document.querySelector('input[type=password]').value = '${password}'; void 0`);
  await click('Log in');
  await p.waitFor("!!document.querySelector('#search')", 30000);
  await p.eval(`Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>window.copied=value}}); void 0`);
  const sends = () => bw.api(session, '/sends').then((r) => r.data);
  for (const file of [false, true]) {
    if (file) {
      await click('New file');
      await p.eval(`const f=document.querySelector('input[type=file]'), dt=new DataTransfer();
        dt.items.add(new File([new Uint8Array([0,255,1])],'sample.bin')); f.files=dt.files; f.dispatchEvent(new Event('change'))`);
    } else {
      await click('Notes');
      await click('Send a copy');
      await p.waitFor("document.body.innerText.includes('Master password for')");
      assert.ok(!await p.eval("!!document.querySelector('textarea')"));
      await p.eval(`document.querySelector('input[type=password]').value='${password}'; void 0`);
      await click('Continue');
      await p.waitFor("document.querySelector('textarea')?.value==='Original'");
      await p.eval(`document.querySelector('textarea').value='Edited 🔐';
        document.querySelector('input[type=password]').value='test password';
        document.querySelectorAll('input[type=number]')[1].value=1`);
    }
    if (file) {
      // Fail the second POST only. The encrypted metadata must be rolled back.
      await p.eval(`window.originalFetch=window.fetch; window.fetch=(url,opts)=>
        String(url).includes('/file/') && !String(url).endsWith('/v2') ?
          Promise.resolve(new Response('private error',{status:500})) : originalFetch(url,opts); void 0`);
      await click('Create Send');
      await p.waitFor("document.querySelector('.err')?.textContent.includes('Could not finish')");
      assert.ok(!await p.eval("document.body.innerText.includes('private error') || !!window.copied"));
      assert.equal((await sends()).length, 0);
      await p.eval('window.fetch=window.originalFetch; void 0');
    }
    await click('Create Send');
    await p.waitFor("document.body.innerText.includes('Copy link') || !!document.querySelector('.err')?.textContent");
    assert.equal(await p.eval("document.querySelector('.err').textContent"), '');
    assert.ok(!await p.eval('!!window.copied'));
    await click('All Sends');
    await click('Copy link');
    await p.waitFor('!!window.copied', 3000);
    await receive(await p.eval('window.copied'), file);
    await p.eval('window.copied=null');
    await click('Revoke');
    await click('Revoke link');
    await p.waitFor("document.body.innerText.includes('No Sends yet')");
    assert.equal((await sends()).length, 0);
    console.log(file ? 'File verified' : 'Protected text and view limit verified');
  }
  assert.equal((await bw.api(session, '/ciphers/' + note.id)).notes, note.notes);
  await click('New text');
  await click('Cancel');
  await click('New text');
  await p.eval(`document.querySelector('form input').value='Lock';
    document.querySelector('textarea').value='Pending';
    document.querySelector('input[type=password]').value='slow';
    [...document.querySelectorAll('button')].find(x=>x.textContent==='Create Send').click();
    chrome.storage.session.clear()`);
  await p.waitFor("!document.querySelector('textarea')");
  assert.equal((await sends()).length, 0);
  console.log('Original unchanged, cancellation and lock verified');
} finally {
  await b.close();
  await front.close();
}
