// Assemble from the same audited files as pack.sh. Fail closed when a hook
// changes upstream. Keep stock popup.html, module loading and MV3 privileges.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const read = path => readFileSync(path, 'utf8');
const put = (path, data) => writeFileSync('dist/' + path, data);
const bytes = readFileSync('dist/ward.wasm');
if (WebAssembly.Module.imports(new WebAssembly.Module(bytes)).length) throw Error('Unexpected host imports');
const site = read('blood/site.js').replace('WARD_BYTES', bytes.toString('base64'));
const view = read('blood/view.js');
const source = read('popup.js');
function cut(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
  if (a < 0 || b < 0 || a !== text.lastIndexOf(start)) throw Error('Check Ward hook: ' + start);
  return text.slice(a, b);
}
function replace(text, start, end, part) {
  return text.replace(cut(text, start, end), () => part);
}
const popupPart = (start, end) => cut(source, start, end);
const compact = s => s.replace(/^ *\/\/.*\n/gm, '');
const pack = read('scripts/guard-lock.json');
for (const name of ['chromium', 'shared']) {
  rmSync('dist/' + name, {recursive: true, force: true});
  mkdirSync('dist/' + name);
  put(name + '/LICENSE', read('LICENSE') + '\n' + ['LICENSE','pkg/BLOOD-LICENSE','pkg/THIRD-PARTY-NOTICES.md']
    .map(f => read(process.env.VEIN_HOME + '/' + f)).join('\n'));
}
for (const f of JSON.parse(pack).files) {
  if (f !== 'LICENSE') cpSync(f, 'dist/chromium/' + f);
}
put('chromium/bw.js', read('bw.js') + '\n' + site);
put('chromium/background.js', replace(read('background.js'), '  if (logins.some((i) => i.password === password', '  // domain: sign-in', read('chromium/save.js')));
let popup = replace(source, 'const splitView =', '\n', 'const splitView = () => bw.ward().screen(toolbar ? 680 : innerWidth, false, false) === 3;');
popup = replace(popup, '        const next = rows[Math.max', '\n', '        const next = moveRow(at, rows, e.key);');
popup = replace(popup, '  here = matchUrl ?', '\n', '  here = matchUrl ? bw.suggestions(vault, matchUrl, (i) => equiv.get(i.a), rank, st.used) : [];');
popup = replace(popup, '  const draw = () => {\n    kinds.replaceChildren', '    rows = [];', `  const groupsFor = project(vault, here, recentAll.filter(i => !hereSet.has(i)).slice(0, 5), textOf, siteHost);
  const draw = () => {
    kinds.replaceChildren(...chips(kind, t => { kind = t; kindPicked = true; selectedKey = null; draw(); remember(); q.focus(); }));
    const s = q.value.trim().toLowerCase();
    const groups = groupsFor(kind, s);
`);
popup = replace(popup, '  if (split) render(', '  // A checkout-looking', '  vaultLayout(pane, search, btns, kinds, list, statusLine, update, foot);\n');
popup = popup.replace("const CHUNK = 30;", "const CHUNK = 16;");
popup = popup.replace("id: 'search', type: 'search'", "id: 'search', ariaLabel: 'Search Ward', type: 'search'");
put('chromium/popup.js', compact(popup + '\n' + view));

// Exercise the original guard against the actual candidate including all
// bundled JS. Keep the harness itself outside the unpacked artifact.
const guard = 'dist/chromium/scripts';
mkdirSync(guard);
try {
  for (const f of ['guard.mjs','guard-lock.json']) cpSync('scripts/' + f, guard + '/' + f);
  execFileSync(process.execPath, [guard + '/guard.mjs'], {stdio:'inherit'});
} finally { rmSync(guard, {recursive:true}); }

// Classic scripts work with WKWebView's file URLs, without relaxing file
// origin protections for ES module imports or fetching the WASM over HTTP.
const plain = s => s.replace(/^export /gm, '');
const common = popupPart('const typeOf =', 'const kindName =') +
  popupPart('function h(tag,', '// Who is signing in:') +
  popupPart('const ICONS =', '// Windows background.js opens') +
  popupPart('const searchText =', 'function vaultView()');
const rules = cut(read('bw.js'), 'let pslRules;', 'export function matches(');
const bundle = `(() => {
'use strict';
if (window !== top) return;
const app = document.getElementById('app');
const bw = (() => {
${plain(read('vendor/public_suffix_list.js'))}
${plain(rules)}
${plain(site)}
return {ward, suggestions};
})();
${common}
${view}
${read('blood/apple.js')}
})();`;
put('shared/ward.js', bundle);
put('shared/popup.css', read('popup.css') + '\n' + read('blood/apple.css'));
put('shared/index.html', read('blood/index.html'));
for (const file of ['shared/ward.js','chromium/popup.js','chromium/bw.js','chromium/background.js'])
  execFileSync(process.execPath, ['--check', 'dist/' + file]);
