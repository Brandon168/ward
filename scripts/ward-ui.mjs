// Publish the shared page to installed Ward iPhone apps (apple/README.md).
//   node scripts/ward-ui.mjs keygen               make the signing key once
//   node scripts/ward-ui.mjs publish [--no-build] build, check, sign, publish, read back
//   node scripts/ward-ui.mjs rollback [VERSION]   republish earlier content as a higher version
//   node scripts/ward-ui.mjs verify               check what the server hands out
//   node scripts/ward-ui.mjs history
//   node scripts/ward-ui.mjs settings             xcodebuild settings for an app carrying the live page
// The server, folders and key path are private, so they come from a JSON file:
// WARD_UI_CONFIG or ~/.config/ward-ui.json, {"url","dir","history","key"}.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify as check } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const [command, ...args] = process.argv.slice(2);
const config = JSON.parse(readFileSync(process.env.WARD_UI_CONFIG || join(homedir(), '.config/ward-ui.json'), 'utf8'));
const host = Number(readFileSync('apple/Page/host-version', 'utf8'));
const live = join(config.dir, `host-${host}.json`);
const context = Buffer.from('Ward UI v1\n');
const sha = data => createHash('sha256').update(data).digest('hex');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const die = message => { console.error('ward-ui: ' + message); process.exit(1); };
const key = () => createPrivateKey(readFileSync(config.key));
const publicKey = () => createPublicKey(key());
const rawKey = () => publicKey().export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

// Readers see the old file or the new one, never half of it.
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + '.tmp', data, { mode: 0o644 });
  renameSync(path + '.tmp', path);
}
function open(text) {
  const { manifest, signature } = JSON.parse(text);
  const bytes = Buffer.from(manifest, 'base64');
  if (!check(null, Buffer.concat([context, bytes]), publicKey(), Buffer.from(signature, 'base64'))) throw Error('Bad signature');
  return JSON.parse(bytes);
}
function release(files, commit) {
  const last = existsSync(live) ? open(readFileSync(live, 'utf8')).version : 0;
  // Minutes since 1970: later is always higher, also against the copy inside a newer app.
  const version = Math.max(Math.floor(Date.now() / 60000), last + 1);
  const manifest = Buffer.from(JSON.stringify({ version, host, commit, files }));
  const text = JSON.stringify({ manifest: manifest.toString('base64'),
    signature: sign(null, Buffer.concat([context, manifest]), key()).toString('base64') });
  put(join(config.history, `${version}.json`), text);
  put(live, text);
  return version;
}
async function verify() {
  const get = async path => {
    const r = await fetch(`${config.url}/${path}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw Error(`${path}: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const manifest = open(await get(`host-${host}.json`));
  if (manifest.host !== host) throw Error('Wrong host version');
  await Promise.all(Object.entries(manifest.files).map(async ([name, file]) => {
    const data = await get('files/' + file.sha256);
    if (data.length !== file.size || sha(data) !== file.sha256) throw Error('Wrong content: ' + name);
  }));
  console.log(`Live and verified: version ${manifest.version}, host ${host}, commit ${manifest.commit}`);
  for (const [name, file] of Object.entries(manifest.files)) console.log(`  ${file.sha256}  ${name}`);
  return manifest;
}
const history = () => (existsSync(config.history) ? readdirSync(config.history) : []).filter(f => /^\d+\.json$/.test(f))
  .map(f => open(readFileSync(join(config.history, f), 'utf8'))).filter(m => m.host === host).sort((a, b) => b.version - a.version);
const same = (a, b) => JSON.stringify(Object.entries(a.files).sort()) === JSON.stringify(Object.entries(b.files).sort());
const shared = () => Object.fromEntries(readdirSync('dist/shared').sort().map(name => {
  const data = readFileSync('dist/shared/' + name);
  return [name, { sha256: sha(data), size: data.length }];
}));

if (command === 'keygen') {
  if (existsSync(config.key)) die('there is a key already');
  mkdirSync(dirname(config.key), { recursive: true, mode: 0o700 });
  writeFileSync(config.key, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  console.log('Public key ' + rawKey());
} else if (command === 'publish') {
  if (git('status', '--porcelain')) die('commit first, so the published page has a source');
  if (!args.includes('--no-build')) execFileSync(process.execPath, ['apple/shared.mjs'], { stdio: 'inherit' });
  const files = shared();
  for (const [name, file] of Object.entries(files)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || !file.size || file.size > 4 << 20) die('unsupported file ' + name);
    put(join(config.dir, 'files', file.sha256), readFileSync('dist/shared/' + name));
  }
  if (!files['index.html']) die('build dist/shared first');
  release(files, git('rev-parse', '--short', 'HEAD'));
  await verify();
} else if (command === 'rollback') {
  const all = history();
  if (!all.length) die('nothing published yet');
  const target = args[0] ? all.find(m => m.version === Number(args[0])) : all.find(m => !same(m, all[0]));
  if (!target) die('no such earlier version');
  for (const [name, file] of Object.entries(target.files))
    if (sha(readFileSync(join(config.dir, 'files', file.sha256))) !== file.sha256) die('damaged ' + name);
  console.log(`Republishing ${target.version} (${target.commit})`);
  release(target.files, target.commit);
  await verify();
} else if (command === 'verify') {
  await verify();
} else if (command === 'history') {
  for (const m of history()) console.log(m.version, new Date(m.version * 60000).toISOString().slice(0, 16), m.commit, m.files['ward.js']?.sha256.slice(0, 12));
} else if (command === 'settings') {
  const now = open(readFileSync(live, 'utf8'));
  if (!same(now, { files: shared() })) die('dist/shared is not the live page, publish it first');
  console.log(`WARD_UI_VERSION=${now.version} WARD_UI_URL=${config.url} WARD_UI_KEY=${rawKey()}`);
} else die('expected keygen, publish, rollback, verify, history or settings');
