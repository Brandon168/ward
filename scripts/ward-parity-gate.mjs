// The verdict on each path: slower, unknown or match. Never infer the set of paths from what a run happened to return.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const BASE = 'f7c2521c991938307d3e4f2a61d3b81846138487';
export const PACKAGE = '5a68d42a0f9205443445512ce29bb6f3cc351bee5bb75271902acc4f24f49ec0';
export const SIZES = [500, 2000];
export const ROUNDS = 3; // times each step runs within one browser
export const KEYS = ['bank', 'user0042', 'zzz'].flatMap(word => {
  const steps = [];
  for (let i = 1; i <= word.length; i++) steps.push({ path: `search.${word}.type${i}`, query: word.slice(0, i) });
  for (let i = word.length - 1; i >= 0; i--) steps.push({ path: `search.${word}.back${i}`, query: word.slice(0, i), back: true });
  return steps;
});
export const MOTION = ['settings.open', 'settings.back', 'menu.warm', 'menu.cold'];
export const DIRECT_BATCHES = 5;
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

// Every block runs each side once. `control` is a second copy of the reference: whatever the rule says about it is
// the rule's own error on this host, in this run. All orders appear equally often, so position cancels out.
export const sidesOf = run => run.control ? ['base', 'control'] : ['base', 'control', 'candidate'];
const orders = xs => xs.length < 2 ? [xs] : xs.flatMap((x, i) => orders(xs.toSpliced(i, 1)).map(o => [x, ...o]));

export function schedule(pairs, sides) {
  const all = orders(sides);
  assert(Number.isSafeInteger(pairs) && pairs > 0 && pairs % all.length === 0, `use a multiple of ${all.length} blocks`);
  const order = [];
  // Alternate the sizes too, so a busy spell on the host cannot land on one of them only.
  for (let pair = 1; pair <= pairs; pair++) for (const items of SIZES) {
    for (const side of all[(pair - 1) % all.length]) order.push({ items, pair, side });
  }
  return order;
}

// One value per path from the rounds within a browser: the middle one for costs and times, the worst for anything visible
// that must not happen at all (dropped and long frames, layout shifts).
export function combine(rounds) {
  const all = {};
  for (const round of rounds) for (const [path, n] of Object.entries(round)) (all[path] ??= []).push(n);
  return Object.fromEntries(Object.entries(all).map(([path, xs]) => [path, canBeZero(path) ? Math.max(...xs) : spread(xs).p50]));
}

