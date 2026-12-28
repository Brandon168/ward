// Reproduce ward-blood-check.mjs's 2,000-item, *synchronous* search probe on both arms.
// This is an additional diagnostic. The real Vaultwarden path always has to pass first.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DIRECT_BATCHES } from './ward-parity-gate.mjs';

// Inspect already-loaded modules after the toolbar timings. Fetching or instantiating the expected module here
// would allow an entirely JS popup to pass. Do not enable the debugger while timing an interaction.
// Ward Blood ends each document's module with a random tag (blood/site.js): one custom section of 9 bytes, an empty name
// and 8 random ones. Drop exactly that. Every other byte still has to match the built file.
export const untagged = bytes => {
  const at = bytes.length - 11;
  return at > 8 && bytes[at] === 0 && bytes[at + 1] === 9 && bytes[at + 2] === 0 ? bytes.subarray(0, at) : bytes;
};

export async function loadedWasm(pg) {
  const ids = [];
  const off = pg.on('Debugger.scriptParsed', e => {
    if (e.scriptLanguage === 'WebAssembly') ids.push(e.scriptId);
  });
  await pg.send('Debugger.enable');
  off();
  const modules = [];
  for (const scriptId of ids) {
    const { bytecode } = await pg.send('Debugger.getScriptSource', { scriptId });
    const bytes = Buffer.from(bytecode, 'base64');
    assert(bytes.length, 'missing compiled WASM');
    modules.push(createHash('sha256').update(untagged(bytes)).digest('hex'));
  }
  await pg.send('Debugger.disable');
  return modules;
}

// Same fake account, ordering, 1 in 10 Bank names and text transitions as the candidate's original single sample.
// A second disposable profile keeps this in-memory fixture out of all real-vault measurements.
async function seed() {
  const list = Array.from({ length: 2000 }, (_, n) => ({
    a: 'v', id: String(n), name: (n % 10 ? 'Mail ' : 'Bank ') + n,
    username: 'user' + String(n).padStart(4, '0'), password: 'test', uris: ['https://example.com/'],
  }));
  await chrome.storage.local.set({ accounts: [{ id: 'v', server: 'https://vault.example', label: 'Test',
    email: 'demo@example.com', lastSync: Date.now() }] });
  await chrome.storage.session.set({ 'v:key': btoa(String.fromCharCode(...new Uint8Array(64))), 'v:list': JSON.stringify(list) });
}

function run(cycles) {
  const q = document.querySelector('#search'), results = {};
  if (document.activeElement !== q || q.value !== '') throw Error('direct fixture search not ready');
  for (let n = 0; n < cycles; n++) for (const text of ['b', 'bank', 'user0042', 'zzz', '']) {
    const start = performance.now();
    q.value = text;
    q.dispatchEvent(new Event('input'));
    document.querySelector('.list').offsetHeight;
    const ms = performance.now() - start;
    const first = document.querySelector('.list .item');
    const group = document.querySelector('.list .group')?.textContent;
    const expected = text === '' ? 'All items · 2000' : text === 'user0042' ? '1 match' : '200 matches';
    if (text === 'zzz') {
      if (first || document.querySelector('.list .empty')?.textContent !== 'Nothing matches.') throw Error('wrong empty state');
    } else if (group !== expected || first?.querySelector('.info b')?.textContent !== (text === 'user0042' ? 'Mail 42' : 'Bank 0') ||
      first.querySelector('.info small')?.textContent !== (text === 'user0042' ? 'user0042' : 'user0000')) {
      throw Error('wrong direct result for ' + text);
    }
    (results[text || 'clear'] ??= []).push(Math.round(ms * 1000) / 1000);
  }
  return results;
}

export async function directSearch(launch, args, build, isWorker) {
  const browser = await launch({ extensions: [build.dir], args });
  try {
    const worker = await browser.waitTarget(isWorker);
    const url = new URL(build.popup, new URL('/', worker.url)).href;
    const setup = await browser.newPage(url);
    await setup.waitFor('!!document.querySelector("form")');
    await setup.eval(`(${seed})()`);
    const pg = await browser.newPage(url, { before: async s => {
      await s.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 580, deviceScaleFactor: 1, mobile: false });
      await s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    } });
    await pg.waitFor('!!document.querySelector("#search")');
    return await pg.eval(`(${run})(${9 * DIRECT_BATCHES})`);
  } finally { await browser.close(); }
}
