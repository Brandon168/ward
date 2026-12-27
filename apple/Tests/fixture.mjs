import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {writeFileSync,readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {makeMasterKey,passwordHash,stretch,encrypt,b64,passkeyCreate,passkeyGet,b64u,decrypt} from '../../bw.js';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
globalThis.hashwasm = createRequire(import.meta.url)('../../vendor/argon2.umd.min.js');
if (process.argv[2] === 'verify') {
  const {fields,raw,key} = JSON.parse(readFileSync('.build/output.json'));
  const result = await passkeyGet(fields,{challenge:'AQID'},'https://example.org');
  assert.equal(result.id, b64u(Buffer.from(fields.credentialId.replaceAll('-',''),'hex')));
  assert.equal(new TextDecoder().decode(await decrypt(raw.login.password,Buffer.from(key,'base64'))),'new-value');
  console.log('Ward read native passkey and password');
  process.exit(0);
}
const password='synthetic-only', email='fixture@example.org';
const kdf={kdf:0,kdfIterations:100000}, argon={kdf:1,kdfIterations:2,kdfMemory:16,kdfParallelism:2};
const mk=await makeMasterKey(password,email,kdf), key=crypto.getRandomValues(new Uint8Array(64));
const enc=s=>encrypt(s,key), wrapped=await encrypt(key,await stretch(mk));
const {passkey}=await passkeyCreate({user:{id:'AQID',name:'fixture'},rp:{name:'Example'},challenge:'AQID'},'https://example.org','example.org');
const fido={};
for(const [name,value] of Object.entries(passkey)) if(value) fido[name]=await enc(value);
const cipher={type:1,name:await enc('Synthetic'),revisionDate:'r1',extra:'keep',
 login:{username:await enc('fixture'),password:await enc('password-value'),totp:await enc('JBSWY3DPEHPK3PXP'),
 uris:[{uri:await enc('https://example.org') }],fido2Credentials:[fido]}};
const ciphers=Array.from({length:500},()=>({...cipher,id:crypto.randomUUID()}));
writeFileSync('.build/input.json',JSON.stringify({password,email,kdf,argon,auth:await passwordHash(mk,password),wrapped,
 argonKey:b64(await makeMasterKey(password,email,argon)), sync:{profile:{id:crypto.randomUUID(),key:wrapped},ciphers}}));
