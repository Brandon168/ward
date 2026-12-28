// Browser orchestration using the pinned Ward CDP client, login site and TLS front.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KEYS, ROUNDS, combine, directMetrics } from './ward-parity-gate.mjs';
import { directSearch, loadedWasm } from './ward-parity-search.mjs';
import { vivaldiLaunch } from './ward-parity-vivaldi.mjs';
import { observe } from './ward-parity-ui.mjs';

const counters = async session => Object.fromEntries((await session.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
const work = m => m.ScriptDuration + m.LayoutDuration + m.RecalcStyleDuration;
const processes = async b => (await b.send('SystemInfo.getProcessInfo')).processInfo;
const script = (surface, fixture) => `(${observe})(${JSON.stringify({ surface, expectations: fixture.expectations,
  username: fixture.username, password: surface === 'page' ? fixture.fillPassword : undefined })})`;

function processRole(pid, type) {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
    const kind = /(?:^| )--type=([^ ]+)/.exec(cmd)?.[1];
    if (!kind) return 'browser';
    if (kind === 'renderer') return /(?:^| )--extension-process(?: |$)/.test(cmd) ? 'extension' : 'renderer';
    if (kind === 'gpu-process') return 'gpu';
    if (kind === 'utility') {
      const sub = /(?:^| )--utility-sub-type=([^ ]+)/.exec(cmd)?.[1];
      return sub ? 'utility:' + sub.split('.').at(-1) : 'utility';
    }
    return kind;
  } catch {
    return type || 'unknown';
  }
}

async function costs(b, prefix, before, session, values, pss = false, state = null) {
  const m = await counters(session), after = await processes(b);
  const old = new Map(before.map(p => [p.id, p.cpuTime]));
  const cpu = after.reduce((sum, p) => sum + p.cpuTime - (old.get(p.id) ?? 0), 0);
  values[prefix + '.scriptMs'] = 1000 * m.ScriptDuration;
  values[prefix + '.layoutMs'] = 1000 * (m.LayoutDuration + m.RecalcStyleDuration);
  values[prefix + '.taskMs'] = 1000 * m.TaskDuration;
  values[prefix + '.browserCpuMs'] = Math.round(cpu * 1e6) / 1000;
  // Retained heap. Without this, the reading mostly tells whether a collection happened to run yet.
  await session.send('HeapProfiler.collectGarbage');
  values[prefix + '.heapBytes'] = (await counters(session)).JSHeapUsedSize;
  if (pss) {
    const procs = [];
    let totalKiB = 0;
    for (const { id, type } of after) {
      const kib = /^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${id}/smaps_rollup`, 'utf8'));
      const pssKiB = Number(kib?.[1]);
      assert(pssKiB > 0, 'missing process PSS');
      totalKiB += pssKiB;
      if (state) procs.push({ pid: id, type: type || '', pssKiB });
    }
    values[prefix + '.browserPssKiB'] = totalKiB;
    if (state) {
      const byRole = {};
      for (const p of procs) {
        p.role = processRole(p.pid, p.type);
        byRole[p.role] = (byRole[p.role] || 0) + p.pssKiB;
      }
      ((state.pssByProcess ??= {})[prefix] ??= []).push({ totalKiB, byRole, procs });
    }
  }
}

async function press(pg, text) {
  const { x, y } = await pg.waitFor(`parity.press(${JSON.stringify(text)})`);
  await pg.click(x, y);
}

async function login(b, url, fixture, vault, values) {
  const pg = await b.newPage(url);
  await pg.eval(script('login', fixture));
  for (const [sel, value] of [['form input:not([type])', vault], ['form input[type=email]', fixture.email],
    ['form input[type=password]', fixture.master]]) {
    await pg.clickSel(sel);
    assert(await pg.eval(`document.activeElement.matches(${JSON.stringify(sel)})`), 'login focus');
    await pg.eval('document.activeElement.select()');
    await pg.type(value);
  }
  await press(pg, 'Log in');
  values['login.visibleMs'] = await pg.eval('parity.afterClick()');
  await pg.close();
}

// DevTools debugging changes performance. Count actual parsed bytes on another navigation of the same script-free
// page. This includes dynamic content scripts, not just the manifest. CDP length is in characters, not UTF-8 bytes.
async function pageBytes(b, site, sleep, state, values) {
  const parsed = [], worlds = new Map();
  const origin = 'chrome-extension://' + state.extensionId;
  const pg = await b.newPage(null, { before: async s => {
    s.on('Runtime.executionContextCreated', ({ context }) => worlds.set(context.id, context.origin));
    s.on('Debugger.scriptParsed', event => parsed.push(event));
    await s.send('Debugger.enable');
  } });
  await pg.goto(site);
  await sleep(2000);
  state.scripts = [];
  for (const { scriptId, url, scriptLanguage, executionContextId } of parsed.slice()) {
    const { scriptSource, bytecode } = await pg.send('Debugger.getScriptSource', { scriptId });
    const bytes = bytecode ? Buffer.from(bytecode, 'base64').length : Buffer.byteLength(scriptSource);
    assert(bytes > 0, 'empty page script');
    const ward = url.startsWith(origin + '/') || worlds.get(executionContextId) === origin;
    state.scripts.push({ file: url.startsWith('chrome-extension:') ? new URL(url).pathname : '(inline)', scriptLanguage, bytes, ward });
  }
  values['page.scriptBytes'] = state.scripts.filter(s => s.ward).reduce((s, e) => s + e.bytes, 0);
  values['page.allScriptBytes'] = state.scripts.reduce((s, e) => s + e.bytes, 0);
  await pg.close();
}

// Chrome initially reports its toolbar popup as an empty "other" target. Arm the observer there. Attaching
// after openPopup resolves misses early execution and can report a bogus zero for ScriptDuration.
async function toolbar(b, worker, popupUrl, fixture, sleep, state, values, pss) {
  const sw = await b.attach(worker.targetId);
  let setup;
  const off = b.on(({ method, params }) => {
    if (method !== 'Target.attachedToTarget' || !params.waitingForDebugger) return;
    const { sessionId, targetInfo } = params;
    const send = (method, data = {}) => b.send(method, data, sessionId);
    setup = Promise.all([
      send('Performance.enable'), send('Page.enable'),
      send('Page.addScriptToEvaluateOnNewDocument', { source: script('toolbar', fixture), runImmediately: !!b.toolbarClick }),
    ]).finally(() => send('Runtime.runIfWaitingForDebugger')).then(() => ({ send, targetId: targetInfo.targetId }),
      error => ({ error }));
  });
  await b.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
    filter: [{ type: 'other' }, { type: 'page' }, { type: 'webview' }] });
  const before = await processes(b);
  const start = b.toolbarClick ? await b.toolbarClick() : await sw.eval(`(async () => {
    const click = performance.timeOrigin + performance.now();
    await chrome.action.openPopup();
    return click;
  })()`);
  if (b.toolbarClick) await b.waitTarget(t => t.url === popupUrl && t.type === 'webview');
  off();
  await b.send('Target.detachFromTarget', { sessionId: sw.sessionId });
  const session = await setup;
  assert(session, 'toolbar target not intercepted');
  if (session.error) throw session.error;
  const q = await b.attach(session.targetId);
  assert.equal(await q.eval('location.href'), popupUrl);
  await q.eval('parity.ready');
  await sleep(700); // include follow-up rendering and layout shifts, like perf.mjs
  await costs(b, 'popup', before, session, values, pss, state);
  const open = await q.eval('parity.open()');
  const { documentStart, visible, viewport, origin, ...times } = open;
  Object.assign(state, { documentStart, visible, viewport });
  for (const [key, value] of Object.entries(times)) values['popup.' + key] = value;
  values['popup.clickVisibleMs'] = origin - start + open.visibleMs;
  values['popup.clickFcpMs'] = origin - start + open.fcpMs;
  assert(documentStart && visible && origin >= start, 'missed toolbar startup or fixture');
  await b.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
  if (b.toolbarClick) q.close = b.toolbarClick;
  return q;
}

async function motion(pg, path, state, values) {
  const { frames, ...result } = await pg.eval('parity.motion');
  state.frames[path] = frames;
  for (const [key, value] of Object.entries(result)) values[`${path}.${key}`] = value;
}

async function typing(q, state, values) {
  await q.send('Performance.enable');
  await q.clickSel('#search');
  for (const { query, path, back } of KEYS) {
    await q.eval('parity.armKey()');
    const before = await counters(q);
    if (back) await q.key('Backspace', 'Backspace', 8);
    else await q.type(query.at(-1));
    const key = await q.eval('parity.key');
    const after = await counters(q);
    assert.equal(key?.query, query, path);
    assert.equal(key.index, state.typed++ % KEYS.length + 1, path);
    state.inputPhaseMs[path] = key.phaseMs;
    values[path + '.visibleMs'] = key.visibleMs;
    values[path + '.workMs'] = 1000 * (work(after) - work(before));
  }
}

async function interact(q, fixture, state, values) {
  await q.eval('parity.arm(400)');
  await q.clickSel('[title="Settings"]');
  await motion(q, 'settings.open', state, values);
  await q.waitFor('!document.querySelector("#search") && !!parity.button("Done")');
  await q.eval('parity.arm(400)');
  await press(q, 'Done');
  await motion(q, 'settings.back', state, values);
  assert(await q.eval('parity.list()'), 'Settings did not return to the vault');

  await q.clickSel('[title="Lock all vaults"]');
  state.locked = await q.waitFor(`!document.querySelector('#search, .list .item') && !!parity.button('Unlock')`);
  await q.clickSel('form input[type=password]');
  await q.type(fixture.master);
  await press(q, 'Unlock');
  values['unlock.visibleMs'] = await q.eval('parity.afterClick()');
  state.wasm = await loadedWasm(q);
  await q.close();
}

async function stopWorker(b, pg, old) {
  await b.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'service_worker' }] });
  await pg.send('ServiceWorker.enable');
  const destroyed = Promise.withResolvers();
  const off = b.on(({ method, params }) => {
    if (method === 'Target.targetDestroyed' && params.targetId === old.targetId) destroyed.resolve();
  });
  const timer = setTimeout(() => destroyed.reject(Error('worker did not stop')), 10000);
  try {
    const stop = b.send('Target.closeTarget', { targetId: old.targetId });
    await Promise.all([stop, destroyed.promise]);
  } finally {
    clearTimeout(timer);
    off();
    await b.send('Target.setDiscoverTargets', { discover: false });
  }
}

async function menu(b, isWorker, fixture, { PAGE, sleep, shadowButtons }, state, values, cold) {
  const path = cold ? 'menu.cold' : 'menu.warm';
  const pg = await b.newPage(PAGE, { before: s => s.send('Page.addScriptToEvaluateOnNewDocument', { source: script('page', fixture) }) });
  await sleep(400);
  assert(await pg.eval(`parity.documentStart && parity.empty() && !document.querySelector('[data-ward-menu]')`), 'pre-filled site');
  const old = await b.waitTarget(isWorker);
  if (cold) await stopWorker(b, pg, old);
  await pg.eval('parity.arm(500)');
  const before = (await b.targets()).filter(isWorker);
  assert(cold ? before.length === 0 : before.length === 1 && before[0].targetId === old.targetId, 'wrong worker state');
  await pg.clickSel('#u');
  values[path + '.openMs'] = await pg.eval('parity.opened');
  const { root } = await pg.send('DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await pg.send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-ward-menu]' });
  const { node } = await pg.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
  const { object } = await pg.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId });
  const result = await pg.send('Runtime.callFunctionOn', { objectId: object.objectId, awaitPromise: true, returnByValue: true,
    functionDeclaration: 'function() { return parity.menuVisible(this); }' });
  assert(!result.exceptionDetails, 'menu login never became visible');
  values[path + '.visibleMs'] = result.result.value;
  await motion(pg, path, state, values);
  const current = await b.waitTarget(isWorker);
  assert.equal(current.targetId !== old.targetId, cold, 'worker did not stay warm or restart cold');
  if (cold) Object.assign(state, { coldWorker: current.targetId, stopped: true });
  else state.warmWorker = current.targetId;
  await sleep(450); // leave Ward's real 400 ms visibility and trusted-press protection in place
  const buttons = await shadowButtons(pg);
  const matches = buttons.filter(btn => btn.text.includes('Login Test') && btn.text.includes(fixture.username));
  assert.equal(matches.length, 1, 'missing or ambiguous login in the closed shadow menu');
  const { x, y } = matches[0];
  assert(await pg.eval('parity.blank()'), 'autofill before selection');
  assert(await pg.eval(`document.elementFromPoint(${x}, ${y}) === document.querySelector('[data-ward-menu]')`), 'covered menu');
  const firstPress = await pg.eval('parity.down');
  await pg.click(x, y);
  values[path + '.fillMs'] = await pg.waitFor(`parity.down > ${firstPress} && parity.filled() && parity.fillMs`);
  state.fills++;
  await pg.close();
}

export async function measure(ward, front, build, fixture, { pss, vivaldi }) {
  const { sleep, PAGE, VAULT } = ward;
  const origin = new URL(`chrome-extension://${build.id}/`);
  const workerUrl = new URL(build.worker, origin).href, popupUrl = new URL(build.popup, origin).href;
  assert(workerUrl.startsWith(origin.href) && popupUrl.startsWith(origin.href), 'expected local extension worker and popup');
  const matches = t => t.type === 'service_worker' && t.url === workerUrl;
  const launch = vivaldi ? vivaldiLaunch(ward.launch, matches, build.name) : ward.launch;
  const args = [...front.args, '--no-proxy-server'];
  const b = await launch({ extensions: [build.dir], args });
  const state = { frames: {}, inputPhaseMs: {}, typed: 0, fills: 0 }, values = {};
  try {
    state.browser = (await b.send('Browser.getVersion')).product;
    const first = await b.waitTarget(matches);
    state.extensionId = new URL(first.url).host;
    await login(b, popupUrl, fixture, VAULT, values);
    await sleep(1000);
    // Each step several times in the same browser: one busy moment on the host then moves one reading, not the sample.
    const rounds = [];
    const round = async step => { const one = {}; await step(one); rounds.push(one); };
    let site;
    for (let n = 1; n <= ROUNDS; n++) await round(async one => {
      await site?.close();
      site = await b.newPage(null, { before: s => s.send('Performance.enable') });
      const before = await processes(b);
      await site.goto(PAGE);
      await sleep(2000);
      await costs(b, 'page', before, site, one, pss, state);
      one['page.loadMs'] = await site.eval('performance.getEntriesByType("navigation")[0].loadEventEnd');
      assert(await site.eval(`location.href === '${PAGE}' && !!document.querySelector('#u')`), 'login fixture did not load');
    });
    for (let n = 1; n <= ROUNDS; n++) await round(async one => {
      const q = await toolbar(b, await b.waitTarget(matches), popupUrl, fixture, sleep, state, one, pss);
      state.version = await q.eval('chrome.runtime.getManifest().version');
      state.items = fixture.items; // the visible total was verified by the popup binding
      await typing(q, state, one);
      if (n === ROUNDS) return interact(q, fixture, state, one);
      await q.close();
      await sleep(200);
    });
    await site.close();
    for (const cold of [false, true]) for (let n = 1; n <= ROUNDS; n++) await round(one => menu(b, matches, fixture, ward, state, one, cold));
    Object.assign(values, combine(rounds));
    state.rounds = rounds;
    await pageBytes(b, PAGE, sleep, state, values);
    // CDP durations have microsecond resolution. Strip only floating-point subtraction noise.
    for (const key of Object.keys(values)) if (key.endsWith('Ms')) values[key] = Math.round(values[key] * 1000) / 1000;
  } finally {
    await b.close();
  }
  if (fixture.items === 2000) {
    state.direct = await directSearch(launch, args, build, matches);
    Object.assign(values, directMetrics(state.direct));
  }
  return { state, values };
}
