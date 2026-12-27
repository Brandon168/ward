// Run the real popup against an isolated local Vaultwarden. The original
// tests use their own parent directory as the unpacked extension root.
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

assert.match(process.env.SERVER || '', /^http:\/\/127\.0\.0\.1:\d+$/, 'Set SERVER to the disposable loopback server');
const path = mkdtempSync(resolve('dist','check-'));
try {
  cpSync('dist/chromium',path,{recursive:true});
  mkdirSync(path + '/scripts');
  for (const name of ['cdp','testfront','e2e-passkey','e2e-twostep','e2e-windows']) {
    const file = 'scripts/' + name + '.mjs';
    let source = readFileSync(file,'utf8');
    if (name === 'e2e-passkey') {
      // 0.25.2 added a single inert hint for site autofocus. The old
      // no-container assertion fails even on f7c2521. Require exactly
      // the same hint as e2e-fields, with no login names or other rows.
      const old = /^  assert.equal\(await sh.eval\(.*'autofocus inside shadow DOM does not pop menu'\);$/m;
      assert.match(source, old);
      source = source.replace(old, `  await sleep(700);
  const hint = await menuButtons(sh);
  assert.deepEqual(hint.map(row => row.text), ['Fill with Ward']);`);
      // The hint owns the click while the page-focused field keeps focus.
      source = source.replace('await sh.click(shBox.x, shBox.y);', 'await sh.click(hint[0].x, hint[0].y);');
    }
    writeFileSync(path + '/' + file,source);
  }
  const tasks = process.argv.slice(2);
  for (const task of tasks.length ? tasks : ['twostep','passkey','windows']) {
    assert(['twostep','passkey','windows'].includes(task));
    const child = spawnSync(process.execPath,[path + '/scripts/e2e-' + task + '.mjs'],{
      stdio:'inherit',env:{...process.env,ROOT:path,OUT:resolve('dist/windows')}
    });
    if (child.status !== 0) throw new Error('Failed ' + task);
  }
} finally { rmSync(path,{recursive:true,force:true}); }
