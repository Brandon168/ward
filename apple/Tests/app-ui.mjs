// Shared pure-JS app page checks in real headless Chromium:
// item delete (Move to trash + confirmation + read-only guard), live TOTP, and
// all five iPhone / iPhone Duo full-screen layout poses.
import { launch } from '../../scripts/cdp.mjs';
import assert from 'node:assert/strict';

const shared = new URL('../../dist/shared/', import.meta.url);
const before = `
  window.calls = [];
  window.deleted = [];
  window.haptics = [];
  let items = [
    { id: 'n1', type: 2, name: 'Travel Note', username: '', uris: [], notes: 'Passport copy', edit: true },
    { id: 'l1', type: 1, name: 'Example Login', username: 'user@example.org', password: 'secret', hasTotp: true, uris: ['https://example.org'], edit: true },
    { id: 'c1', type: 3, name: 'Visa Card', username: '', uris: [], card: { brand: 'Visa', number: '4111111111111111' }, edit: true },
    { id: 'i1', type: 4, name: 'Home Identity', username: '', uris: [], identity: { firstName: 'Jane', lastName: 'Doe' }, edit: true },
    { id: 'ro1', type: 2, name: 'Shared Org Note', username: '', uris: [], notes: 'Read only', edit: false }
  ];
  window.webkit = {
    messageHandlers: {
      ward: {
        postMessage(msg) {
          window.calls.push(msg);
          const reply = (result, error) => queueMicrotask(() => window.wardReceive({ v: 1, id: msg.id, ...(error ? { error } : { result }) }));
          if (msg.action === 'haptic') { window.haptics.push(msg.payload?.style); return reply({}); }
          if (msg.action === 'archive' || msg.action === 'unarchive') {
            const it = items.find(x => x.id === msg.payload?.id);
            if (msg.action === 'archive') it.archivedDate = '2026-12-30T12:00:00Z';
            else delete it.archivedDate;
            return reply({ id: it.id });
          }
          if (msg.action === 'list') return reply({ locked: false, archive: window.canArchive, items: items.map(({ notes, password, card, identity, edit, ...s }) => s) });
          if (msg.action === 'detail') {
            const it = items.find(x => x.id === msg.payload?.id);
            return it ? reply({ ...it }) : reply(null, 'Not found');
          }
          if (msg.action === 'totp') return reply({ code: '123456', left: 22, period: 30 });
          if (msg.action === 'delete') {
            const it = items.find(x => x.id === msg.payload?.id);
            if (!it || it.edit === false) return reply(null, 'Read only');
            items = items.filter(x => x.id !== it.id);
            window.deleted.push(it.id);
            return reply({ deleted: it.id });
          }
          reply({});
        }
      }
    }
  };
`;

async function applyDuo(page, m) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: m.width, height: m.height, deviceScaleFactor: 2, mobile: true,
  });
  await page.eval(`(() => {
    const m = ${JSON.stringify(m)};
    const r = document.documentElement;
    const px = n => Math.round(Number(n) || 0) + 'px';
    r.style.setProperty('--sa-top', px(m.top));
    r.style.setProperty('--sa-right', px(m.right));
    r.style.setProperty('--sa-bottom', px(m.bottom));
    r.style.setProperty('--sa-left', px(m.left));
    r.style.setProperty('--duo-rail', px(m.railWidth));
    r.style.setProperty('--duo-rail-top', px(m.railTop));
    r.style.setProperty('--duo-rail-bottom', px(m.railBottom));
    r.style.setProperty('--duo-band-lift', px(m.bandLift));
    r.style.setProperty('--duo-band-trailing', px(m.bandTrailing));
    r.dataset.duoRail = String(m.railSide || '');
    if (typeof window.wardLayout === 'function') window.wardLayout(m);
  })()`);
  await new Promise(r => setTimeout(r, 80));
}

