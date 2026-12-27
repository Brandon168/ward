import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BASE, PACKAGE, DIRECT, KEYS, MOTION, PATHS, extensionId, directMetrics, schedule, judge } from './ward-parity-gate.mjs';

function example(pairs = 4) {
  const run = {
    id: 'new', base: BASE, pairs, browser: 'Chromium', system: { os: 'linux' }, pss: true, fixtures: { 500: 'small', 2000: 'large' },
    builds: { base: { id: 'ward', sha256: PACKAGE, version: '0.25.6' }, candidate: { id: 'ward', sha256: 'b', version: '0.26' } },
  };
  const samples = schedule(pairs).map((slot, i) => ({
    slot, position: i + 1, run: run.id, fixture: run.fixtures[slot.items], digest: run.builds[slot.side].sha256,
    state: {
      items: slot.items, browser: run.browser, warmWorker: 'warm' + i, coldWorker: 'cold' + i, stopped: true,
      extensionId: 'ward', version: run.builds[slot.side].version, wasm: [],
      inputPhaseMs: Object.fromEntries(KEYS.map(({ path }) => [path, 2])),
      documentStart: true, visible: true, locked: true, typed: KEYS.length, fills: 2,
      scripts: [{ bytes: 1, ward: true }], frames: Object.fromEntries(MOTION.map(p => [p, 24])),
    },
    values: { ...Object.fromEntries(PATHS.map(p => [p, /\.(cls|longFrames|longestMs|dropped)$/.test(p) ? 0 : 1])),
      'popup.browserPssKiB': 1, 'page.browserPssKiB': 1, 'popup.clickVisibleMs': 2 },
  }));
  for (const s of samples.filter(s => s.slot.items === 2000)) {
    s.state.direct = Object.fromEntries(DIRECT.map(q => [q, Array(9).fill(1)]));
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

test('balanced order restarts at each size, exact ties pass', () => {
  for (const n of [0, -2, 1, 3, 0.5, NaN, Infinity]) assert.throws(() => schedule(n));
  const { run, samples } = example();
  assert.equal(samples.map(s => s.slot.side[0]).join(''), 'bccbbccbbccbbccb');
  const report = judge(run, samples);
  assert.equal(report.decision, 'pass');
  assert.equal(report.rows.length, 2 * (PATHS.length + 2) + 2 * DIRECT.length);
  assert.equal(KEYS.length, 30);
});

test('one key regressing 0.001 ms only at 2,000 is blocked despite faster other paths', () => {
  const { run, samples } = example();
  for (const s of samples.filter(s => s.slot.side === 'candidate')) {
    s.values['popup.clickVisibleMs'] /= 2;
    s.values['search.bank.type1.workMs'] = s.slot.items === 500 ? 0.01 : 1.001;
  }
  const result = judge(run, samples);
  assert.deepEqual(result.blocked, ['2000/search.bank.type1.workMs']);
  assert.deepEqual(result.consistent, result.blocked);
});

test('paired regression cannot hide in identical marginal distributions', () => {
  const { run, samples } = example();
  for (const { slot, values } of samples) if (slot.items === 500) {
    values['menu.cold.openMs'] = (slot.side === 'base' ? slot.pair : slot.pair % 4 + 1) / 4;
  }
  const row = judge(run, samples).rows.find(r => r.path === 'menu.cold.openMs');
  assert.deepEqual(row.deltas, [0.25, 0.25, 0.25, -0.75]);
  assert.deepEqual(row.reasons, ['paired median']);
});

test('a worse tail and an isolated dropped frame both block', () => {
  const { run, samples } = example(10);
  samples[1].values['menu.warm.fillMs'] += 0.1;
  samples.at(-2).values['settings.open.dropped'] = 1;
  const result = judge(run, samples);
  assert.deepEqual(result.blocked, ['500/menu.warm.fillMs', '2000/settings.open.dropped']);
  assert.deepEqual(result.rows.find(r => r.path === 'menu.warm.fillMs').reasons, ['p95']);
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
    s => s.state.warmWorker = 'warm4', s => s.state.version = 'wrong', s => s.values['popup.clickVisibleMs'] = 0.5,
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
  samples[1].state.scripts.push({ bytes: 1, ward: false });
  samples[1].values['page.allScriptBytes']++;
  assert.deepEqual(judge(run, samples).blocked, ['500/page.allScriptBytes']);
});

test('require the requested module in every real candidate popup and all nine direct samples', () => {
  const { run, samples } = example();
  run.expectedWasm = 'expected';
  assert.throws(() => judge(run, samples), /WASM missing/);
  for (const s of samples.filter(s => s.slot.side === 'candidate')) s.state.wasm.push('expected');
  assert.equal(judge(run, samples).decision, 'pass');
  const direct = samples.at(-2);
  direct.state.direct.bank.fill(1.2);
  Object.assign(direct.values, directMetrics(direct.state.direct));
  assert.deepEqual(judge(run, samples).blocked, ['2000/direct.bank.workMs', '2000/direct.bank.worstMs']);
  direct.state.direct.zzz.pop();
  assert.throws(() => judge(run, samples), /direct search zzz/);
  direct.state.direct.zzz.length = 9;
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
