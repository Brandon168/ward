// A separate, zero-margin comparison. Never infer the set of paths from what a run happened to return.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const BASE = 'f7c2521c991938307d3e4f2a61d3b81846138487';
export const PACKAGE = '5a68d42a0f9205443445512ce29bb6f3cc351bee5bb75271902acc4f24f49ec0';
export const SIZES = [500, 2000];
export const KEYS = ['bank', 'user0042', 'zzz'].flatMap(word => {
  const steps = [];
  for (let i = 1; i <= word.length; i++) steps.push({ path: `search.${word}.type${i}`, query: word.slice(0, i) });
  for (let i = word.length - 1; i >= 0; i--) steps.push({ path: `search.${word}.back${i}`, query: word.slice(0, i), back: true });
  return steps;
});
export const MOTION = ['settings.open', 'settings.back', 'menu.warm', 'menu.cold'];
export const DIRECT = ['b', 'bank', 'user0042', 'zzz', 'clear'];
const metrics = (prefix, names) => names.map(name => `${prefix}.${name}`);
const costs = ['scriptMs', 'layoutMs', 'taskMs', 'heapBytes', 'browserCpuMs'];
export const PATHS = [
  'login.visibleMs', 'unlock.visibleMs',
  ...metrics('popup', ['clickVisibleMs', 'visibleMs', 'listMs', 'fcpMs', 'clickFcpMs', 'cls', 'longFrames', 'longestMs', ...costs]),
  ...metrics('page', ['loadMs', 'scriptBytes', 'allScriptBytes', ...costs]),
  ...KEYS.flatMap(({ path }) => metrics(path, ['workMs', 'visibleMs'])),
  ...['menu.warm', 'menu.cold'].flatMap(path => metrics(path, ['openMs', 'visibleMs', 'fillMs'])),
  ...MOTION.flatMap(path => metrics(path, ['dropped', 'worstMs', 'cls'])),
];
const zero = new Set(['popup.cls', 'popup.longFrames', ...MOTION.map(p => p + '.dropped')]);
const canBeZero = path => zero.has(path) || path.endsWith('.cls') || path === 'popup.longestMs';

