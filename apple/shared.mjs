// Build the pure-JS shared web UI for the iPhone app (dist/shared/) and
// Safari web extension test copy (apple/.build/Safari/), with zero WASM/Blood.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const read = (p) => readFileSync(p, 'utf8');
const put = (p, data) => writeFileSync(p, data);

function cut(text, start, end) {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
  if (a < 0 || b < 0 || a !== text.lastIndexOf(start)) throw Error('Check Ward hook: ' + start);
  return text.slice(a, b);
}
function replace(text, start, end, part) {
  return text.replace(cut(text, start, end), () => part);
}

// Pure-JS core helpers matching the exact logic of the shared iOS/Safari page.
const sharedCore = `
function panes(width, selected) { return width >= 600 ? 3 : selected ? 2 : 1; }
function screenOf(width, selected, editing) { return editing ? 4 : panes(width, selected); }
function stepRow(at, count, delta) { return count < 1 ? -1 : Math.max(0, Math.min(count - 1, at + delta)); }
function siteMatch(mode, allowed, same, equivalent, origin) {
  if (!allowed) return false;
  if (mode === 0) return same || equivalent;
  if (mode === 2) return same && origin;
  return (mode === 1 || mode === 3 || mode === 4) ? same : false;
}
function compareUse(left, right, a, b) { return left > right ? -1 : left < right ? 1 : a - b; }
function sectionOf(filter, kind, here, recent, searching) {
  if (filter !== 0 && filter !== kind) return 0;
  if (here) return 1;
  if (!searching && filter === 0 && recent) return 2;
  return 3;
}
function actionsFor(kind, canFill, picker) {
  const edit = picker ? 0 : 2;
  if (!canFill) return edit;
  if (kind === 1) return picker ? 13 : edit + 1;
  if (kind === 3 || kind === 4) return edit + 1;
  return edit;
}
function fieldsFor(kind) { return kind === 1 ? 1 : kind === 3 ? 2 : kind === 4 ? 4 : 0; }
function moveRow(at, rows, key) { return rows[stepRow(at, rows.length, key === 'ArrowDown' ? 1 : -1)]; }

// List projection with step-cached substring search so backspace is O(1).
function project(vault, here, recent, textOf, siteHost) {
  const matches = new Set(here), recentSet = new Set(recent);
  let previous = '', hits = null, filter = 0, all = null;
  const steps = [];
  const found = () => [[\`\${hits.length} match\${hits.length === 1 ? '' : 'es'}\`, hits]];
  return (kind, query) => {
    if (!kind && !query && all) { previous = ''; hits = null; steps.length = 0; return all; }
    if (query && previous && kind === filter && previous.startsWith(query)) {
      while (steps.length && steps[steps.length - 1][0].length > query.length) steps.pop();
      const step = steps[steps.length - 1];
      if (step?.[0] === query) { previous = query; hits = step[1]; return found(); }
    }
    const top = [], rest = [], searching = !!query;
    const typedOn = previous && query.startsWith(previous) && kind === filter;
    const source = typedOn && hits && hits.length * 4 < vault.length ? hits : vault;
    for (const i of source) {
      const group = sectionOf(kind, typeOf(i), matches.has(i), recentSet.has(i), searching);
      if (!group) continue;
      if (searching) {
        if (textOf(i).includes(query)) (group === 1 ? top : rest).push(i);
      } else if (group === 3) rest.push(i);
    }
    previous = query;
    filter = kind;
    if (searching) {
      hits = top.length ? top.concat(rest) : rest;
      if (!typedOn) steps.length = 0;
      steps.push([query, hits]);
      return found();
    }
    hits = null;
    steps.length = 0;
    const groups = [];
    if (here.length && (!kind || kind === 1)) groups.push([\`For \${siteHost}\`, here]);
    if (!kind && recent.length) groups.push(['Recent', recent]);
    groups.push([kind ? KINDS.find(([t]) => t === kind)[1] : \`All items · \${vault.length}\`, rest]);
    if (!kind) all = groups;
    return groups;
  };
}

function vaultLayout(pane, search, buttons, kinds, list, status, update, foot) {
  const brand = h('span', { className: 'brand' }, 'Ward');
  const actions = h('div', { className: 'rail-actions' }, ...buttons);
  if (pane) render(h('div', { className: 'bar top' }, brand, search, actions), update,
    h('div', { className: 'split' }, h('div', { className: 'side' }, kinds, list, status, foot), pane));
  else render(h('div', { className: 'bar top-single' }, brand, actions), update, search, kinds, list, status, foot);
}

function detailHead(item, ...buttons) {
  return h('div', { className: 'bar dhead' }, avatar(item, true), title(item.name || '(no name)'),
    h('span', { className: 'hacts' }, ...buttons));
}
`;

