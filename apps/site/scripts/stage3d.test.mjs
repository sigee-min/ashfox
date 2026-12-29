import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const siteDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');
const { serveStaticFile } = require('../../../scripts/shared/staticServer.js');

const held = new Map();
const holdPaths = new Set();
const failPaths = new Set();
const waiters = [];
const notify = () => waiters.splice(0).forEach((fn) => fn());
const waitForHeld = (p) =>
  new Promise((resolve, reject) => {
    if (held.has(p)) return resolve();
    const t = setTimeout(() => reject(new Error(`Timed out waiting for held ${p}`)), 15000);
    const check = () => (held.has(p) ? (clearTimeout(t), resolve()) : waiters.push(check));
    waiters.push(check);
  });

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname.startsWith('/__ctrl/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const cmd = pathname.slice(8);
    if (cmd === 'hold') holdPaths.add(body.path);
    else if (cmd === 'fail') failPaths.add(body.path);
    else if (cmd === 'unfail') failPaths.delete(body.path);
    else if (cmd === 'wait-held') await waitForHeld(body.path);
    else if (cmd === 'drop') {
      held.get(body.path).res.writeHead(404).end();
      held.delete(body.path);
    } else if (cmd === 'release') {
      const pair = held.get(body.path);
      held.delete(body.path);
      holdPaths.delete(body.path);
      if (pair)
        serveStaticFile(pair.req, pair.res, {
          rootDir: siteDist,
          pathname: body.path,
          cacheControl: 'no-store',
        });
    }
    return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  }
  if (failPaths.has(pathname)) return void res.writeHead(404).end();
  if (holdPaths.has(pathname)) return void (held.set(pathname, { req, res }), notify());
  serveStaticFile(req, res, { rootDir: siteDist, pathname, cacheControl: 'no-store' });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const sharedChrome = globalThis.__ashfoxSiteChrome;
const chrome = sharedChrome ?? new ChromeRenderer({ observerBundle: null });

try {
  const report = await chrome.withPage(async (page) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(`${baseUrl}/assets/?asset=enamel_meter`);
    return page.evaluate(`(async () => {
      const q = (s) => document.querySelector(s);
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m) => { for (let i = 0; i < 400; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('Timeout: ' + m); };
      const ctrl = (cmd, path) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify({ path }) });
      const errors = [];
      addEventListener('error', (e) => errors.push(e.message || 'error'));
      addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const open = (id) => { history.pushState(null, '', '/assets/?asset=' + id); dispatchEvent(new PopStateEvent('popstate')); };
      // The viewer loader: real script events from a held file, and its timeout fired by hand.
      const viewer = q('[data-viewer-src]').dataset.viewerSrc, retry = q('[data-stage-retry]');
      const tags = () => [...document.querySelectorAll('script[src="' + viewer + '"]')];
      const only = (tag, m) => ok(tags().length === 1 && tags()[0] === tag, m);
      const failed = () => until(() => !retry.hidden && !q('[data-stage-poster]').hidden, 'poster and retry');
      const realTimeout = window.setTimeout.bind(window), listen = EventTarget.prototype.addEventListener;
      let expire, listeners = 0;
      window.setTimeout = (fn, ms) => (ms === 15000 ? ((expire = fn), 0) : realTimeout(fn, ms));
      HTMLScriptElement.prototype.addEventListener = function (...args) { listeners += 1; listen.apply(this, args); };
      eq(tags().length, 0, 'the viewer starts lazily');
      await ctrl('hold', viewer); open('gliding_ray'); await ctrl('wait-held', viewer);
      const [first] = tags(), abort = new AbortController();
      const gone = window.ashfoxWhenViewer(abort.signal), kept = window.ashfoxWhenViewer();
      abort.abort(); eq((await gone).status, 'cancelled', 'one waiter aborts');
      expire(); eq((await kept).status, 'unavailable', 'the timeout ends the wait'); await failed();
      only(first, 'two waiters share one script');
      await ctrl('drop', viewer); await until(() => !tags().length, 'a late error drops the script');
      retry.click(); await ctrl('wait-held', viewer); const [second] = tags();
      first.dispatchEvent(new Event('error')); only(second, 'one replacement, kept from a stale completion');
      await ctrl('drop', viewer); await failed(); eq(tags().length, 0, 'an ordinary failure drops the script');
      retry.click(); await ctrl('wait-held', viewer); const [third] = tags();
      expire(); await failed(); retry.click(); only(third, 'a new wait joins the pending script');
      expire(); await failed(); await ctrl('release', viewer); await until(() => window.ashfoxViewer, 'late success');
      retry.click(); await until(() => q('[data-inspector-3d]').dataset.ready === 'true', 'late success is used');
      only(third, 'no second evaluation'); eq(listeners, 0, 'waits add no script listeners');
      window.setTimeout = realTimeout;
      const gecko = '/media/catalog/climbing-gecko.glb', firefly = '/media/catalog/firefly-spiral.glb';
      await ctrl('hold', gecko); open('climbing_gecko'); await ctrl('wait-held', gecko);
      eq(q('[data-stage-loading]').hidden, false, 'loading visible while held');
      q('[data-hud-wireframe]').click(); const clip = q('[data-motion-clip]'); clip.selectedIndex = 1; clip.dispatchEvent(new Event('change', { bubbles: true }));
      await ctrl('release', gecko);
      await until(() => q('[data-inspector-3d]').dataset.ready === 'true', 'gecko ready');
      eq(q('[data-hud-wireframe]').getAttribute('aria-pressed'), 'true', 'pending wireframe applied');
      eq(clip.selectedIndex, 1, 'pending clip applied');
      ok(q('[data-hud-tris]').textContent.includes('triangles'), 'live tris badge populated');
      await ctrl('fail', firefly); open('firefly_spiral');
      await until(() => q('[data-stage-loading]').hidden && q('[data-inspector-3d]').hidden, '404 hid host3d');
      ok(!q('[data-stage-poster]').hidden && !q('[data-stage-retry]').hidden, '404 keeps the picture and offers a retry');
      await ctrl('unfail', firefly); open('climbing_gecko');
      await until(() => !q('[data-inspector-3d]').hidden && q('[data-inspector-3d]').dataset.ready === 'true' && q('[data-inspector-3d] canvas')?.width > 0, 'remount ready');
      const canvas = q('[data-inspector-3d] canvas');
      ok(canvas && canvas.width > 0 && canvas.height > 0, 'WebGL2 canvas mounted after remount');
      eq(errors.length, 0, 'zero page errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(report.ok, true);
  console.log('stage3d: real Chrome WebGL2 Studio 3D stage verified');
} finally {
  if (!sharedChrome) await chrome.close();
  for (const { res } of held.values()) res.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
