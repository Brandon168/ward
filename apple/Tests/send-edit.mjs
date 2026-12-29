import assert from 'node:assert/strict';
import {decrypt, encrypt} from '../../bw.js';
import {hkdfSync} from 'node:crypto';

// Use only our synthetic Swift fixture and the loopback test's fresh owner.
export async function checkEdits({fixture,call,owner,grant}) {
  const sends = '/api/sends';
  const emails = 'recipient@example.invalid';
  const restricted = {...fixture.text,authType:0,emails};
  delete restricted.password;
  await assert.rejects(call(sends,restricted,owner), / 400$/);
  assert.equal((await (await call(sends,undefined,owner,'GET')).json()).data.length,0);
  for (const file of [false,true]) {
    const body = file ? fixture.file : fixture.text;
    const created = await (await call(sends+(file ? '/file/v2' : ''),body,owner)).json();
    const row = file ? created.sendResponse : created;
    const path = sends+'/'+row.id;
    if (file) await call(path+'/file/'+row.file.id,Buffer.from(fixture.multipart,'base64'),owner,'POST',fixture.mime);
    const get = async () => (await call(path,undefined,owner,'GET')).json();
    const current = await get();
    if (!file) {
      await assert.rejects(call(path,restricted,owner,'PUT'), / 400$/);
      assert.equal((await get()).authType,1);
    }
    const seed = Buffer.from((file ? fixture.fileLink : fixture.textLink).split('/').at(-1),'base64url');
    const key = new Uint8Array(hkdfSync('sha256',seed,'bitwarden-send','send',64));
    const seal = value => encrypt(new TextEncoder().encode(value),key);
    const open = async value => new TextDecoder().decode(await decrypt(value,key));
    const edit = {key:body.key,type:body.type,name:await seal('edited'),notes:await seal('private'),
      deletionDate:current.deletionDate,expirationDate:new Date(Date.now()+3600000).toISOString(),
      maxAccessCount:4,hideEmail:true,disabled:true,authType:current.authType};
    if (!file) edit.text = {text:await seal('revised'),hidden:true};
    const update = async () => (await call(path,edit,owner,'PUT')).json();
    const saved = await update();
    assert.equal(saved.accessId,row.accessId);
    assert.equal(saved.disabled,true);
    assert.equal(saved.hideEmail,true);
    assert.equal(saved.maxAccessCount,4);
    assert.equal(saved.deletionDate,current.deletionDate);
    assert.equal(Date.parse(saved.expirationDate),Date.parse(edit.expirationDate));
    assert.equal(await open(saved.name),'edited');
    assert.equal(await open(saved.notes),'private');
    assert.equal(saved.password,current.password);
    if (file) assert.deepEqual(saved.file,current.file);
    else assert.equal(await open(saved.text.text),'revised');
    edit.disabled = false;
    await update();
    const access = {grant_type:'send_access',send_id:row.accessId};
    if (!file) {
      await assert.rejects(grant(access),/ 40[0-9]$/);
      const cleared = await (await call(path+'/remove-password',undefined,owner,'PUT')).json();
      assert.equal(cleared.authType,2);
    }
    const token = await grant(access);
    const view = await (await call(sends+'/access',{},token)).json();
    assert.equal(await open(view.name),'edited');
    assert.ok(!view.notes && !view.creatorIdentifier);
    if (file) assert.equal(await open(view.file.fileName),'synthetic.bin');
    else assert.equal(await open(view.text.text),'revised');
    await call(path,undefined,owner,'DELETE');
  }
  console.log('Text and file edits, password retention and removal, privacy and unsupported recipient emails passed');
}
