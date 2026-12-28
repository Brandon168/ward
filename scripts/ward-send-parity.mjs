#!/usr/bin/env node
// Paired comparison of the Send screens, which 0.25.6 does not have, against a packed 0.26.0. Same rules as
// ward-parity.mjs: every block runs the reference, an identical copy of it and the candidate, in rotating order, in
// fresh browsers on one machine, and ward-parity-gate.mjs judges the paired differences.
// Synthetic vaults on a dedicated throwaway loopback Vaultwarden only.
//   node scripts/ward-send-parity.mjs --base DIR --candidate DIR --server http://127.0.0.1:PORT --out NEW_DIR [--pairs 30]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { launch, sleep } from './cdp.mjs';
import { PAGE, startFront, VAULT } from './testfront.mjs';
import { ROUNDS, SIZES, combine, compare, schedule } from './ward-parity-gate.mjs';
import * as bw from '../bw.js';

const STEPS = ['open', 'newText', 'createText', 'list', 'revokeText', 'newFile', 'createFile', 'revokeFile', 'note', 'noteCopy'];
const PATHS = [...STEPS.flatMap(s => [`send.${s}.visibleMs`, `send.${s}.workMs`]),
  'send.start.scriptMs', 'send.browserCpuMs', 'send.opened.heapBytes', 'send.opened.browserPssKiB', 'send.heapBytes', 'send.browserPssKiB'];
const HALF_FRAME = 1000 / 60 / 2; // the gate's demand on anything only seen on frames. Fixed before any run.
const MASTER = 'correct horse battery staple 42'; // synthetic perf.mjs fixture
const NOTE = 'Sendable note', BODY = 'Synthetic text to share';

