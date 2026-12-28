import { untagged } from './ward-parity-search.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BASE, PACKAGE, DIRECT, DIRECT_BATCHES, ROUNDS, combine, KEYS, MOTION, PATHS, extensionId, directMetrics, schedule, sidesOf, signedRank, bounds, slowTail, resolution, compare, judge } from './ward-parity-gate.mjs';

function example(pairs = 18) {
  const run = {
    id: 'new', base: BASE, pairs, browser: 'Chromium', system: { os: 'linux' }, pss: true, fixtures: { 500: 'small', 2000: 'large' },
    builds: { base: { id: 'ward', sha256: PACKAGE, version: '0.25.6' }, control: { id: 'ward', sha256: PACKAGE, version: '0.25.6' }, candidate: { id: 'ward', sha256: 'b', version: '0.26' } },
  };
  const samples = schedule(pairs, sidesOf(run)).map((slot, i) => ({
    slot, position: i + 1, run: run.id, fixture: run.fixtures[slot.items], digest: run.builds[slot.side].sha256,
    state: {
      items: slot.items, browser: run.browser, warmWorker: 'warm' + i, coldWorker: 'cold' + i, stopped: true,
      extensionId: 'ward', version: run.builds[slot.side].version, wasm: [],
      inputPhaseMs: Object.fromEntries(KEYS.map(({ path }) => [path, 2])),
      documentStart: true, visible: true, locked: true, typed: KEYS.length * ROUNDS, fills: 2 * ROUNDS,
      scripts: [{ bytes: 1, ward: true }], frames: Object.fromEntries(MOTION.map(p => [p, 24])),
    },
    values: { ...Object.fromEntries(PATHS.map(p => [p, /\.(cls|longFrames|longestMs|dropped)$/.test(p) ? 0 : 1])),
      'popup.browserPssKiB': 1, 'page.browserPssKiB': 1, 'popup.clickVisibleMs': 2 },
  }));
  for (const s of samples.filter(s => s.slot.items === 2000)) {
    s.state.direct = Object.fromEntries(DIRECT.map(q => [q, Array(9 * DIRECT_BATCHES).fill(1)]));
    Object.assign(s.values, directMetrics(s.state.direct));
  }
  return { run, samples };
}

test('target the intended extension even if Chrome runs another background.js', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.equal(extensionId(m.key, '/any/build'), 'nnejaecbmnadljdpinaljbdpfcoocain');
  assert.notEqual(extensionId(undefined, '/build/a'), extensionId(undefined, '/build/b'));
  const { run, samples } = example();
  samples[1].state.extensionId = 'other';
  assert.throws(() => judge(run, samples), /wrong extension/);
});

const candidates = (samples, items) => samples.filter(s => s.slot.side === 'candidate' && (!items || s.slot.items === items));
// Repeatable noise of about +-size
const noise = (seed, size) => () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5) * 2 * size;

test('every order of the three builds appears equally often, exact ties pass', () => {
  for (const n of [0, -6, 1, 4, 0.5, NaN, Infinity]) assert.throws(() => schedule(n, ['base', 'control', 'candidate']));
  const orders = Map.groupBy(schedule(18, ['base', 'control', 'candidate']), s => `${s.items}/${s.pair}`);
  const count = Map.groupBy(orders.values(), o => o.map(s => s.side).join());
  assert.deepEqual([...count.values()].map(v => v.length), Array(6).fill(6));
  const { run, samples } = example();
  const report = judge(run, samples);
  assert.equal(report.decision, 'pass');
  assert.equal(report.candidate.rows.length, 2 * (PATHS.length + 2) + 2 * DIRECT.length);
  assert.equal(KEYS.length, 30);
  assert.equal(judge(...Object.values(example(6))).decision, 'unknown', 'too few pairs cannot pass');
});

