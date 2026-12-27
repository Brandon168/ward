// Vivaldi exposes its toolbar as HTML. Use trusted clicks on the real button, without private browser APIs.
// The regular Target.createTarget can leave an unattached tab in this browser. Create our test tabs via
// the public tabs API in Ward's existing worker and then use the same CDP sessions as for Chromium.
import assert from 'node:assert/strict';

export function vivaldiLaunch(launch, isWorker, name) {
  return async options => {
    const b = await launch({ ...options, headless: false, args: [...options.args, '--window-size=1280,800'] });
    try {
      const window = await b.waitTarget(t => t.type === 'app' && t.url.endsWith('/window.html'));
      const ui = await b.attach(window.targetId);
      const button = `button[aria-label=${JSON.stringify(name)}]`;
      await ui.waitFor(`document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(button)})?.offsetWidth`);
      b.toolbarClick = async () => {
        await ui.eval(`addEventListener('pointerdown', e => {
          if (e.isTrusted) window.parityClick = performance.timeOrigin + performance.now();
        }, {capture: true, once: true}); window.parityClick = null`);
        await ui.clickSel(button);
        const start = await ui.eval('window.parityClick');
        assert(start, 'missing trusted Vivaldi toolbar press');
        return start;
      };
      b.newPage = async (url, { before } = {}) => {
        const blank = 'about:blank#' + crypto.randomUUID();
        const sw = await b.attach((await b.waitTarget(isWorker)).targetId);
        await sw.waitFor('!!globalThis.chrome?.tabs?.create', 5000);
        // Attaching to the provisional target before its renderer is ready can stall Page.enable.
        await sw.eval(`(async () => {
          const tab = await chrome.tabs.create({ url: ${JSON.stringify(blank)}, active: true });
          await new Promise((resolve, reject) => {
            const finish = () => { chrome.tabs.onUpdated.removeListener(updated); resolve(); };
            const updated = (id, change) => { if (id === tab.id && change.status === 'complete') finish(); };
            chrome.tabs.onUpdated.addListener(updated);
            chrome.tabs.get(tab.id).then(t => { if (t.status === 'complete') finish(); }, reject);
          });
        })()`);
        await b.send('Target.detachFromTarget', { sessionId: sw.sessionId });
        const target = await b.waitTarget(t => t.type === 'page' && t.url === blank);
        const pg = await b.attach(target.targetId);
        await pg.send('Page.enable');
        await pg.send('Runtime.enable');
        await before?.(pg);
        if (url) await pg.goto(url);
        return pg;
      };
      return b;
    } catch (e) {
      await b.close();
      throw e;
    }
  };
}
