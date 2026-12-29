// Replay the native fixture against a fresh loopback Vaultwarden only.
import {checkEdits} from './send-edit.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {hkdfSync,pbkdf2Sync} from 'node:crypto';
import {decrypt} from '../../bw.js';

const fixture = JSON.parse(readFileSync(new URL('../.build/send.json',import.meta.url)));
const origin = 'http://127.0.0.1:' + Number(process.argv[2]);
const headers = {'Device-Type':'1','Bitwarden-Client-Name':'mobile','Bitwarden-Client-Version':'2026.12.0'};
async function call(path,body,token,method='POST',mime='application/json') {
  const h = {...headers,'Content-Type':mime};
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(origin+path,{method,redirect:'error',headers:h,
    body:mime === 'application/json' ? JSON.stringify(body) : body});
  assert.ok(r.ok,method+' '+path.split('?')[0]+' '+r.status);
  return r;
}
async function grant(values) {
  const r = await call('/identity/connect/token',new URLSearchParams({client_id:'mobile',...values}),
    null,'POST','application/x-www-form-urlencoded');
  return (await r.json()).access_token;
}
const email = crypto.randomUUID()+'@example.org';
const reg = '/identity/accounts/register/';
const emailVerificationToken = await (await call(reg+'send-verification-email',{email,name:'Test'})).text();
const masterPasswordHash = crypto.randomUUID();
await call(reg+'finish',{email,emailVerificationToken,masterPasswordHash,kdf:0,kdfIterations:600000,
  userSymmetricKey:'synthetic',userAsymmetricKeys:{publicKey:'synthetic',encryptedPrivateKey:'synthetic'}});
const owner = await grant({grant_type:'password',username:email,password:masterPasswordHash,
  scope:'api offline_access',deviceType:1,deviceName:'Fixture',deviceIdentifier:crypto.randomUUID()});
const sends = '/api/sends';
for (const file of [false,true]) {
  const body = file ? fixture.file : fixture.text;
  const result = await (await call(sends+(file ? '/file/v2' : ''),body,owner)).json();
  const row = file ? result.sendResponse : result;
  if (file) {
    assert.equal(result.fileUploadType,0);
    assert.match(row.file.id,/^[a-f0-9]+$/);
    await call(sends+'/'+row.id+'/file/'+row.file.id,Buffer.from(fixture.multipart,'base64'),owner,'POST',fixture.mime);
  }
  const list = await (await call(sends,undefined,owner,'GET')).json();
  assert.equal(list.data[0].id,row.id);
  // Swift created these fragments against the fixture's placeholder access ID.
  // The recipient gets only the link and optional password, never the owner key.
  const link = new URL(file ? fixture.fileLink : fixture.textLink);
  assert.match(link.hash,/^#\/send\/A{22}\/[A-Za-z0-9_-]{22}$/);
  const seed = Buffer.from(link.hash.split('/').at(-1),'base64url');
  const key = new Uint8Array(hkdfSync('sha256',seed,'bitwarden-send','send',64));
  const proof = file ? {} : {password_hash_b64:pbkdf2Sync('synthetic pass',seed,100000,32,'sha256').toString('base64')};
  const token = await grant({grant_type:'send_access',send_id:row.accessId,...proof});
  const access = sends+'/access';
  const view = await (await call(access,{},token)).json();
  const text = async field => new TextDecoder().decode(await decrypt(field,key));
  assert.equal(await text(view.name),'synthetic');
  if (file) {
    assert.equal(await text(view.file.fileName),'synthetic.bin');
    const {url} = await (await call(access+'/file/'+view.file.id,{},token)).json();
    const u = new URL(url);
    assert.equal(u.origin,origin);
    const bytes = Buffer.from(await (await call(u.pathname+u.search,undefined,null,'GET')).arrayBuffer());
    assert.equal(bytes.length,body.fileLength);
    assert.equal(bytes[0],2);
    const enc = '2.'+[bytes.subarray(1,17),bytes.subarray(49),bytes.subarray(17,49)].map(x=>x.toString('base64')).join('|');
    const plain = Buffer.from(await decrypt(enc,key));
    assert.equal(plain.length,11*1024*1024+3);
    assert.ok(plain.subarray(0,-3).every(x => x === 42));
    assert.deepEqual([...plain.subarray(-3)],[0,255,1]);
  } else {
    assert.equal(await text(view.text.text),'synthetic note 🔐');
    assert.equal(view.text.hidden,true);
    await assert.rejects(call(access,{},token),/ 40[0-9]$/);
  }
  await call(sends+'/'+row.id,undefined,owner,'DELETE');
  assert.equal((await (await call(sends,undefined,owner,'GET')).json()).data.length,0);
  console.log(file ? 'Native 11 MiB + 3 byte file round trip passed' : 'Native password-protected text and access limit passed');
}
await checkEdits({fixture,call,owner,grant});