// Batches of nine cycles. The worst of nine is one stray pause as often as Ward's own, so use the middle batch's worst.
export function directMetrics(samples) {
  const result = {};
  for (const query of DIRECT) {
    const times = samples?.[query];
    assert(Array.isArray(times) && times.length === 9 * DIRECT_BATCHES && [...times].every(n => Number.isFinite(n) && n > 0),
      `missing work for direct search ${query}`);
    const batches = Array.from({ length: DIRECT_BATCHES }, (_, i) => times.slice(i * 9, i * 9 + 9));
    result[`direct.${query}.workMs`] = spread(times).p50;
    result[`direct.${query}.worstMs`] = spread(batches.map(xs => Math.max(...xs))).p50;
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
  assert.equal(state.typed, KEYS.length * ROUNDS, 'incomplete typing');
  for (const { path } of KEYS) assert(Number.isFinite(state.inputPhaseMs[path]), `missing input phase for ${path}`);
  assert.equal(state.fills, 2 * ROUNDS, 'every fill must complete');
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

// What the run has to be able to see on a path before it may say "match". This is a demand on the measurement, not an
// allowed slowdown: a path that is reliably slower blocks however small the difference. Fixed here, before any run.
const FRAME = /(^(login|unlock|popup)\.(clickV|v)isibleMs|^popup\.(list|fcp|clickFcp|longest)Ms|^menu\.\w+\.visibleMs|\.worstMs)$/;
export function resolution(path, reference) {
  if (zero.has(path) || /criptBytes$/.test(path)) return 0;
  if (path.endsWith('.cls')) return 0.001;
  if (/heapBytes$|PssKiB$/.test(path)) return reference * 0.02;
  if (path.endsWith('browserCpuMs')) return Math.max(10, reference * 0.05); // the browser reports 10 ms steps
  if (FRAME.test(path) && !path.startsWith('direct.')) return 1000 / 60 / 2; // half a frame: only seen on frames
  return Math.max(0.5, reference * 0.05);
}

// Number of ways to reach each sum of a subset of the ranks: the exact signed-rank distribution when neither side is slower.
function subsetSums(ranks) {
  let ways = [1];
  for (const r of ranks) {
    const next = Array(ways.length + r).fill(0);
    ways.forEach((w, i) => { next[i] += w / 2; next[i + r] += w / 2; });
    ways = next;
  }
  return ways;
}

// Exact one-sided Wilcoxon signed-rank test that the differences lean above zero. Ties share their middle rank.
export function signedRank(deltas) {
  const d = deltas.filter(x => x !== 0).sort((a, b) => Math.abs(a) - Math.abs(b));
  const ranks = d.map(x => { // doubled, to keep middle ranks whole
    const same = d.flatMap((y, i) => Math.abs(y) === Math.abs(x) ? [i + 1] : []);
    return same[0] + same.at(-1);
  });
  const sum = ranks.reduce((s, r, i) => d[i] > 0 ? s + r : s, 0);
  return Math.min(1, subsetSums(ranks).slice(sum).reduce((s, w) => s + w, 0));
}

// 95% one-sided bounds on the typical paired difference (Hodges-Lehmann), from the same test. Infinite with < 5 pairs.
export function bounds(deltas) {
  const n = deltas.length;
  const means = deltas.flatMap((a, i) => deltas.slice(i).map(b => (a + b) / 2)).sort((a, b) => a - b);
  const ways = subsetSums(Array.from({ length: n }, (_, i) => i + 1));
  let c = 0;
  for (let p = ways[0]; p <= 0.05; p += ways[c]) c++;
  return { low: c ? means[c - 1] : -Infinity, mid: means[Math.floor(means.length / 2)], high: c ? means.at(-c) : Infinity };
}

// Are the slowest quarter of all observations mostly this side's? Catches occasional slow runs that a typical pair hides.
export function slowTail(a, b) {
  const pooled = [...a, ...b].sort((x, y) => y - x), cut = pooled[Math.floor(pooled.length / 4)];
  const slow = a.map((x, i) => Number(b[i] > cut) - Number(x > cut)).filter(Boolean);
  const k = slow.filter(x => x > 0).length, ways = subsetSums(slow.map(() => 1));
  return Math.min(1, ways.slice(k).reduce((s, w) => s + w, 0));
}

// Paired values of the reference and one other build, by size and path: Map of "items/path" to { base, other }.
export function compare(paths) {
  const rows = [...paths].map(([key, { base, other }]) => {
    const [items, path] = [Number(key.split('/')[0]), key.slice(key.indexOf('/') + 1)];
    const deltas = other.map((x, i) => Math.round((x - base[i]) * 1e6) / 1e6);
    const reference = spread(base), bound = bounds(deltas);
    const p = Math.min(1, 2 * Math.min(signedRank(deltas), slowTail(base, other)));
    return { items, path, base: reference, other: spread(other), bound, limit: resolution(path, reference.p50), p, deltas };
  });
  // Some 216 paths are tested at once. Benjamini-Hochberg keeps an identical build from failing by chance more than
  // about one run in twenty, and still finds small differences when several paths move together.
  const ranked = [...rows].sort((a, b) => a.p - b.p);
  const slower = ranked.slice(0, ranked.findLastIndex((r, i) => r.p <= 0.05 * (i + 1) / rows.length) + 1);
  for (const row of rows) {
    const extra = zero.has(row.path) ? paths.get(`${row.items}/${row.path}`) : { base: [], other: [] };
    const hits = xs => xs.filter(x => x > 0).length;
    row.verdict = slower.includes(row) ? 'slower'
      : row.bound.high > row.limit || hits(extra.other) > hits(extra.base) + 1 ? 'unknown' : 'match';
    row.leaning = row.verdict === 'match' && row.bound.low > 0;
  }
  const list = verdict => rows.filter(r => r.verdict === verdict).map(r => `${r.items}/${r.path}`);
  return { rows, slower: list('slower'), unknown: list('unknown'), leaning: rows.filter(r => r.leaning).map(r => `${r.items}/${r.path}`) };
}

export const MIN_PAIRS = 18; // fewer cannot single out one slower path among 216
export function judge(run, samples) {
  assert.equal(run.base, BASE);
  assert.equal(run.builds.base.version, '0.25.6');
  for (const side of ['base', 'control']) assert.equal(run.builds[side].sha256, PACKAGE);
  assert.equal(run.pss, run.system.os === 'linux', 'unexpected PSS availability');
  assert(run.id && run.browser && run.fixtures[500] && run.fixtures[2000] && run.fixtures[500] !== run.fixtures[2000]);
  const sides = sidesOf(run), slots = schedule(run.pairs, sides);
  assert.equal(samples.length, slots.length, 'incomplete paired run');
  slots.forEach((slot, i) => {
    const sample = samples[i];
    assert.equal(sample.position, i + 1, 'wrong sample order');
    validate(run, slot, sample);
  });
  const targets = samples.flatMap(s => [s.state.warmWorker, s.state.coldWorker]);
  assert.equal(new Set(targets).size, targets.length, 'reused browser or stale worker evidence');
  const against = other => {
    const paths = new Map();
    for (const items of SIZES) {
      const of = side => samples.filter(s => s.slot.items === items && s.slot.side === side).sort((x, y) => x.slot.pair - y.slot.pair);
      const a = of('base'), b = of(other);
      for (const path of Object.keys(a[0].values).sort()) {
        paths.set(`${items}/${path}`, { base: a.map(s => s.values[path]), other: b.map(s => s.values[path]) });
      }
    }
    return compare(paths);
  };
  const control = against('control'), candidate = run.control ? undefined : against('candidate');
  const clean = !control.slower.length && !control.unknown.length && run.pairs >= MIN_PAIRS;
  const subject = candidate ?? control;
  // Slower and unknown both mean no switch. A run that cannot clear the reference against itself clears nothing.
  const decision = candidate?.slower.length ? 'slower' : clean && !subject.unknown.length ? 'pass' : 'unknown';
  return { decision, control, candidate };
}
