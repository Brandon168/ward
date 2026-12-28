// Ward's search text match, `text.includes(query)`, against the candidate's
// view and WASM module, over typed, narrowed, deleted and pasted queries.
// Pass another build's directory to check that one, e.g. an older candidate.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2] || 'dist/chromium');
const bw = await import(pathToFileURL(dir + '/bw.js').href);
const popup = readFileSync(dir + '/popup.js', 'utf8');
const start = popup.indexOf('const BATCH');
const view = popup.slice(start < 0 ? popup.indexOf('let scratch') : start, popup.indexOf('function moveRow('));
const KINDS = [[1, 'Logins'], [2, 'Notes'], [3, 'Cards'], [4, 'Identities']];
const core = bw.ward();
let calls = 0;
const counted = { ...core };
for (const k in core) if (typeof core[k] === 'function') counted[k] = (...a) => (calls++, core[k](...a));
const load = () => new Function('bw', 'typeOf', 'KINDS', view + ';return project')({ ward: () => counted }, i => i.type, KINDS);

let seed = 20420;
const random = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
const pieces = ['a', 'b', 'ab', 'aa', 'ba', ' ', '.', 'ß', 'é', 'e\u0301', 'ø', '日本', '本', '😀', '😁', '\u{10ffff}', '\ufffd', '\uffff',
  '\ud83d', '\ude00', '\0', 'example.com', 'https://', 'user0042', '\n', '\x7f', '\x80'];
const text = (n, odd) => { let s = ''; for (let k = random(n); k > 0; k--) s += pieces[random(pieces.length)]; return odd ? s : s.toWellFormed().replaceAll('\0', ''); };

function expected(vault, here, kind, query) {
  const hits = vault.filter(i => (!kind || i.type === kind) && i.text.includes(query));
  return [...hits.filter(i => here.includes(i)), ...hits.filter(i => !here.includes(i))];
}
let searches = 0;
function compare(view, vault, here, kind, query) {
  const groups = view(kind, query);
  if (!query) {
    const all = groups.at(-1)[1];
    if (kind) assert.deepEqual(all.map(i => i.id), vault.filter(i => i.type === kind && !here.includes(i)).map(i => i.id));
    else assert.equal(all.length + groups.slice(0, -1).reduce((n, g) => n + g[1].length, 0), vault.length);
    return;
  }
  searches++;
  const want = expected(vault, here, kind, query);
  assert.equal(groups.length, 1);
  assert.equal(groups[0][0], `${want.length} match${want.length === 1 ? '' : 'es'}`);
  assert.deepEqual(groups[0][1].map(i => i.id), want.map(i => i.id), JSON.stringify([kind, query]));
}
const project = load();
for (let round = 0; round < 60; round++) {
  const odd = round % 3 === 0, count = [0, 1, 2, 15, 16, 17, 300, 900][round % 8];
  const vault = Array.from({ length: count }, (_, id) => ({ id, type: 1 + random(4), text: text(random(12) ? 14 : 60, odd) }));
  if (round % 20 === 6) vault.push({ id: count, type: 1, text: 'é'.repeat(40000) + 'needle' });
  const here = vault.filter(i => i.type === 1 && !random(9));
  const recent = vault.filter(i => !here.includes(i)).slice(0, 5);
  const view = project(vault, here, recent, i => i.text, 'example.com');
  for (let word = 0; word < 12; word++) {
    const kind = random(2) ? 0 : 1 + random(4);
    const source = vault.length && random(4) ? vault[random(vault.length)].text : text(6, odd);
    const from = random(source.length + 1), query = source.slice(from, from + 1 + random(12));
    // By UTF-16 unit, so typing passes through half a surrogate pair.
    if (random(3)) for (let k = 1; k < query.length; k++) compare(view, vault, here, kind, query.slice(0, k));
    compare(view, vault, here, kind, query);
    for (let k = query.length - 1; k >= random(3); k--) compare(view, vault, here, kind, query.slice(0, k));
    if (!random(3)) compare(view, vault, here, 0, '');
    if (!random(3)) compare(view, vault, here, 1 + random(4), query);
    compare(view, vault, here, kind, 'needle');
  }
}
console.log(`Ward search parity ok (${searches} searches)`);

// Nothing of the vault or the query stays in WASM, and a keystroke costs a
// few calls however many items there are.
const secret = 'zebra-marker';
const vault = Array.from({ length: 2000 }, (_, id) => ({ id, type: 1, text: `mail ${id} user${id}@example.com https://mail${id}.example.com/login ${secret}` }));
const run = load()(vault, [], [], i => i.text, '');
const clean = () => {
  const memory = Buffer.from(core.memory.buffer);
  for (const s of [secret, 'example.com', 'user1']) assert.equal(memory.indexOf(s), -1, s + ' left in WASM memory');
};
let most = 0;
for (const q of ['z', 'ze', secret, 'user1', 'user19', 'user199', 'user19', 'no such item', '']) {
  calls = 0;
  run(0, q);
  most = Math.max(most, calls);
  clean();
}
console.log(`2,000 items: at most ${most} WASM calls a keystroke, WASM memory ${core.memory.buffer.byteLength / 1024} KiB`);
if (!process.argv[2]) assert.ok(most < 32, 'search is batched');