test('exact statistics', () => {
  assert.equal(signedRank([1, 2, 3, 4, 5]), 1 / 32);
  assert.equal(signedRank([-1, 2, 3, 4, 5]), 2 / 32);
  assert.equal(signedRank([0, 0, 0]), 1);
  assert.deepEqual(bounds([1, 2, 3, 4]), { low: -Infinity, mid: 2.5, high: Infinity });
  const { low, high } = bounds([1, 2, 3, 4, 5]); // five equal signs is the first p under 0.05
  assert.deepEqual([low, high], [1, 5]);
  assert.equal(slowTail([1, 1, 1, 1], [1, 1, 9, 9]), 1 / 4);
});

test('one key reliably slower by 0.05 ms only at 2,000 is slower, despite faster other paths', () => {
  const { run, samples } = example(24);
  const jitter = noise(7, 0.03);
  for (const s of candidates(samples)) {
    s.values['popup.clickVisibleMs'] /= 1.5;
    s.values['search.bank.type1.workMs'] += jitter() + (s.slot.items === 2000 ? 0.05 : 0);
  }
  const { decision, control, candidate } = judge(run, samples);
  assert.equal(decision, 'slower');
  assert.deepEqual(candidate.slower, ['2000/search.bank.type1.workMs']);
  assert.deepEqual([control.slower, control.unknown, candidate.unknown], [[], [], []]);
});

test('too noisy to tell is unknown, never a match or a pass', () => {
  for (const side of ['control', 'candidate']) {
    const { run, samples } = example();
    for (const { slot, values } of samples) {
      values['unlock.visibleMs'] = 200 + (slot.side === side ? (slot.pair % 2 ? slot.pair : -slot.pair) * 3 : 0);
    }
    const report = judge(run, samples);
    assert.equal(report.decision, 'unknown', 'a control that cannot clear itself clears nothing');
    assert.deepEqual(report[side].unknown, ['500/unlock.visibleMs', '2000/unlock.visibleMs']);
  }
});

test('identical builds rarely fail, over 40 noisy synthetic runs', () => {
  const jitter = noise(11, 1);
  let failed = 0;
  for (let i = 0; i < 40; i++) {
    const paths = new Map(Array.from({ length: 216 }, (_, p) => [`500/page.taskMs${p}`,
      { base: Array.from({ length: 18 }, () => 20 + jitter()), other: Array.from({ length: 18 }, () => 20 + jitter()) }]));
    if (compare(paths).slower.length) failed++;
  }
  assert(failed <= 5, `${failed} of 40`);
});

test('slow every other time and repeated dropped frames are not a match, one added byte is slower', () => {
  const { run, samples } = example(24);
  candidates(samples, 500).forEach((s, i) => { if (i % 2) s.values['menu.warm.fillMs'] += 5; });
  candidates(samples, 2000).slice(0, 2).forEach(s => { s.values['settings.open.dropped'] = 1; });
  let { candidate } = judge(run, samples);
  assert.deepEqual([candidate.slower, candidate.unknown], [[], ['500/menu.warm.fillMs', '2000/settings.open.dropped']]);
  for (const s of candidates(samples)) { s.values['page.scriptBytes']++; s.values['page.allScriptBytes']++; s.state.scripts[0].bytes++; }
  ({ candidate } = judge(run, samples));
  for (const items of [500, 2000]) assert(candidate.slower.includes(`${items}/page.scriptBytes`));
});

test('rounds: middle time, worst dropped frame', () => {
  assert.deepEqual(combine([{ 'popup.listMs': 9, 'menu.warm.dropped': 0 }, { 'popup.listMs': 1, 'menu.warm.dropped': 2 },
    { 'popup.listMs': 2, 'menu.warm.dropped': 0 }]), { 'popup.listMs': 2, 'menu.warm.dropped': 2 });
});

test('the demanded resolution follows the metric', () => {
  assert.equal(resolution('popup.clickVisibleMs', 340), 1000 / 120);
  assert.equal(resolution('search.zzz.type1.workMs', 2), 0.5);
  assert.equal(resolution('direct.b.worstMs', 20), 1);
  assert.equal(resolution('page.scriptBytes', 39471), 0);
  assert.equal(resolution('popup.heapBytes', 1000), 20);
});

