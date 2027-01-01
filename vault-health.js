// Vault health: a local audit of the decrypted logins. No network calls; nothing is stored.
import { isLocalHost } from './bw.js';

const COMMON = new Set(('password passw0rd qwerty qwertyuiop letmein welcome admin administrator iloveyou monkey dragon football '
  + 'baseball sunshine princess master shadow superman trustno changeme secret login abc abcdef starwars whatever freedom').split(' '));
const RUNS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

// A rough upper bound: each character from the pool its classes span, repeats and straight runs counted once.
export function entropy(password) {
  const pool = [[/[a-z]/, 26], [/[A-Z]/, 26], [/\d/, 10], [/[^a-zA-Z\d]/, 33]]
    .reduce((n, [re, size]) => n + (re.test(password) ? size : 0), 0);
  const lower = password.toLowerCase();
  let length = 0;
  for (let i = 0; i < lower.length; i++) {
    const pair = lower.slice(i - 1, i + 1);
    const dull = i > 0 && (pair[0] === pair[1] || RUNS.some((r) => r.includes(pair) || r.includes(pair[1] + pair[0])));
    length += dull ? 0.25 : 1;
  }
  return pool ? Math.round(length * Math.log2(pool)) : 0;
}

// Why a password is weak, or null. A common word stays common with digits and symbols around it.
export function weakness(password, username = '') {
  if (password.length < 8) return 'Shorter than 8 characters';
  const lower = password.toLowerCase();
  const word = lower.replace(/^[\d\W_]+|[\d\W_]+$/g, '').replace(/[@4]/g, 'a').replace(/0/g, 'o').replace(/[$5]/g, 's').replace(/3/g, 'e');
  if (COMMON.has(word) || COMMON.has(lower)) return 'Based on a common password';
  const user = username.toLowerCase().split('@')[0];
  if (user.length >= 4 && lower.includes(user)) return 'Contains the username';
  return entropy(password) < 45 ? 'Easy to guess' : null;
}

const insecure = (uri) => {
  if (!/^http:\/\//i.test(uri)) return false;
  try { return !isLocalHost(new URL(uri).hostname); } catch { return false; }
};

// items: decrypted list entries ({ type, name, username, password, totp, uris, passkeys }).
export function audit(items) {
  const logins = items.filter((i) => (i.type || 1) === 1), groups = new Map();
  const weak = [], http = [];
  let noTotp = 0;
  for (const item of logins) {
    if (item.password) {
      if (item.viewPassword !== false && !item.reprompt) {
        const reason = weakness(item.password, item.username);
        if (reason) weak.push({ item, reason });
        const group = groups.get(item.password);
        if (group) group.push(item); else groups.set(item.password, [item]);
      }
      if (!item.totp && !item.passkeys?.length) noTotp++;
    }
    const uri = item.uris?.find(insecure);
    if (uri) http.push({ item, uri });
  }
  const reused = [...groups.values()].filter((g) => g.length > 1).sort((a, b) => b.length - a.length);
  return { logins: logins.length, weak, reused, http, noTotp };
}

// h: popup.js's element builder. onOpen(item), onBack(). avatar(item): popup.js's, optional.
export function renderHealthView(items, { h, onOpen, onBack, avatar }) {
  const { logins, weak, reused, http, noTotp } = audit(items);
  const row = (item, detail) => h('div', { className: 'item choice' }, avatar?.(item),
    h('div', { className: 'info' }, h('b', { title: item.name }, item.name), h('small', { title: detail }, detail)),
    h('div', { className: 'actions' }, h('button', { type: 'button', onclick: () => onOpen(item) }, 'Open')));
  const section = (heading, rows) => (rows.length ? [h('h2', {}, heading), ...rows] : []);
  const found = weak.length + reused.length + http.length;
  return h('div', {},
    h('h1', {}, 'Vault health'),
    h('p', { className: 'muted' }, `Checked ${logins} login${logins === 1 ? '' : 's'} on this device. Nothing was sent anywhere.`),
    !found && h('p', { className: 'empty' }, 'No weak, reused or unsecured logins found.'),
    ...section(`Reused passwords (${reused.reduce((n, g) => n + g.length, 0)})`, reused.flatMap((group, n) =>
      group.map((item) => row(item, `Group ${n + 1} · shared by ${group.length} logins · ${item.username || 'no username'}`)))),
    ...section(`Weak passwords (${weak.length})`, weak.map(({ item, reason }) => row(item, reason))),
    ...section(`Unsecured websites (${http.length})`, http.map(({ item, uri }) => row(item, uri))),
    !!noTotp && h('p', { className: 'muted' }, `${noTotp} login${noTotp === 1 ? ' has' : 's have'} no one-time code or passkey saved in Ward.`),
    h('button', { type: 'button', className: 'link', onclick: onBack }, 'Back to vault'));
}