// Chromium encodes the first 128 bits of the public key digest (or the absolute unpacked path for
// keyless builds) with a..p for 0..f. Browser components can also have a worker named background.js.
export function extensionId(key, canonicalPath) {
  const input = key ? Buffer.from(key, 'base64') : canonicalPath;
  return createHash('sha256').update(input).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

export function schedule(pairs) {
  assert(Number.isSafeInteger(pairs) && pairs >= 2 && pairs % 2 === 0, 'use a positive even number of pairs (at least two)');
  const order = [];
  for (const items of SIZES) for (let pair = 1; pair <= pairs; pair++) {
    for (const side of pair % 2 ? ['base', 'candidate'] : ['candidate', 'base']) order.push({ items, pair, side });
  }
  return order;
}

export function directMetrics(samples) {
  const result = {};
  for (const query of DIRECT) {
    const times = samples?.[query];
    assert(Array.isArray(times) && times.length === 9 && [...times].every(n => Number.isFinite(n) && n > 0),
      `missing work for direct search ${query}`);
    const { p50, max } = spread(times);
    result[`direct.${query}.workMs`] = p50;
    result[`direct.${query}.worstMs`] = max;
  }
  return result;
}

export function validate(run, slot, sample) {
  const { items, pair, side } = slot;
  assert.deepEqual(sample.slot, slot, 'wrong size, pair or side');
  assert(sample.run === run.id && sample.fixture === run.fixtures[items] &&
    sample.digest === run.builds[side].sha256, 'wrong run, fixture or build');
  const { values, state } = sample;
  assert.equal(state.items, items, 'wrong vault size');
  assert.equal(state.browser, run.browser, 'browser changed');
  assert(state.extensionId && state.extensionId === run.builds[side].id && state.version === run.builds[side].version, 'wrong extension');
  assert(Array.isArray(state.wasm), 'no module audit');
  if (run.expectedWasm && side === 'candidate') assert(state.wasm.includes(run.expectedWasm), 'expected WASM missing from real popup');
  assert(state.warmWorker && state.coldWorker && state.warmWorker !== state.coldWorker && state.stopped === true,
    'unverified warm/cold worker state');
  assert(state.documentStart === true && state.visible === true && state.locked === true, 'unverified popup or lock state');
  assert.equal(state.typed, KEYS.length, 'incomplete typing');
  for (const { path } of KEYS) assert(Number.isFinite(state.inputPhaseMs[path]), `missing input phase for ${path}`);
  assert.equal(state.fills, 2, 'both fills must complete');
  assert(state.scripts.length && state.scripts.every(s => Number.isSafeInteger(s.bytes) && s.bytes > 0 && typeof s.ward === 'boolean') &&
    state.scripts.reduce((n, s) => n + s.bytes, 0) === values['page.allScriptBytes'] &&
    state.scripts.filter(s => s.ward).reduce((n, s) => n + s.bytes, 0) === values['page.scriptBytes'], 'unverified page bytes');
  for (const motion of MOTION) {
    const frames = state.frames[motion];
    assert(Number.isSafeInteger(frames) && frames >= 2, `no frame sample for ${motion}`);
  }
  const required = run.pss ? [...PATHS, 'popup.browserPssKiB', 'page.browserPssKiB'] : PATHS;
  const direct = items === 2000 ? directMetrics(state.direct) : {};
  for (const [key, value] of Object.entries(direct)) assert.equal(values[key], value, key);
  for (const path of required) {
    const n = values[path];
    assert(Number.isFinite(n) && (canBeZero(path) ? n >= 0 : n > 0), `${items}/${pair}/${side}: invalid or missing ${path}`);
  }
  assert.equal(Object.keys(values).length, required.length + Object.keys(direct).length, 'unjudged metric');
  assert(values['popup.clickVisibleMs'] >= values['popup.clickFcpMs'] && values['popup.visibleMs'] >= values['popup.listMs'],
    'impossible popup chronology');
  for (const k of ['menu.warm', 'menu.cold']) assert(values[k + '.visibleMs'] >= values[k + '.openMs'], 'impossible menu chronology');
}

// Use observations, never an interpolated or rounded average. The upper middle breaks a tie conservatively.
function spread(xs) {
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  return { min: sorted[0], p50: sorted[Math.floor(n / 2)], p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted.at(-1) };
}

export function judge(run, samples) {
  assert.equal(run.base, BASE);
  assert.equal(run.builds.base.sha256, PACKAGE);
  assert.equal(run.builds.base.version, '0.25.6');
  assert.equal(run.pss, run.system.os === 'linux', 'unexpected PSS availability');
  if (run.control) assert.equal(run.builds.candidate.sha256, PACKAGE);
  assert(run.id && run.browser && run.fixtures[500] && run.fixtures[2000] && run.fixtures[500] !== run.fixtures[2000]);
  const slots = schedule(run.pairs);
  assert.equal(samples.length, slots.length, 'incomplete paired run');
  slots.forEach((slot, i) => {
    const sample = samples[i];
    assert.equal(sample.position, i + 1, 'wrong sample order');
    validate(run, slot, sample);
  });
  const targets = samples.flatMap(s => [s.state.warmWorker, s.state.coldWorker]);
  assert.equal(new Set(targets).size, targets.length, 'reused browser or stale worker evidence');
  const rows = [], blocked = [], consistent = [];
  for (const items of SIZES) {
    const side = name => samples.filter(s => s.slot.items === items && s.slot.side === name);
    const a = side('base'), b = side('candidate');
    for (const path of Object.keys(a[0].values).sort()) {
      const base = spread(a.map(s => s.values[path])), candidate = spread(b.map(s => s.values[path]));
      const deltas = b.map((s, i) => s.values[path] - a[i].values[path]);
      const paired = spread(deltas), reasons = [];
      if (paired.p50 > 0) reasons.push('paired median');
      if (candidate.p50 > base.p50) reasons.push('median');
      if (candidate.p95 > base.p95) reasons.push('p95');
      if (zero.has(path) && candidate.max > 0) reasons.push('must stay zero');
      if (path.endsWith('.cls') && candidate.max > 0.1) reasons.push('CLS over 0.1');
      if (reasons.length) blocked.push(`${items}/${path}`);
      if (paired.min > 0) consistent.push(`${items}/${path}`);
      rows.push({ items, path, base, candidate, paired, deltas, reasons });
    }
  }
  return { decision: blocked.length ? 'blocked' : 'pass', blocked, consistent, rows };
}
