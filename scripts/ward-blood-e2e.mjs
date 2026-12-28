// Run the real popup against an isolated local Vaultwarden. The original
// tests use their own parent directory as the unpacked extension root.
import {cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

assert.match(process.env.SERVER || '', /^http:\/\/127\.0\.0\.1:\d+$/, 'Set SERVER to the disposable loopback server');
const path = mkdtempSync(resolve('dist','check-'));
try {
  cpSync('dist/chromium',path,{recursive:true});
  mkdirSync(path + '/scripts');
  for (const name of ['cdp','testfront','e2e-passkey','e2e-twostep','e2e-windows','e2e-send']) {
    const file = 'scripts/' + name + '.mjs';
    cpSync(file, path + '/' + file);
  }
  // Vivaldi needs its own window and tab handling. Run it under xvfb-run.
  if (/vivaldi/i.test(process.env.CHROMIUM || '')) {
    renameSync(path + '/scripts/cdp.mjs', path + '/scripts/chromium.mjs');
    cpSync('scripts/ward-parity-vivaldi.mjs', path + '/scripts/vivaldi.mjs');
    writeFileSync(path + '/scripts/cdp.mjs', `export * from './chromium.mjs';
import {launch as start} from './chromium.mjs';
import {vivaldiLaunch} from './vivaldi.mjs';
const worker = t => t.type === 'service_worker' && t.url.includes('nnejaecbmnadljdpinaljbdpfcoocain');
export const launch = o => vivaldiLaunch(start, worker, 'Ward')({args:[], ...o});
`);
  }
  const tasks = process.argv.slice(2);
  for (const task of tasks.length ? tasks : ['twostep','passkey','windows']) {
    if (task === 'integration') {
      // The suite checks that the vendored data is current against the two
      // source lists. Neither the lists nor the tests ship in the extension.
      for (const file of ['test.mjs','vendor/public_suffix_list.dat','vendor/eff_large_wordlist.txt'])
        cpSync(file, path + '/' + file);
      const child = spawnSync(process.execPath, ['test.mjs', '--integration'], {cwd:path, stdio:'inherit'});
      if (child.status !== 0) throw new Error('Failed integration');
      continue;
    }
    assert(['twostep','passkey','windows','send'].includes(task));
    const child = spawnSync(process.execPath,[path + '/scripts/e2e-' + task + '.mjs'],{
      stdio:'inherit',env:{...process.env,ROOT:path,OUT:resolve('dist/windows')}
    });
    if (child.status !== 0) throw new Error('Failed ' + task);
  }
} finally { rmSync(path,{recursive:true,force:true}); }
