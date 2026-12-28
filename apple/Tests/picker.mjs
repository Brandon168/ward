// Shared Blood bundle plus the Safari adapter. Only the browser transport is
// substituted. Documents, event handling, local WASM and script ordering are real.
import {launch} from '../../scripts/cdp.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const web = new URL('../.build/Safari/',import.meta.url);
const adapter = readFileSync(new URL('safari.js',web),'utf8');
const before = `
  window.calls = [];
  window.sent = [];
  window.injected = [];
  window.capturedExpire = null;
  {
    const origSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 60000 && typeof fn === 'function' && fn.name === 'expire') {
        window.capturedExpire = fn;
      }
      return origSetTimeout(fn, ms, ...args);
    };
  }
  Object.defineProperty(navigator,'clipboard',{value:{write:async ([item])=>{window.copied=await (await item.getType('text/plain')).text()}}});
  window.browser = {
    tabs:{query:async()=>[{id:7,url:'https://example.org/'}]},
    scripting:{executeScript:async o=>{injected.push(o.args);return [{result:{tokens:['cc-number','address-line1']}}]}},
    runtime:{sendNativeMessage:async (name,payload)=>{
      calls.push(payload.action);
      if (payload.action === 'send') {
        if (payload.ticket !== 'synthetic' || payload.tab !== 7) throw Error();
        sent.push(payload);
        if (payload.op === 'list') return {items:[],notes:[{id:'n',name:'Example note'}]};
        if (payload.op === 'note') return {name:'Example note',text:'Synthetic copy'};
        if (payload.op === 'create') return {items:[{name:payload.name,id:'s',link:'https://example.org/#/send/test',content:payload.text}]};
        return {};
      }
      if (payload.action === 'unlock') return {ticket:'synthetic',items:[
        {id:'l',type:1,name:'Login fixture',username:'sample',hasTotp:true,uris:['https://example.org/']},
        {id:'c',type:3,name:'Card fixture',username:'',uris:[]},
        {id:'i',type:4,name:'Address fixture',username:'',uris:[]}
      ]};
      return {};
    }}
  };
  ${adapter.replace("'safari-web-extension:'","'file:'")}
`;
const b = await launch({width:390,height:800});
try {
  const untrusted = await b.newPage('about:blank');
  assert.equal(await untrusted.eval(adapter + '\n!!window.webkit?.messageHandlers?.ward'),false);
  const page = await b.newPage(new URL('index.html',web).href,{before:p=>p.send('Page.addScriptToEvaluateOnNewDocument',{source:before})});
  await page.waitFor('document.querySelector("input[type=password]")',3000);
  const attempt = () => page.eval(`webkit.messageHandlers.ward.postMessage({id:'fake',action:'send',payload:{op:'list'}})`);
  await attempt();
  await page.eval('document.querySelector("button.primary").click()');
  await page.waitFor('document.querySelector(".item")',3000);
  assert.deepEqual(await page.eval('calls'),['unlock']);
  for (const name of ['Login','Card','Address']) {
    await page.eval(`[...document.querySelectorAll(".item")].find(b=>b.innerText.includes("${name} fixture")).click()`);
    await page.waitFor('document.querySelector(".dhead")',2000);
    const buttons = await page.eval('[...document.querySelectorAll("button")].map(b=>b.innerText)');
    assert(buttons.includes('Fill'));
    assert.equal(buttons.some(b=>['Edit','Show','Copy','Sync'].includes(b)),false);
    assert.equal(await page.eval(`!!document.querySelector('[aria-label^="Copy"]')`),false);
    assert.equal(await page.eval('document.body.innerText.includes("One-time code")'),false);
    assert.deepEqual(await page.eval('calls'),['unlock']);
    assert.equal(buttons.includes('Fill password'),name === 'Login');
    if (!await page.eval('!!document.querySelector(".item")')) await page.eval('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))');
  }
  await attempt();
  const click = async label => {
    const expr = `[...document.querySelectorAll("button")].find(b=>b.innerText===${JSON.stringify(label)} && b.offsetWidth)`;
    await page.waitFor(`!!(${expr})`,3000);
    await page.eval(`(${expr}).click()`);
  };
  await click('Send');
  await click('Example note');
  assert.equal(await page.eval('document.querySelector("textarea").value'),'Synthetic copy');
  await click('Create');
  await click('Copy link');
  await page.waitFor('window.copied',2000);
  assert.equal(await page.eval('window.copied'),'https://example.org/#/send/test');
  await click('Delete Send');
  await click('Delete Send');
  await click('New Send');
  // Zero-byte file must give a clear error and never send chunks:0 create.
  const sentBeforeEmpty = await page.eval('sent.length');
  await page.eval(`(() => {
    const input = document.querySelector('input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([],'empty.bin'));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  await click('Create');
  await page.waitFor('document.querySelector("[role=status]")?.textContent.includes("non-empty")',2000);
  assert.equal(await page.eval('sent.length'),sentBeforeEmpty);
  await page.eval(`(() => {
    const input = document.querySelector('input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(11*1024*1024+1)],'large.bin'));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  await click('Create');
  await page.waitFor('sent.at(-1).chunks === 45',5000);
  assert.deepEqual(await page.eval('sent.filter(r=>r.op!=="chunk").map(r=>r.op)'),['list','note','create','check','delete','list','create']);
  assert.equal(await page.eval('sent.filter(r=>r.op==="chunk").every((r,i)=>r.index===i && atob(r.bytes).length<=262144)'),true);
  assert.equal(await page.eval('injected.length'),1);
  // 60s popup lock timer firing during an active chunked upload must not abort it,
  // and must lock the ticket cleanly once the upload completes.
  await click('Back');
  await click('New Send');
  await page.eval(`(() => {
    const origSend = window.browser.runtime.sendNativeMessage;
    window.firedMidUpload = false;
    window.browser.runtime.sendNativeMessage = async (name, payload) => {
      if (payload.op === 'chunk' && payload.index === 2 && !window.firedMidUpload) {
        window.firedMidUpload = true;
        if (!window.capturedExpire) throw Error('missing 60s timer');
        window.capturedExpire();
      }
      return origSend(name, payload);
    };
  })()`);
  await page.eval(`(() => {
    const input = document.querySelector('input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(600*1024)],'slow.bin'));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  await click('Create');
  await page.waitFor('sent.at(-1).filename === "slow.bin" && window.firedMidUpload === true',5000);
  await page.waitFor('document.querySelector("[role=status]")?.textContent.includes("Vault locked after upload")',2000);
  assert.equal(await page.eval('sent.at(-1).chunks'),3);
  await page.eval('window.dispatchEvent(new Event("pagehide"))');
  assert.equal(await page.eval('document.body.innerText.includes("slow.bin")'),false);
  console.log('Shared Safari picker, Send copy, delete, large file, zero-byte, mid-upload timer and channel isolation passed');
} finally { await b.close(); }
process.exit(0);
