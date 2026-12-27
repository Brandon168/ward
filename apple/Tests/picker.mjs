// Shared Blood bundle plus the Safari adapter. Only the browser transport is
// substituted. Documents, event handling, local WASM and script ordering are real.
import {launch} from '../../scripts/cdp.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const web = new URL('../.build/Safari/',import.meta.url);
const adapter = readFileSync(new URL('safari.js',web),'utf8');
const before = `
  window.calls = [];
  window.browser = {
    tabs:{query:async()=>[{id:7,url:'https://example.org/'}]},
    scripting:{executeScript:async o=>[{result:{tokens:['cc-number','address-line1']}}]},
    runtime:{sendNativeMessage:async (name,payload)=>{
      calls.push(payload.action);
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
  const page = await b.newPage(new URL('index.html',web).href,{before:p=>p.send('Page.addScriptToEvaluateOnNewDocument',{source:before})});
  await page.waitFor('document.querySelector("input[type=password]")',3000);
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
  console.log('Shared Safari picker passed');
} finally { await b.close(); }
process.exit(0);