test('reject incomplete, stale, misordered and non-finite evidence on either side', () => {
  const { run, samples } = example();
  assert.throws(() => judge(run, []));
  assert.throws(() => judge(run, samples.slice(0, -1)));
  assert.throws(() => judge(run, samples.toReversed()));
  assert.throws(() => judge({ ...run, base: 'HEAD' }, samples));
  for (const i of [0, 1]) for (const mutate of [
    s => s.run = 'stale', s => s.fixture = 'large', s => s.digest = 'stale', s => s.state.browser = 'other',
    s => s.state.items = 0, s => s.state.typed--, s => s.state.stopped = false, s => s.state.coldWorker = s.state.warmWorker,
    s => s.state.warmWorker = 'warm6', s => s.state.version = 'wrong', s => s.values['popup.clickVisibleMs'] = 0.5,
    s => s.state.frames['menu.cold'] = 0, s => s.state.visible = false, s => s.state.locked = false,
    s => s.state.scripts = [], s => s.state.scripts[0].ward = false, s => delete s.state.inputPhaseMs['search.bank.type1'],
    s => s.state.fills--, s => s.state.documentStart = false,
    s => s.values['popup.scriptMs'] = 0, s => s.values['popup.cls'] = NaN, s => s.values['popup.browserPssKiB'] = null,
    s => s.values['page.loadMs'] = Infinity, s => delete s.values['search.zzz.back0.visibleMs'],
  ]) {
    const bad = structuredClone(samples);
    mutate(bad[i]);
    assert.throws(() => judge(run, bad), mutate.toString());
  }
});

test('separate browser scripts and still block increased total page code', () => {
  const { run, samples } = example();
  for (const s of samples) {
    s.state.scripts.push({ bytes: 10, ward: false });
    s.values['page.allScriptBytes'] += 10;
  }
  assert.equal(judge(run, samples).decision, 'pass');
  for (const s of candidates(samples, 500)) {
    s.state.scripts.push({ bytes: 1, ward: false });
    s.values['page.allScriptBytes']++;
  }
  assert.deepEqual(judge(run, samples).candidate.slower, ['500/page.allScriptBytes']);
});

test('require the requested module in every real candidate popup and all direct samples', () => {
  const { run, samples } = example();
  run.expectedWasm = 'expected';
  assert.throws(() => judge(run, samples), /WASM missing/);
  for (const s of samples.filter(s => s.slot.side === 'candidate')) s.state.wasm.push('expected');
  assert.equal(judge(run, samples).decision, 'pass');
  for (const { state, values } of candidates(samples, 2000)) {
    state.direct.bank.fill(1.2);
    Object.assign(values, directMetrics(state.direct));
  }
  assert.deepEqual(judge(run, samples).candidate.slower, ['2000/direct.bank.workMs', '2000/direct.bank.worstMs']);
  const direct = samples.findLast(s => s.slot.items === 2000);
  direct.state.direct.zzz.pop();
  assert.throws(() => judge(run, samples), /direct search zzz/);
  direct.state.direct.zzz.length = 9 * DIRECT_BATCHES;
  assert.throws(() => judge(run, samples), /direct search zzz/);
});

test('reject remote endpoints and existing output directories before connecting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ward-parity-test-'));
  try {
    const cli = (server, out) => execFileSync(process.execPath,
      [join(import.meta.dirname, 'ward-parity.mjs'), '--control', '--server', server, '--out', out], { stdio: 'pipe' });
    assert.throws(() => cli('https://example.com', join(dir, 'new')), /loopback/);
    assert.throws(() => cli('http://127.0.0.1:8099', dir), /EEXIST/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the WASM audit ignores only the tag of a document (#2042)', () => {
  const built = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, 2, 0, 7]), tag = Buffer.from([0, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(untagged(built), built);
  assert.deepEqual(untagged(Buffer.concat([built, tag])), built);
  const changed = Buffer.from(built);
  changed[11] = 8;
  assert.notDeepEqual(untagged(Buffer.concat([changed, tag])), built);
  assert.notDeepEqual(untagged(Buffer.concat([built, tag, tag])), built);
});