function digest(dir, path = '') {
  return readdirSync(join(dir, path), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1).flatMap(e => {
    const file = join(path, e.name);
    return e.isDirectory() ? digest(dir, file) : [[file, createHash('sha256').update(readFileSync(join(dir, file))).digest('hex')]];
  });
}
const sha = dir => createHash('sha256').update(JSON.stringify(digest(dir))).digest('hex');
const counters = async s => Object.fromEntries((await s.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
const work = m => 1000 * (m.ScriptDuration + m.LayoutDuration + m.RecalcStyleDuration);
const processes = async b => (await b.send('SystemInfo.getProcessInfo')).processInfo;
const pss = async b => (await processes(b)).reduce((sum, p) => {
  const kib = Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p.id}/smaps_rollup`, 'utf8'))?.[1]);
  assert(kib > 0, 'missing process PSS');
  return sum + kib;
}, 0);
const heap = async q => { await q.send('HeapProfiler.collectGarbage'); return (await counters(q)).JSHeapUsedSize; };

// In the popup. A step ends when what it leads to has been on screen for a whole frame, counted from the trusted press.
function binding() {
  const t = globalThis.sendTest = { downs: 0 };
  const shown = e => {
    if (!e || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  t.find = label => [...document.querySelectorAll('button')].find(b => (b.title || b.textContent.trim()) === label && !b.disabled && shown(b));
  t.point = label => {
    const b = label === 'note' ? [...document.querySelectorAll('.list .item')].find(shown) : t.find(label);
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    return b.contains(document.elementFromPoint(x, y)) ? { x, y, downs: t.downs } : null;
  };
  addEventListener('pointerdown', e => { if (e.isTrusted) { t.down = performance.now(); t.downs++; } }, true);
  const frame = () => new Promise(requestAnimationFrame);
  t.until = async (check, downs) => { // the press can arrive before this call does
    const end = performance.now() + 20000;
    while (performance.now() < end) {
      await frame();
      if (t.downs === downs || !check()) continue;
      await frame();
      if (check()) return performance.now() - t.down;
    }
    throw Error('timeout: ' + check + ' | ' + document.body.innerText.slice(0, 300));
  };
  t.shown = shown;
  t.text = s => [...document.querySelectorAll('p, b, h1, h2')].some(e => e.textContent === s && shown(e));
}

async function popup(b, url, isWorker) {
  const seen = new Set((await b.targets()).map(t => t.targetId));
  const sw = await b.attach((await b.waitTarget(isWorker)).targetId);
  await sw.eval('chrome.action.openPopup().then(() => 1)');
  await b.send('Target.detachFromTarget', { sessionId: sw.sessionId });
  const q = await b.attach((await b.waitTarget(t => t.url === url && !seen.has(t.targetId))).targetId);
  await q.send('Performance.enable');
  await q.waitFor("!!document.querySelector('#search') && document.querySelectorAll('.list .item').length > 3", 8000);
  await q.eval(`(${binding})()`);
  await sleep(700);
  return q;
}

async function measure(dir, front, fixture) {
  const b = await launch({ extensions: [dir], args: [...front.args, '--no-proxy-server'] });
  try {
    const isWorker = t => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain');
    const url = new URL('popup.html', (await b.waitTarget(isWorker)).url).href;
    const page = await b.newPage(url);
    await page.waitFor("document.querySelectorAll('form input').length >= 3", 8000);
    await page.eval(`document.querySelector('form input').value = '${VAULT}';
      document.querySelector('input[type=email]').value = '${fixture.email}';
      document.querySelector('input[type=password]').value = '${MASTER}';
      [...document.querySelectorAll('button')].find(b => b.textContent === 'Log in').click()`);
    await page.waitFor("document.querySelectorAll('.list .item').length > 3", 30000);
    await b.newPage(PAGE); // the popup belongs to a page
    await page.close();
    await sleep(1000);
    const rounds = [];
    for (let n = 0; n < ROUNDS; n++) {
      const before = new Map((await processes(b)).map(p => [p.id, p.cpuTime]));
      const q = await popup(b, url, isWorker), one = {};
      one['send.start.scriptMs'] = 1000 * (await counters(q)).ScriptDuration;
      const step = async (name, label, check) => {
        const { x, y, downs } = await q.waitFor(`sendTest.point(${JSON.stringify(label)})`, 8000);
        const start = work(await counters(q));
        const visible = q.eval(`sendTest.until(() => ${check}, ${downs})`);
        await q.click(x, y);
        const ms = await visible;
        if (name) Object.assign(one, { [`send.${name}.visibleMs`]: ms, [`send.${name}.workMs`]: work(await counters(q)) - start });
        assert.equal(await q.eval("document.querySelector('.err')?.textContent || ''"), '');
      };
      const button = label => `!!sendTest.find('${label}')`, none = "sendTest.text('No Sends yet.')";
      const revoke = async name => {
        await step(null, 'Revoke', button('Revoke link'));
        await step(name, 'Revoke link', none);
      };
      await step('open', 'Send', none);
      one['send.opened.heapBytes'] = await heap(q);
      one['send.opened.browserPssKiB'] = await pss(b);
      await step('newText', 'New text', "sendTest.shown(document.querySelector('textarea'))");
      await q.eval(`document.querySelector('form input').value = 'Text'; document.querySelector('textarea').value = '${BODY}';
        document.querySelector('form input[type=password]').value = 'synthetic'; 0`);
      await step('createText', 'Create Send', button('Copy link'));
      await step('list', 'All Sends', `${button('Copy link')} && ${button('New text')}`);
      await revoke('revokeText');
      await step('newFile', 'New file', "sendTest.shown(document.querySelector('input[type=file]'))");
      await q.eval(`{ const f = document.querySelector('input[type=file]'), d = new DataTransfer();
        d.items.add(new File([new Uint8Array(1048576)], 'sample.bin')); f.files = d.files; f.dispatchEvent(new Event('change')); }`);
      await step('createFile', 'Create Send', button('Copy link'));
      await step(null, 'All Sends', `${button('Copy link')} && ${button('New text')}`);
      await revoke('revokeFile');
      await step(null, 'Back to vault', "document.querySelectorAll('.list .item').length > 3");
      await q.clickSel('#search');
      for (const c of 'sendable') await q.type(c);
      await q.waitFor(`document.querySelectorAll('.list .item').length === 1 && document.querySelector('.list .item b').textContent === '${NOTE}'`, 5000);
      await step('note', 'note', button('Send a copy'));
      await step('noteCopy', 'Send a copy', `document.querySelector('textarea')?.value === '${BODY}'`);
      const cpu = (await processes(b)).reduce((sum, p) => sum + p.cpuTime - (before.get(p.id) ?? 0), 0);
      one['send.browserCpuMs'] = Math.round(cpu * 1e6) / 1000;
      one['send.heapBytes'] = await heap(q);
      one['send.browserPssKiB'] = await pss(b);
      rounds.push(one);
      // Ward reopens where it was left. Leave it at the whole list, so every round starts the same.
      await step(null, 'Cancel', "!!document.querySelector('#search')");
      await q.clickSel('#search');
      await q.eval("document.querySelector('#search').select()");
      await q.key('Backspace', 'Backspace', 8);
      await q.waitFor("document.querySelectorAll('.list .item').length > 3", 5000);
      await sleep(300);
      await q.close();
      await sleep(200);
    }
    const values = combine(rounds);
    assert.deepEqual(Object.keys(values).sort(), [...PATHS].sort(), 'missing or unjudged path');
    for (const [path, v] of Object.entries(values)) assert(Number.isFinite(v) && v > 0, 'invalid ' + path);
    return { values, rounds };
  } finally { await b.close(); }
}

const { values: args } = parseArgs({ options: { base: { type: 'string' }, candidate: { type: 'string' },
  server: { type: 'string' }, out: { type: 'string' }, pairs: { type: 'string', default: '30' } } });
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(args.server), 'specify a dedicated throwaway loopback Vaultwarden');
const pairs = Number(args.pairs), sides = ['base', 'control', 'candidate'], slots = schedule(pairs, sides);
mkdirSync(args.out);
const tmp = mkdtempSync(join(tmpdir(), 'ward-send-'));
process.env.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
let front, code = 2;
try {
  const dirs = {}, builds = {};
  for (const side of sides) {
    dirs[side] = join(tmp, side);
    cpSync(side === 'candidate' ? args.candidate : args.base, dirs[side], { recursive: true });
    builds[side] = sha(dirs[side]);
    assert.equal(JSON.parse(readFileSync(join(dirs[side], 'manifest.json'))).version, '0.26.0', side);
  }
  assert.equal(builds.base, builds.control);
  assert.notEqual(builds.base, builds.candidate);
  const fixtures = {};
  for (const items of SIZES) {
    const email = execFileSync(process.execPath, [join(import.meta.dirname, 'perf.mjs'), '--make-vault', '--server', args.server, '--items', String(items)],
      { encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    assert.match(email, /^perf-\d+@example\.com$/);
    const { userKey, tokens } = await bw.login(args.server, email, MASTER, randomUUID());
    await bw.saveCipher({ server: args.server, tokens }, userKey, null, { type: 2, name: NOTE, notes: BODY });
    fixtures[items] = { email };
  }
  front = await startFront({ upstream: args.server });
  writeFileSync(join(args.out, 'run.json'), JSON.stringify({ started: new Date(), builds, pairs, paths: PATHS }, null, 2));
  const samples = [];
  for (const slot of slots) {
    console.error('Send', `${slot.items}-${slot.pair}-${slot.side}`);
    const sample = { slot, ...await measure(dirs[slot.side], front, fixtures[slot.items]) };
    writeFileSync(join(args.out, `${slot.items}-${slot.pair}-${slot.side}.json`), JSON.stringify(sample));
    samples.push(sample);
  }
  for (const side of sides) assert.equal(sha(dirs[side]), builds[side], 'build changed during comparison');
  const report = {};
  for (const other of ['control', 'candidate']) {
    const paths = new Map(SIZES.flatMap(items => PATHS.map(path => {
      const of = side => samples.filter(s => s.slot.items === items && s.slot.side === side)
        .sort((x, y) => x.slot.pair - y.slot.pair).map(s => s.values[path]);
      return [`${items}/${path}`, { base: of('base'), other: of(other) }];
    })));
    const { rows } = compare(paths);
    for (const row of rows) if (row.path.endsWith('.visibleMs')) {
      row.limit = HALF_FRAME;
      if (row.verdict !== 'slower') row.verdict = row.bound.high > row.limit ? 'unknown' : 'match';
    }
    const list = v => rows.filter(r => r.verdict === v).map(r => `${r.items}/${r.path}`);
    report[other] = { rows, slower: list('slower'), unknown: list('unknown') };
    console.log(`${other === 'control' ? 'Same build' : 'Candidate'} Send: ${list('match').length}/${rows.length} match, ${list('slower').length} slower, ${list('unknown').length} unknown`);
    for (const v of ['slower', 'unknown']) if (list(v).length) console.log(`  ${v}: ${list(v).join(', ')}`);
  }
  const { control, candidate } = report, clean = !control.slower.length && !control.unknown.length;
  report.decision = candidate.slower.length ? 'slower' : clean && !candidate.unknown.length ? 'pass' : 'unknown';
  writeFileSync(join(args.out, 'report.json'), JSON.stringify(report, null, 2));
  console.log('Send decision: ' + report.decision);
  code = report.decision === 'pass' ? 0 : 1;
} catch (e) { console.error(e.stack); }
finally { front?.close(); rmSync(tmp, { recursive: true, force: true }); }
process.exit(code);
