import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewerMounts } from '../../../scripts/landing/viewer/mounts.js';

const require = createRequire(import.meta.url);
const siteDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
require('../../../scripts/tests/tsRegister.js').register();
const { ChromeRenderer } = require('../../../apps/cli/src/observe/chrome.ts');
const { serveStaticFile } = require('../../../scripts/shared/staticServer.js');

// 1. Pure data: AbortSignal ownership in createViewerMounts (no DOM fakes).
{
  const loads = [];
  const controllers = [];
  const mounts = createViewerMounts((host) => {
    const calls = [];
    const ctrl = {
      host,
      calls,
      load: (src) =>
        new Promise((resolve) => {
          loads.push({ src, finish: () => resolve({ src }) });
        }),
      stop: () => calls.push('stop'),
      dispose: () => calls.push('dispose'),
    };
    controllers.push(ctrl);
    return ctrl;
  });
  const first = new AbortController();
  const second = new AbortController();
  const host = {};
  const p1 = mounts.mount(host, 'first.glb', { signal: first.signal });
  const p2 = mounts.mount(host, 'second.glb', { signal: second.signal });
  first.abort();
  assert.equal(controllers.length, 1);
  assert.deepEqual(controllers[0].calls, [], 'older signal cannot stop a reused controller');
  loads[0].finish();
  assert.equal(await p1, null);
  loads[1].finish();
  assert.equal(await p2, controllers[0]);
  assert.equal(await mounts.mount({}, 'aborted.glb', { signal: first.signal }), null);
  assert.equal(controllers.length, 1, 'pre-aborted mount must not replace current host');
  const p3 = mounts.mount({}, 'third.glb');
  second.abort();
  loads[2].finish();
  assert.equal(await p3, controllers[1]);
  assert.deepEqual(controllers[1].calls, [], 'older signal cannot stop another host');
}

// 2. Real Chrome WebGL2 Studio 3D stage: pending HUD replay, asset switch, held/late cancellation,
//    load failure propagation & remount on the built /assets/ page.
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
    const check = () => {
      if (!held.has(p)) return waiters.push(check);
      clearTimeout(t);
      resolve();
    };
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
  if (failPaths.has(pathname)) {
    res.writeHead(404).end();
    return;
  }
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
      const open = (id) => {
        history.pushState(null, '', '/assets/?asset=' + id);
        window.dispatchEvent(new PopStateEvent('popstate'));
      };

      // 2a. Pending HUD commands queued during held initial GLB mount replay cleanly on ready.
      const geckoPath = '/media/catalog/climbing-gecko.glb';
      await ctrl('hold', { path: geckoPath });
      open('climbing_gecko');
      await ctrl('wait-held', { path: geckoPath });
      eq(q('[data-stage-loading]').hidden, false, 'loading visible while held');
      q('[data-hud-wireframe]').click();
      const altBackdrop = qa('[data-hud-backdrop]')[1];
      altBackdrop.click();
      q('[data-motion-speed="0.5"]').click();
      const clipBtns = qa('[data-clip-btn]');
      ok(clipBtns.length >= 2, 'gecko has >= 2 clips');
      clipBtns[1].click();
      q('[data-motion-play]').click();
      await ctrl('release', { path: geckoPath });
      await until(() => q('[data-inspector-3d]').dataset.ready === 'true', 'gecko ready');
      eq(q('[data-stage-loading]').hidden, true, 'loading hidden after ready');
      eq(q('[data-hud-wireframe]').getAttribute('aria-pressed'), 'true', 'pending wireframe applied');
      eq(altBackdrop.getAttribute('aria-pressed'), 'true', 'pending backdrop applied');
      eq(q('[data-motion-speed="0.5"]').getAttribute('aria-pressed'), 'true', 'pending speed applied');
      eq(qa('[data-clip-btn]')[1].getAttribute('aria-pressed'), 'true', 'pending clip applied');
      eq(q('[data-motion-play]').getAttribute('aria-pressed'), 'false', 'pending pause applied');
      ok(q('[data-hud-tris]').textContent.includes('tris'), 'live tris badge populated');

      // 2b. Switching to a held world resets HUD to fly mode & blocks stale state until world loads.
      const worldPath = '/media/catalog/worlds/dawn-salt-flats/dawn_salt_flats.world.json';
      await ctrl('hold', { path: worldPath });
      open('dawn_salt_flats');
      await ctrl('wait-held', { path: worldPath });
      eq(q('[data-hud-cam-mode="fly"]').getAttribute('aria-pressed'), 'true', 'world starts in fly mode');
      q('[data-hud-cam-mode="orbit"]').click();
      await ctrl('release', { path: worldPath });
      await until(() => q('[data-inspector-3d]').dataset.ready === 'true', 'world ready');
      eq(q('[data-hud-cam-mode="orbit"]').getAttribute('aria-pressed'), 'true', 'world queued orbit applied');

      // 2c. Load failure (404 GLB) propagates cleanly to unavailable UI; remounting valid GLB recovers.
      const failPath = '/media/catalog/firefly-spiral.glb';
      await ctrl('fail', { path: failPath });
      open('firefly_spiral');
      await until(() => q('[data-stage-loading]').hidden && q('[data-inspector-3d]').hidden, '404 hid host3d');
      ok(q('[data-stage-3d] [role="status"]:not([hidden])'), '404 showed unavailable status');
      await ctrl('unfail', { path: failPath });
      open('climbing_gecko');
      await until(() => !q('[data-inspector-3d]').hidden && q('[data-inspector-3d]').dataset.ready === 'true', 'remount after 404 ready');
      const canvas = q('[data-inspector-3d] canvas');
      ok(canvas && canvas.width > 0 && canvas.height > 0, 'real WebGL2 canvas mounted after remount');

      // 2d. Navigating away from a held 3D mount to sprite, sound, and gallery cancels late commit.
      for (const [dest, id, glbPath] of [
        ['enamel_meter', 'clockwork_tram', '/media/catalog/clockwork-tram.glb'],
        ['evening_marsh', 'tideline_heron', '/media/catalog/tideline-heron.glb'],
        ['close', 'aurora_pulse', '/media/catalog/aurora-pulse.glb'],
      ]) {
        await ctrl('hold', { path: glbPath });
        open(id);
        await ctrl('wait-held', { path: glbPath });
        eq(q('[data-stage-loading]').hidden, false, dest + ' loading visible');
        if (dest === 'close') q('[data-studio-back]').click();
        else open(dest);
        eq(q('[data-stage-loading]').hidden, true, dest + ' loading hidden immediately');
        if (dest !== 'close') eq(q('[data-stage-3d]').hidden, true, dest + ' hid 3D stage');
        await ctrl('release', { path: glbPath });
        await new Promise((r) => setTimeout(r, 80));
        if (dest === 'close') eq(q('[data-studio-app]').dataset.studioMode, 'gallery', 'stayed in gallery');
        else eq(q('[data-stage-3d]').hidden, true, dest + ' late GLB did not reveal 3D stage');
      }
      eq(errors.length, 0, 'zero page errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(report.ok, true);
  console.log('stage3d: pure mount ownership + real Chrome WebGL2 Studio 3D stage verified');
} finally {
  await chrome.close();
  for (const { res } of held.values()) res.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