// Lazy newline-delimited PSL lookup (avoids allocating full Sets on single-page opens).
const siteHelper = `
function ruleList(text) {
  let left = 24;
  const self = { has: (rule) => {
    if (left-- > 0) return !rule.includes('\\n') && text.includes('\\n' + rule + '\\n');
    const set = new Set(text.trim().split('\\n'));
    self.has = set.has.bind(set);
    return set.has(rule);
  } };
  return self;
}
function suggestions(items, url, equiv, rank, used = {}) {
  const p = pageOf(url);
  if (!p || !Array.isArray(items)) return [];
  return items.filter((i) => {
    if (!Array.isArray(i?.uris)) return false;
    const known = i.dv === DOMAINS_VERSION && Array.isArray(i.d) && i.d.length === i.uris.length;
    return i.uris.some((u, n) => {
      try {
        const mode = i.m?.[n] ?? defaultMatch;
        if (p.plainHttp && !httpAllowed(u)) return false;
        switch (mode) {
          case 0: {
            const d = known ? i.d[n] : domainOf(u);
            return !!d && siteMatch(mode, true, d === p.site, d !== p.site && !!equiv(i)?.get(p.site)?.has(d), false);
          }
          case 1: return siteMatch(mode, true, toURL(u).host === p.page.host, false, false);
          case 2: {
            const s = toURL(u);
            return siteMatch(mode, true, url.startsWith(u) || p.page.href.startsWith(s.href), false, s.origin === p.page.origin);
          }
          case 3: return siteMatch(mode, true, u === url, false, false);
          case 4: return siteMatch(mode, true, new RegExp(u, 'i').test(url), false, false);
          default: return false;
        }
      } catch { return false; }
    });
  }).sort((x, y) => compareUse(used[\`\${x.a}:\${x.id}\`] || 0, used[\`\${y.a}:\${y.id}\`] || 0, rank(x.a), rank(y.a)));
}
`;

const plain = (s) => s.replace(/^export /gm, '');
const source = read('popup.js');
const popupPart = (start, end) => cut(source, start, end);
const model = replace(read('bw.js'), 'const ruleSet =', '\n', 'const ruleSet = ruleList;');
const rules = cut(model, 'let pslRules;', 'export function matches(');
const common = plain(cut(read('bw.js'), 'export const CARD_FIELDS =', 'const nonEmpty ='))
  + popupPart('const typeOf =', 'const kindName =')
  + popupPart('function h(tag,', '// Who is signing in:')
  + popupPart('const ICONS =', '// Windows background.js opens')
  + popupPart('const searchText =', 'async function sendView(');

const bundle = `(() => {
'use strict';
if (window !== top) return;
const app = document.getElementById('app');
${sharedCore}
const bw = (() => {
${plain(read('vendor/public_suffix_list.js'))}
${plain(rules)}
${siteHelper}
return { suggestions };
})();
${common}
${read('apple/Page/apple.js')}
})();
`;

rmSync('dist/shared', { recursive: true, force: true });
mkdirSync('dist/shared', { recursive: true });
put('dist/shared/LICENSE', read('LICENSE'));
put('dist/shared/ward.js', bundle);
put('dist/shared/popup.css', read('popup.css') + '\n' + read('apple/Page/apple.css'));
put('dist/shared/index.html', read('apple/Page/index.html'));
execFileSync(process.execPath, ['--check', 'dist/shared/ward.js']);

// Also stage apple/.build/Safari so apple/Tests/picker.mjs runs directly without Xcode/argon.
const safari = 'apple/.build/Safari';
rmSync(safari, { recursive: true, force: true });
mkdirSync(safari, { recursive: true });
cpSync('dist/shared', safari, { recursive: true });
cpSync('apple/Web', safari, { recursive: true });
const html = read(`${safari}/index.html`);
if (!html.includes('<script')) throw Error('Missing shared Ward script');
put(`${safari}/index.html`, html.replace('<script', '<script src="safari.js"></script>\n  <script'));
console.log(`built dist/shared (${Math.round(bundle.length / 1024)} KB ward.js) and ${safari}`);
