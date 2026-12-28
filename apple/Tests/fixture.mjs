import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {writeFileSync,readFileSync} from 'node:fs';
import {generateKeyPairSync,publicEncrypt,constants as rsa} from 'node:crypto';
import assert from 'node:assert/strict';
import {makeMasterKey,passwordHash,stretch,encrypt,b64,passkeyCreate,passkeyGet,b64u,decrypt,matches as match} from '../../bw.js';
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
ciphers[499]={id:crypto.randomUUID(),type:2,name:await enc('Z note'),notes:await enc('Synthetic body'),reprompt:1};
// Apple is stricter than bw.js on two: an empty pattern and other schemes never match.
const pages=['https://app.example.com/login','https://example.com/','https://example.com:8443/a','https://a.github.io/','https://x.city.kobe.jp/','https://foo.bar.ck/','https://www.ck/','https://192.0.2.7/','https://localhost:8443/x','https://xn--bcher-kva.de/'];
const uris=['example.com','https://example.com','http://example.com/','https://example.com:8443','EXAMPLE.com/a','https://app.example.com/login','app.example.com','evilexample.com','https://example.com.evil.test',
 'https://github.io','b.github.io','a.github.io','city.kobe.jp','other.kobe.jp','bar.ck','a.foo.bar.ck','www.ck','192.0.2.7','192.0.2.8','http://localhost','localhost:8443','https://bücher.de','ftp://example.com','','app\\.example\\.com','('];
const matches=pages.flatMap(page=>uris.flatMap(uri=>[null,0,1,2,3,4,5].map(mode=>({page,uri,mode,ok:!!uri&&!uri.startsWith('ftp:')&&match({uris:[uri],m:[mode]},page)}))));
// A real organization RSA key as Bitwarden/Vaultwarden stores it: profile.privateKey
// is the user-key-encrypted PKCS#8 PrivateKeyInfo DER, and each organization key
// is "4." + base64 RSA-OAEP-SHA1 with the organization's public key.
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const pkcs8=pair.privateKey.export({type:'pkcs8',format:'der'}), pkcs1=pair.privateKey.export({type:'pkcs1',format:'der'});
const orgId=crypto.randomUUID(), orgKey=crypto.getRandomValues(new Uint8Array(64));
const orgWrapped='4.'+publicEncrypt({key:pair.publicKey,padding:rsa.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha1'},Buffer.from(orgKey)).toString('base64');
const orgEnc=s=>encrypt(s,orgKey);
const org={pkcs8:b64(pkcs8),pkcs1:b64(pkcs1),
 id:orgId,key:orgWrapped,
 profile:{id:crypto.randomUUID(),key:wrapped,privateKey:await enc(pkcs8),organizations:[{id:orgId,key:orgWrapped}]},
 profilePkcs1:{id:crypto.randomUUID(),key:wrapped,privateKey:await enc(pkcs1),organizations:[{id:orgId,key:orgWrapped}]},
 cipher:{type:1,id:crypto.randomUUID(),organizationId:orgId,name:await orgEnc('Organization item'),
  login:{username:await orgEnc('org-fixture'),password:await orgEnc('org-password'),uris:[{uri:await orgEnc('https://org.example.org')}]}}};
writeFileSync('.build/input.json',JSON.stringify({matches,password,email,kdf,argon,auth:await passwordHash(mk,password),wrapped,org,
 argonKey:b64(await makeMasterKey(password,email,argon)), sync:{profile:{id:crypto.randomUUID(),key:wrapped},ciphers}}));
