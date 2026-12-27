#!/usr/bin/env node
// Strict paired comparison of a built MV3 directory to Ward 0.25.6. See docs/ward-parity.md.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg, platform, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { BASE, PACKAGE, SIZES, KEYS, extensionId, schedule, sidesOf, validate, judge } from './ward-parity-gate.mjs';
import { measure } from './ward-parity-probe.mjs';

const root = dirname(import.meta.dirname);
const sha = data => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd: root, maxBuffer: 16 << 20 });
const within = (path, dir) => path === dir || path.startsWith(dir + sep);
const usage = 'node scripts/ward-parity.mjs (--candidate DIR [--wasm FILE] | --control) --server http://127.0.0.1:PORT --out NEW_DIR [--pairs 18]';

// Microseconds this process group has had something runnable but no CPU for it. Shows how disturbed a sample was.
function waited() {
  if (platform() !== 'linux') return null;
  const group = /^0::(.*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))[1];
  return Number(/^some .*total=(\d+)/m.exec(readFileSync(`/sys/fs/cgroup${group}/cpu.pressure`, 'utf8'))[1]);
}

function digest(dir) {
  const entries = [];
  function walk(path) {
    for (const entry of readdirSync(join(dir, path), { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        assert(entry.isFile(), 'use a built directory of regular files, without symlinks');
        entries.push([file, sha(readFileSync(join(dir, file)))]);
      }
    }
  }
  walk('');
  return sha(JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

function build(dir) {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const worker = m.background?.service_worker, popup = m.action?.default_popup;
  assert(m.manifest_version === 3 && worker && popup && m.version, 'expected an unpacked MV3 build with an action popup and worker');
  return { id: extensionId(m.key, realpathSync(dir)), name: m.name, version: m.version, worker, popup, sha256: digest(dir) };
}

async function prepare(tmp, source) {
  const ref = join(tmp, 'reference');
  mkdirSync(ref);
  const archive = git('archive', '--format=tar', BASE);
  execFileSync('tar', ['-xf', '-', '-C', ref], { input: archive });
  execFileSync('sh', ['pack.sh'], { cwd: ref });
  const base = join(ref, 'dist/ward'), control = join(tmp, 'control'), candidate = join(tmp, 'candidate');
  cpSync(base, control, { recursive: true });
  const builds = { base: build(base), control: build(control) };
  assert.equal(builds.base.version, '0.25.6');
  assert.equal(builds.base.sha256, PACKAGE, 'wrong 0.25.6 package');
  const dirs = { base, control };
  if (source) {
    const original = digest(source);
    cpSync(source, candidate, { recursive: true });
    builds.candidate = build(candidate);
    assert.equal(builds.candidate.sha256, original, 'candidate changed during snapshot');
    dirs.candidate = candidate;
  }
  const load = name => import(pathToFileURL(join(ref, name)));
  const ward = { ...await load('scripts/cdp.mjs'), ...await load('scripts/testfront.mjs'), bw: await load('bw.js'), ref };
  return { builds, dirs, ward };
}

// Use precisely perf.mjs's fixture, with a new site username to prove that each observed render and fill is fresh.
async function seed({ ref, bw, PAGE }, server, items) {
  const email = execFileSync(process.execPath, ['scripts/perf.mjs', '--make-vault', '--server', server, '--items', String(items)],
    { cwd: ref, encoding: 'utf8', timeout: 300000 }).trim();
  assert.match(email, /^perf-\d+@example\.com$/);
  const master = 'correct horse battery staple 42'; // synthetic perf.mjs fixture
  const { userKey, tokens } = await bw.login(server, email, master, randomUUID());
  const account = { server, tokens };
  const read = () => bw.api(account, '/sync');
  const login = (await bw.decryptVault(await read(), userKey)).find(i => i.name === 'Login Test' && i.uris.includes(PAGE));
  assert(login, 'missing synthetic login');
  const id = items + '-' + String(randomInt(100000000)).padStart(8, '0');
  const username = 'me-' + id + '@example.com';
  await bw.saveCipher(account, userKey, login, { ...login, username });
  const sync = await read(), rows = await bw.decryptVault(sync, userKey);
  const fingerprint = data => sha(JSON.stringify(data.ciphers.map(c => [c.id, c.revisionDate]).sort()));
  const revision = fingerprint(sync);
  const verify = async () => assert.equal(fingerprint(await read()), revision, 'fixture changed during the comparison');
  assert.equal(rows.length, items, 'incomplete fixture');
  assert.equal(rows.filter(i => i.username === username && i.password === login.password).length, 1);
  const expectations = {};
  for (const { query } of KEYS) {
    const hits = rows.filter(i => [i.name, i.username, ...i.uris].join(' ').toLowerCase().includes(query));
    assert.equal(hits.length === 0, query.startsWith('z'), 'unexpected search fixture');
    expectations[query] = { count: hits.length, rows: hits.slice(0, 4).map(i => [i.name, i.username]) };
  }
  assert.equal(expectations.user0042.count, 1);
  return { items, id, email, master, username, fillPassword: login.password, expectations, verify };
}

async function main() {
  const { values: args } = parseArgs({ options: {
    candidate: { type: 'string' }, control: { type: 'boolean' }, wasm: { type: 'string' }, out: { type: 'string' },
    server: { type: 'string' }, pairs: { type: 'string', default: '18' }, help: { type: 'boolean' },
  } });
  if (args.help) { console.log(usage); return 0; }
  assert(args.out && Boolean(args.control) !== Boolean(args.candidate), usage);
  assert(args.wasm === undefined || (args.wasm && args.candidate), usage);
  const expectedWasm = args.wasm && sha(readFileSync(args.wasm));
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(args.server), 'specify a dedicated throwaway loopback Vaultwarden');
  const pairs = Number(args.pairs), slots = schedule(pairs, sidesOf(args));
  const source = args.candidate && realpathSync(args.candidate);
  const out = join(realpathSync(dirname(resolve(args.out))), basename(resolve(args.out)));
  assert(!within(out, root) && !(source && within(out, source)), 'write new evidence outside the repo and build');
  mkdirSync(out, { mode: 0o700 });
  const save = (name, data) => writeFileSync(join(out, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  const tmp = mkdtempSync(join(tmpdir(), 'ward-parity-'));
  // Chromium asks the user's systemd for a scope of its own, away from the CPU weight this run was given.
  process.env.DBUS_SESSION_BUS_ADDRESS = 'disabled:';
  let front;
  try {
    const cfg = await fetch(args.server + '/api/config', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const config = await cfg.json();
    assert(cfg.ok && config.server?.name === 'Vaultwarden', 'throwaway Vaultwarden unavailable');
    const { dirs, builds, ward } = await prepare(tmp, source);
    const chromium = execFileSync(process.env.CHROMIUM || '/usr/bin/chromium', ['--version'], { encoding: 'utf8' }).trim();
    const vivaldi = /^Vivaldi\b/i.test(chromium);
    const run = {
      id: randomUUID(), started: new Date().toISOString(), base: BASE, builds, pairs, control: Boolean(args.control),
      expectedWasm, harness: Object.fromEntries(['', '-gate', '-probe', '-ui', '-search', '-vivaldi'].map(suffix => {
        const file = 'ward-parity' + suffix + '.mjs';
        return [file, sha(readFileSync(join(import.meta.dirname, file)))];
      })),
      system: { os: platform(), arch: process.arch, cpu: cpus()[0].model, cores: cpus().length,
        available: availableParallelism(), node: process.version, window: [1280, 800], headless: !vivaldi },
      chromium, vivaldi,
      pss: platform() === 'linux', vaultApi: config.version, fixtures: {},
    };
    if (!run.pss) console.error('Browser PSS unavailable outside Linux. Heap and CPU remain required.');
    const fixtures = {};
    for (const items of SIZES) {
      console.error('Creating fresh synthetic vault:', items);
      fixtures[items] = await seed(ward, args.server, items);
      run.fixtures[items] = fixtures[items].id;
    }
    front = await ward.startFront({ upstream: args.server });
    const samples = [];
    for (const slot of slots) {
      const { side, items, pair } = slot;
      const name = `${items}-${pair}-${side}`;
      console.error('Measuring', name);
      const wait = waited(), begun = performance.now();
      const sample = {
        slot, run: run.id, fixture: run.fixtures[items], digest: builds[side].sha256,
        position: samples.length + 1, started: new Date().toISOString(), load1m: loadavg()[0],
        ...await measure(ward, front, { ...builds[side], dir: dirs[side] }, fixtures[items], run),
      };
      // Share of the sample's wall time in which some of our processes waited for a CPU.
      sample.cpuWait = wait === null ? null : Math.round((waited() - wait) / (performance.now() - begun)) / 1000;
      if (!samples.length) { run.browser = sample.state.browser; save('run', run); }
      await fixtures[items].verify();
      save(name, sample);
      validate(run, slot, sample);
      samples.push(sample);
    }
    for (const [side, dir] of Object.entries(dirs)) assert.equal(digest(dir), builds[side].sha256, 'build changed during comparison');
    if (source) assert.equal(digest(source), builds.candidate.sha256, 'candidate was rebuilt during comparison');
    const report = judge(run, samples);
    save('report', { run: run.id, finished: new Date().toISOString(), control: run.control, ...report });
    for (const name of ['control', 'candidate']) {
      const c = report[name];
      if (!c) continue;
      const count = c.rows.length - c.slower.length - c.unknown.length;
      console.log(`${name === 'control' ? 'Same build' : 'Candidate'}: ${count}/${c.rows.length} match, ${c.slower.length} slower, ${c.unknown.length} unknown`);
      for (const verdict of ['slower', 'unknown', 'leaning']) if (c[verdict].length) console.log(`  ${verdict}: ${c[verdict].join(', ')}`);
    }
    console.log(`Decision: ${report.decision}. ${out}/report.json`);
    return report.decision === 'pass' ? 0 : 1;
  } finally {
    front?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

try { process.exit(await main()); }
catch (e) { console.error(e.stack); process.exit(2); }
