#!/usr/bin/env node
// Ward's speed gate (CI, docs/performance.md "The speed gate"): scripts/perf.mjs on this tree and on the previous commit,
// in alternating rounds on the same machine against the same vault, with this tree's harness for both. It fails when
//   - a timing is worse than the previous build by more than compare.worsePct AND by more than compare.worseMs,
//   - a "zero" metric (dropped frames while a view or the menu animates in, long animation frames or layout shift while
//     the popup opens) is above 0, or a "max" metric above its limit,
//   - a timing is over its hard ceiling (slow drift that no single commit shows).
// Before failing it runs one more round on each side and judges again on the median over all rounds, to absorb noise.
// Thresholds: scripts/perf-thresholds.json. Needs Vaultwarden on :8099 and Chromium (CHROMIUM=path), like perf.mjs.
//   node scripts/perf-gate.mjs [--base <rev>|baseline] (default HEAD^; baseline = the pinned build in perf-thresholds.json)
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const T = JSON.parse(readFileSync(join(root, 'scripts/perf-thresholds.json'), 'utf8'));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const baseArg = arg('base', 'HEAD^'), base = git('rev-parse', baseArg === 'baseline' ? T.baseline : baseArg), head = git('rev-parse', 'HEAD');
const work = mkdtempSync(join(tmpdir(), 'ward-gate-')), baseTree = join(work, 'base');
git('worktree', 'add', '--detach', baseTree, base);
process.on('exit', () => { try { git('worktree', 'remove', '--force', baseTree); } catch {} });

const perf = (args) => execFileSync(process.execPath, [join(root, 'scripts/perf.mjs'), '--items', String(T.items), ...args],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600_000 }).trim();
const email = perf(['--make-vault']).split('\n').at(-1);
const rounds = { base: [], head: [] };
const round = (n) => { // alternate which side goes first, so drift over the job hits both alike
  for (const side of n % 2 ? ['head', 'base'] : ['base', 'head']) {
    const out = join(work, `${side}-${n}.json`);
    console.error(`round ${n + 1}: ${side}`);
    perf(['--email', email, '--runs', String(T.runs), '--out', out, ...(side === 'base' ? ['--ext', baseTree] : [])]);
    rounds[side].push(JSON.parse(readFileSync(out, 'utf8')));
  }
};
const get = (o, path) => path.split('.').reduce((v, k) => v?.[k], o);
const med = (xs) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); if (!s.length) return null;
  const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const of = (side, path) => med(rounds[side].map((r) => get(r, path)));
const fmt = (x) => (x == null ? '–' : Math.round(x * 1000) / 1000);

function judge() {
  const rows = [], fails = [];
  const all = new Set([...T.compare.metrics, ...T.zero, ...Object.keys(T.max), ...Object.keys(T.ceilings)]);
  for (const m of all) {
    const b = of('base', m), h = of('head', m), why = [];
    if (h == null) { fails.push(`${m}: not measured`); rows.push([m, b, h, 'not measured']); continue; }
    if (T.compare.metrics.includes(m) && b != null && h > b * (1 + T.compare.worsePct / 100) && h - b > T.compare.worseMs) {
      why.push(`+${Math.round((h / b - 1) * 100)}% (+${fmt(h - b)} ms) vs the previous build`);
    }
    if (T.zero.includes(m) && h > 0) why.push('must be 0');
    if (m in T.max && h > T.max[m]) why.push(`over ${T.max[m]}`);
    if (m in T.ceilings && h > T.ceilings[m]) why.push(`over the ${T.ceilings[m]} ms ceiling`);
    rows.push([m, b, h, why.join('; ') || 'ok']);
    if (why.length) fails.push(`${m} ${fmt(b)} -> ${fmt(h)}: ${why.join('; ')}`);
  }
  return { rows, fails };
}

for (let n = 0; n < T.rounds; n++) round(n);
let verdict = judge();
if (verdict.fails.length) {
  console.error(`over a threshold, one more round each to rule out noise:\n  ${verdict.fails.join('\n  ')}`);
  round(T.rounds);
  verdict = judge();
}
const table = [`### Speed gate: ${head.slice(0, 7)} against ${base.slice(0, 7)} (${T.items} items, ${rounds.head.length} × ${T.runs} runs each)`, '',
  '| metric | previous | this | |', '|---|---|---|---|',
  ...verdict.rows.map(([m, b, h, w]) => `| ${m} | ${fmt(b)} | ${fmt(h)} | ${w} |`), '',
  verdict.fails.length ? `**Failed**: fix it first; if the cost is accepted, say why in the commit and update scripts/perf-thresholds.json.` : 'Passed.'].join('\n');
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table + '\n');
writeFileSync(arg('json', join(work, 'gate.json')), JSON.stringify({ base, head, thresholds: T, rounds, fails: verdict.fails }, null, 2));
process.exit(verdict.fails.length ? 1 : 0);