const b = await launch({ width: 466, height: 678 });
try {
  const page = await b.newPage(new URL('index.html', shared).href, {
    before: p => p.send('Page.addScriptToEvaluateOnNewDocument', { source: before }),
  });
  await page.waitFor('document.querySelectorAll(".list .item").length === 5', 3000);

  // 1. Closed portrait Duo (466x678, right rail 84pt below clock 0..174)
  await applyDuo(page, { width: 466, height: 678, top: 0, right: 84, bottom: 34, left: 0, railSide: 'right', railWidth: 84, railTop: 190, railBottom: 34, bandLift: 0, bandTrailing: 0 });
  const cp = await page.eval(`(() => {
    const btns = [...document.querySelectorAll('.rail-actions button')].map(b => b.getBoundingClientRect());
    const list = document.querySelector('.list').getBoundingClientRect();
    const header = document.querySelector('header').getBoundingClientRect();
    const kinds = document.querySelector('nav.kinds').getBoundingClientRect();
    const chip = document.querySelector('nav.kinds button').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      btns: btns.map(r => ({ l: r.left, r: r.right, t: r.top, b: r.bottom })),
      list: { r: list.right, b: list.bottom },
      header: { r: header.right, t: header.top },
      kinds: { h: kinds.height, chipH: chip.height },
    };
  })()`);
  assert.equal(cp.overflow, false, 'Closed portrait must not overflow horizontally');
  assert(cp.kinds.h >= cp.kinds.chipH, `Filter chips must not be vertically clipped: ${JSON.stringify(cp.kinds)}`);
  assert.equal(cp.btns.length, 4);
  for (const r of cp.btns) {
    assert(r.l >= 382 && r.r <= 466, `Rail button x out of 84pt strip: ${JSON.stringify(r)}`);
    assert(r.t >= 190 && r.b <= 644, `Rail button y overlaps clock/bottom: ${JSON.stringify(r)}`);
  }
  assert(cp.header.r <= 382, `Search overlaps right rail: ${JSON.stringify(cp.header)}`);
  assert(cp.list.b >= 676, `List must extend edge-to-edge to bottom: ${JSON.stringify(cp.list)}`);

  // Opening + menu from right rail places menu to the LEFT of the rail
  await page.eval(`document.querySelector('.rail-actions button[title="New item"]').click()`);
  await page.waitFor('document.querySelector(".newmenu")', 1000);
  const menuRect = await page.eval(`(() => { const r = document.querySelector('.newmenu').getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; })()`);
  assert(menuRect.r <= 382 && menuRect.l >= 0, `New menu should sit left of right rail: ${JSON.stringify(menuRect)}`);
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

  // 1b. Host width jumping past 600 before WKWebView innerWidth updates must switch cleanly to split without crashing on click
  await page.eval(`window.wardLayout({ width: 678, height: 466, top: 0, right: 84, bottom: 0, left: 0, railSide: 'right', railWidth: 84, railTop: 8, railBottom: 86, bandLift: 0, bandTrailing: 0 })`);
  await page.waitFor('document.querySelector(".split") && document.querySelector(".detail .dhead")', 2000);
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Example Login')).click()`);
  await page.waitFor('document.querySelector(".detail .dhead h1")?.textContent === "Example Login"', 2000);
  assert.equal(await page.eval(`document.querySelector('.err')?.textContent || ''`), '');

  // Return to narrow portrait, then resize wider via viewport alone (without wardLayout) and verify click never errors
  await applyDuo(page, { width: 466, height: 678, top: 0, right: 84, bottom: 34, left: 0, railSide: 'right', railWidth: 84, railTop: 190, railBottom: 34, bandLift: 0, bandTrailing: 0 });
  await page.waitFor('!!document.querySelector(".back-btn")', 2000);
  await page.eval('document.querySelector(".back-btn").click()');
  await page.waitFor('!document.querySelector(".split") && !document.querySelector(".back-btn")', 2000);
  await page.send('Emulation.setDeviceMetricsOverride', { width: 678, height: 466, deviceScaleFactor: 2, mobile: true });
  await page.waitFor('document.querySelector(".split") && document.querySelector(".detail .dhead")', 2000);
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Travel Note')).click()`);
  await page.waitFor('document.querySelector(".detail .dhead h1")?.textContent === "Travel Note"', 2000);
  assert.equal(await page.eval(`document.querySelector('.err')?.textContent || ''`), '');

  // 2. Open portrait Duo (669x951, top 82, bandLift 54, bandTrailing 144, corner clock 525..669 x 0..82)
  await applyDuo(page, { width: 669, height: 951, top: 82, right: 0, bottom: 34, left: 0, railSide: '', railWidth: 0, railTop: 0, railBottom: 0, bandLift: 54, bandTrailing: 144 });
  await page.waitFor('document.querySelector(".split")', 2000);
  const op = await page.eval(`(() => {
    const kids = [...document.querySelectorAll('.bar.top > *')].map(el => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, cls: el.className, l: r.left, r: r.right, t: r.top, b: r.bottom };
    });
    const split = document.querySelector('.split').getBoundingClientRect();
    return { overflow: document.documentElement.scrollWidth > window.innerWidth, kids, split: { l: split.left, r: split.right, t: split.top, b: split.bottom } };
  })()`);
  assert.equal(op.overflow, false, 'Open portrait must not overflow horizontally');
  for (const k of op.kids) {
    assert(k.r <= 525, `Open portrait top-bar child overlaps corner clock: ${JSON.stringify(k)}`);
    assert(k.t >= 20 && k.t < 60, `Open portrait top-bar child not lifted into top band: ${JSON.stringify(k)}`);
  }
  assert(op.split.t >= 82 && op.split.r >= 668 && op.split.b >= 949, `Open portrait split must span full width below band: ${JSON.stringify(op.split)}`);

  // 3. Closed landscape Duo (678x466, right rail 84pt, foot clock 384..466)
  await applyDuo(page, { width: 678, height: 466, top: 0, right: 84, bottom: 0, left: 0, railSide: 'right', railWidth: 84, railTop: 8, railBottom: 86, bandLift: 0, bandTrailing: 0 });
  const cl = await page.eval(`(() => {
    const btns = [...document.querySelectorAll('.rail-actions button')].map(b => b.getBoundingClientRect());
    const split = document.querySelector('.split').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      btns: btns.map(r => ({ l: r.left, r: r.right, t: r.top, b: r.bottom })),
      split: { l: split.left, r: split.right, b: split.bottom },
    };
  })()`);
  assert.equal(cl.overflow, false);
  for (const r of cl.btns) {
    assert(r.l >= 594 && r.r <= 678 && r.t >= 8 && r.b <= 380, `Closed landscape rail overlap: ${JSON.stringify(r)}`);
  }
  assert(cl.split.r <= 595 && cl.split.b >= 464, `Closed landscape split bounds: ${JSON.stringify(cl.split)}`);

  // 4. Open landscape Duo (951x669, right rail 84pt below clock 0..124)
  await applyDuo(page, { width: 951, height: 669, top: 0, right: 84, bottom: 34, left: 0, railSide: 'right', railWidth: 84, railTop: 140, railBottom: 34, bandLift: 0, bandTrailing: 0 });
  const ol = await page.eval(`(() => {
    const btns = [...document.querySelectorAll('.rail-actions button')].map(b => b.getBoundingClientRect());
    const split = document.querySelector('.split').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      btns: btns.map(r => ({ l: r.left, r: r.right, t: r.top, b: r.bottom })),
      split: { r: split.right, b: split.bottom },
    };
  })()`);
  assert.equal(ol.overflow, false);
  for (const r of ol.btns) {
    assert(r.l >= 867 && r.r <= 951 && r.t >= 140 && r.b <= 635, `Open landscape rail overlap: ${JSON.stringify(r)}`);
  }
  assert(ol.split.r <= 868 && ol.split.b >= 667, `Open landscape split bounds: ${JSON.stringify(ol.split)}`);

  // 5. Live TOTP renders on Example Login
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Example Login')).click()`);
  await page.waitFor('document.querySelector(".totp-code")?.textContent === "123 456"', 2000);

  // 6. Read-only note must NOT show Edit or Move to trash
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Shared Org Note')).click()`);
  await page.waitFor('document.querySelector(".dhead h1")?.textContent === "Shared Org Note"', 2000);
  assert.equal(await page.eval(`[...document.querySelectorAll('.detail button')].some(b => /Edit|Move to trash/i.test(b.textContent))`), false);

  // 7. Delete a note from detail view with two-step confirm + Cancel test
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Travel Note')).click()`);
  await page.waitFor('document.querySelector(".dhead h1")?.textContent === "Travel Note"', 2000);
  await page.eval(`[...document.querySelectorAll('.detail button')].find(b => b.textContent === 'Move to trash').click()`);
  assert.deepEqual(await page.eval('window.deleted'), [], 'First tap must not delete');
  await page.eval(`[...document.querySelectorAll('.detail button')].find(b => b.textContent === 'Cancel').click()`);
  assert.equal(await page.eval(`[...document.querySelectorAll('.detail button')].some(b => b.textContent === 'Move to trash')`), true);
  await page.eval(`[...document.querySelectorAll('.detail button')].find(b => b.textContent === 'Move to trash').click()`);
  await page.eval(`[...document.querySelectorAll('.detail button')].find(b => b.textContent === 'Confirm move to trash').click()`);
  await page.waitFor('window.deleted.length === 1 && document.querySelectorAll(".list .item").length === 4', 2000);
  assert.deepEqual(await page.eval('window.deleted'), ['n1']);
  assert(await page.eval('window.haptics.includes("success")'));

  // 8. Delete a login from Edit screen on Standard iPhone (390x844)
  await applyDuo(page, { width: 390, height: 844, top: 59, right: 0, bottom: 34, left: 0, railSide: '', railWidth: 0, railTop: 0, railBottom: 0, bandLift: 0, bandTrailing: 0 });
  await page.waitFor('!document.querySelector(".split")', 2000);
  if (await page.eval('!!document.querySelector(".back-btn")')) {
    await page.eval('document.querySelector(".back-btn").click()');
    await page.waitFor('document.querySelectorAll(".list .item").length === 4', 2000);
  }
  await page.eval(`[...document.querySelectorAll('.list .item')].find(b => b.innerText.includes('Example Login')).click()`);
  await page.waitFor('document.querySelector(".dhead h1")?.textContent === "Example Login"', 2000);
  await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Edit').click()`);
  await page.waitFor('document.querySelector("form")', 2000);
  await page.eval(`[...document.querySelectorAll('form button')].find(b => b.textContent === 'Move to trash').click()`);
  await page.eval(`[...document.querySelectorAll('form button')].find(b => b.textContent === 'Confirm move to trash').click()`);
  await page.waitFor('window.deleted.length === 2 && document.querySelectorAll(".list .item").length === 3', 2000);
  assert.deepEqual(await page.eval('window.deleted'), ['n1', 'l1']);

  // 9. An app that can't archive shows no Archived chip; one that can shows it, unclipped at every width
  const chips = () => page.eval(`[...document.querySelectorAll('nav.kinds button')].map(b => b.textContent)`);
  assert.deepEqual(await chips(), ['All', 'Logins', 'Notes', 'Cards', 'IDs']);
  await page.eval(`window.canArchive = true; window.wardReceive({ v: 1, id: '', result: { locked: false } })`);
  await page.waitFor('document.querySelectorAll("nav.kinds button").length === 6', 2000);
  const poses = [
    { width: 320, height: 568 }, { width: 390, height: 844, top: 59 },
    { width: 466, height: 678, right: 84, railSide: 'right', railWidth: 84, railTop: 190 },
    { width: 669, height: 951, top: 82, bandLift: 54, bandTrailing: 144 },
    { width: 678, height: 466, right: 84, railSide: 'right', railWidth: 84, railTop: 8, railBottom: 86 },
    { width: 951, height: 669, right: 84, railSide: 'right', railWidth: 84, railTop: 140 },
  ];
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true }); // the phone's touch sizing
  for (const pose of poses) {
    await applyDuo(page, { top: 0, right: 0, bottom: 34, left: 0, railSide: '', railWidth: 0, railTop: 0, railBottom: 0, bandLift: 0, bandTrailing: 0, ...pose });
    const fit = await page.eval(`(() => { const n = document.querySelector('nav.kinds'), edge = n.getBoundingClientRect().right;
      return { need: n.scrollWidth, have: n.clientWidth, over: n.lastElementChild.getBoundingClientRect().right - edge,
        cut: n.scrollHeight > n.clientHeight, rows: new Set([...n.querySelectorAll('button')].map(b => b.offsetTop)).size }; })()`);
    assert(await page.eval(`matchMedia('(pointer: coarse)').matches`));
    // the narrowest phones scroll the row; a split's list column may wrap it; every other shape shows all six
    if (pose.width > 320) assert(fit.need <= fit.have && fit.over <= 0.5 && !fit.cut && fit.rows <= 2, `Chips clipped at ${pose.width}x${pose.height}: ${JSON.stringify(fit)}`);
  }
  await applyDuo(page, { width: 390, height: 844, top: 59, right: 0, bottom: 34, left: 0, railSide: '', railWidth: 0, railTop: 0, railBottom: 0, bandLift: 0, bandTrailing: 0 });
  // 10. Archive from the details: out of the list and search, into Archived; Unarchive brings it back
  const tap = (sel, text) => page.eval(`[...document.querySelectorAll('${sel}')].find(b => b.textContent.includes('${text}')).click()`);
  const names = () => page.eval(`[...document.querySelectorAll('.list .item b')].map(b => b.textContent)`);
  if (await page.eval('!!document.querySelector(".back-btn")')) await page.eval('document.querySelector(".back-btn").click()');
  await page.waitFor('document.querySelectorAll(".list .item").length === 3', 2000);
  await tap('.list .item', 'Visa Card');
  await page.waitFor('document.querySelector(".dhead h1")?.textContent === "Visa Card"', 2000);
  await tap('button', 'Archive');
  await page.waitFor('document.querySelectorAll(".list .item").length === 2', 2000);
  assert(!(await names()).includes('Visa Card'));
  assert.equal(await page.eval(`document.querySelector('.err').textContent`), 'Archived Visa Card.');
  assert.equal(await page.eval('window.haptics.at(-1)'), 'success');
  await page.eval(`const q = document.getElementById('search'); q.value = 'visa'; q.dispatchEvent(new Event('input'))`);
  assert.deepEqual(await names(), [], 'search skips archived items');
  await tap('nav.kinds button', 'Archived');
  assert.deepEqual(await names(), ['Visa Card']);
  await tap('.list .item', 'Visa Card');
  await page.waitFor('document.querySelector(".dhead h1")?.textContent === "Visa Card"', 2000);
  await tap('button', 'Unarchive');
  await page.waitFor('document.querySelector(".list .empty")?.textContent.includes("visa")', 2000);
  await page.eval(`const s = document.getElementById('search'); s.value = ''; s.dispatchEvent(new Event('input'))`);
  assert.equal(await page.eval(`document.querySelector('.list .empty').textContent`), 'Nothing archived.');
  await tap('nav.kinds button', 'All');
  assert((await names()).includes('Visa Card'));

  console.log('Shared app UI checks (delete, read-only, TOTP, archive, all 5 Duo/iPhone poses) passed');
} finally {
  await b.close();
}
process.exit(0);
