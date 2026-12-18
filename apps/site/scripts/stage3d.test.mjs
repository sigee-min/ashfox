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

// Real Chrome WebGL2 Studio 3D stage: held mount HUD replay, world switch, 404 recovery & remount.
const held = new Map();
const holdPaths = new Set();
const failPaths = new Set();
const waiters = [];
const notify = () => {
  for (const fn of waiters.splice(0)) fn();
};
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
    else if (cmd === 'release') {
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
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (failPaths.has(pathname)) return void res.writeHead(404).end();
  if (holdPaths.has(pathname)) {
    held.set(pathname, { req, res });
    notify();
    return;
  }
  serveStaticFile(req, res, { rootDir: siteDist, pathname, cacheControl: 'no-store' });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const chrome = new ChromeRenderer({ observerBundle: null });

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
      const qa = (s) => [...document.querySelectorAll(s)];
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m, n = 400) => {
        for (let i = 0; i < n; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); }
        throw new Error('Timeout: ' + m);
      };
      const ctrl = (cmd, body) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
      const errors = [];
      window.addEventListener('error', (e) => errors.push(e.message || 'error'));
      window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const open = (id) => { history.pushState(null, '', '/assets/?asset=' + id); window.dispatchEvent(new PopStateEvent('popstate')); };

      const geckoPath = '/media/catalog/climbing-gecko.glb';
      await ctrl('hold', { path: geckoPath });
      open('climbing_gecko');
      await ctrl('wait-held', { path: geckoPath });
      eq(q('[data-stage-loading]').hidden, false, 'loading visible while held');
      q('[data-hud-wireframe]').click();
      qa('[data-clip-btn]')[1].click();
      await ctrl('release', { path: geckoPath });
      await until(() => q('[data-inspector-3d]').dataset.ready === 'true', 'gecko ready');
      eq(q('[data-hud-wireframe]').getAttribute('aria-pressed'), 'true', 'pending wireframe applied');
      ok(q('[data-hud-tris]').textContent.includes('tris'), 'live tris badge populated');

      const failPath = '/media/catalog/firefly-spiral.glb';
      await ctrl('fail', { path: failPath });
      open('firefly_spiral');
      await until(() => q('[data-stage-loading]').hidden && q('[data-inspector-3d]').hidden, '404 hid host3d');
      await ctrl('unfail', { path: failPath });
      open('climbing_gecko');
      await until(() => !q('[data-inspector-3d]').hidden && q('[data-inspector-3d]').dataset.ready === 'true', 'remount ready');
      const canvas = q('[data-inspector-3d] canvas');
      ok(canvas && canvas.width > 0 && canvas.height > 0, 'WebGL2 canvas mounted after remount');
      eq(errors.length, 0, 'zero page errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(report.ok, true);
  console.log('stage3d: real Chrome WebGL2 Studio 3D stage verified');
} finally {
  await chrome.close();
  for (const { res } of held.values()) res.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
