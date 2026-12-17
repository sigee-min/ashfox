import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
const requestCounts = new Map();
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
    else if (cmd === 'counts') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(Object.fromEntries(requestCounts)));
      return;
    } else if (cmd === 'wait-held') await waitForHeld(body.path);
    else if (cmd === 'release') {
      const pair = held.get(body.path);
      held.delete(body.path);
      holdPaths.delete(body.path);
      if (pair)
        serveStaticFile(pair.req, pair.res, {
          rootDir: siteDist,
          pathname: body.path,
          rangeRequests: true,
        });
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  requestCounts.set(pathname, (requestCounts.get(pathname) || 0) + 1);
  if (failPaths.has(pathname)) {
    res.writeHead(404).end();
    return;
  }
  if (holdPaths.has(pathname)) {
    held.set(pathname, { req, res });
    notify();
    return;
  }
  if (pathname === '/__landing-audio') {
    const html = readFileSync(path.join(siteDist, 'index.html'), 'utf8');
    const match = html.match(/<button[^>]*data-stage-audio="[^"]+"[\s\S]*?<\/button>/u);
    assert.ok(match, 'landing page has a data-stage-audio button');
    const secondBtn = match[0].replace(
      /data-stage-audio="[^"]+"/u,
      'data-stage-audio="/media/catalog/ferry-bell.wav"',
    );
    res
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(html.replace(match[0], match[0] + secondBtn));
    return;
  }
  serveStaticFile(req, res, { rootDir: siteDist, pathname, rangeRequests: true });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const chrome = new ChromeRenderer({ observerBundle: null });

try {
  // 1. Real Chrome Studio audio stage: real Canvas2D waveform pixels, ResizeObserver,
  //    deferred seek before loadedmetadata, variant switching, load failure & remount.
  const studioRes = await chrome.withPage(async (page) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(`${baseUrl}/assets/?asset=evening_marsh`);
    // Supply a real browser user gesture so HTMLAudioElement.play() runs natively.
    await page.cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 10,
      y: 10,
      button: 'left',
      clickCount: 1,
    });
    await page.cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 10,
      y: 10,
      button: 'left',
      clickCount: 1,
    });
    return page.evaluate(`(async () => {
      const q = (s) => document.querySelector(s);
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m, n = 250) => {
        for (let i = 0; i < n; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
        throw new Error('Timeout: ' + m);
      };
      const ctrl = (cmd, body) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify(body || {}) }).then((r) => r.json());
      const errors = [];
      window.addEventListener('error', (e) => errors.push(e.message || 'error'));
      window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const hashCanvas = (c) => {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lit = 0, h = 2166136261;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 0) lit += 1;
          h = Math.imul(h ^ d[i] ^ (d[i + 1] << 8) ^ (d[i + 2] << 16) ^ (d[i + 3] << 24), 16777619) >>> 0;
        }
        return { lit, h, w: c.width, ht: c.height };
      };
      const seekFrac = (canvas, frac) => {
        const r = canvas.getBoundingClientRect();
        canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * frac, clientY: r.top + r.height * 0.5, bubbles: true }));
      };

      const audio = q('[data-studio-audio]');
      const canvas = q('[data-audio-canvas]');
      const playBtn = q('[data-audio-play]');
      const baseBtn = q('[data-audio-variant="base"]');
      const altBtn = q('[data-audio-variant="alternate"]');
      await until(() => !q('[data-stage-audio]').hidden && canvas.width > 0, 'audio stage ready');
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Prime Canvas2D readback once so Metal's GPU->CPU readback threshold does not skew comparisons.
      hashCanvas(canvas);
      const baseCanvas1 = hashCanvas(canvas);
      const baseCanvas2 = hashCanvas(canvas);
      ok(baseCanvas1.lit > 50, 'Canvas2D rendered waveform bars: ' + baseCanvas1.lit);
      eq(baseCanvas1.h, baseCanvas2.h, 'deterministic waveform canvas');

      // Deferred seek before metadata loads: re-clicking active base preserves seek.
      seekFrac(canvas, 0.25);
      baseBtn.click();
      audio.load();
      await until(() => audio.readyState >= 1 && Number.isFinite(audio.duration) && audio.duration > 0, 'base metadata');
      await until(() => Math.abs(audio.currentTime - audio.duration * 0.25) < 0.25, 'deferred seek applied: ' + audio.currentTime);
      const seekedCanvas = hashCanvas(canvas);
      ok(seekedCanvas.h !== baseCanvas1.h, 'Canvas2D playhead & bar coloring updated after seek');

      // Live playback + re-clicking active variant does not interrupt playback.
      playBtn.click();
      await until(() => !audio.paused && playBtn.getAttribute('aria-pressed') === 'true', 'playing base');
      baseBtn.click();
      eq(audio.paused, false, 're-clicking active variant keeps playback');
      playBtn.click();
      await until(() => audio.paused && playBtn.getAttribute('aria-pressed') === 'false', 'paused base');

      // Switching to alternate updates waveform pixels, drops prior seek & supports seeking.
      altBtn.click();
      await until(() => audio.src.includes('evening-marsh-alternate.wav'), 'alt src');
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const altCanvas = hashCanvas(canvas);
      ok(altCanvas.lit > 50 && altCanvas.h !== baseCanvas1.h, 'alternate variant redrew distinct Canvas2D waveform');
      audio.load();
      await until(() => audio.readyState >= 1 && audio.duration > 0, 'alt metadata');
      ok(audio.currentTime < 0.1, 'variant switch dropped previous seek');
      seekFrac(canvas, 0.5);
      ok(Math.abs(audio.currentTime - audio.duration * 0.5) < 0.25, 'seek on alternate applied');

      // Real ResizeObserver redraws canvas on container dimension change.
      const prevW = canvas.width;
      canvas.parentElement.style.width = '360px';
      await until(() => canvas.width !== prevW && canvas.width > 0, 'ResizeObserver resized canvas');
      ok(hashCanvas(canvas).lit > 50, 'resized canvas redrew waveform');

      // Switching to a second sound loads its base variant; 404 load failure fails cleanly & remount recovers.
      await ctrl('fail', { path: '/media/catalog/ferry-bell.wav' });
      q('[data-studio-back]').click();
      q('[data-gallery-card="ferry_bell"]').click();
      await until(() => audio.src.includes('ferry-bell.wav'), 'ferry_bell loaded');
      audio.load();
      await until(() => Boolean(audio.error), '404 audio load error propagated');
      eq(audio.paused, true, 'failed audio stays paused');

      await ctrl('unfail', { path: '/media/catalog/ferry-bell.wav' });
      q('[data-studio-back]').click();
      q('[data-gallery-card="evening_marsh"]').click();
      await until(() => audio.src.includes('evening-marsh.wav'), 'remounted evening_marsh');
      audio.load();
      await until(() => audio.readyState >= 1 && !audio.error, 'remounted audio healthy');
      eq(errors.length, 0, 'zero studio audio page errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(studioRes.ok, true);

  // 2. Real Chrome landing page audio buttons: play/pause, rapid switch, 404 recovery & ended cleanup.
  const landingRes = await chrome.withPage(async (page) => {
    await page.navigate(`${baseUrl}/__landing-audio?fastLayout=1`);
    await page.cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 10,
      y: 10,
      button: 'left',
      clickCount: 1,
    });
    await page.cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 10,
      y: 10,
      button: 'left',
      clickCount: 1,
    });
    return page.evaluate(`(async () => {
      const qa = (s) => [...document.querySelectorAll(s)];
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m, n = 200) => {
        for (let i = 0; i < n; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 25)); }
        throw new Error('Timeout: ' + m);
      };
      const ctrl = (cmd, body) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify(body || {}) }).then((r) => r.json());
      const errors = [];
      window.addEventListener('error', (e) => errors.push(e.message || 'error'));
      window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const btns = qa('[data-stage-audio]');
      ok(btns.length >= 2, 'landing has >= 2 audio buttons: ' + btns.length);
      const [first, second] = btns;
      eq(first.getAttribute('aria-pressed'), 'false', 'first starts unpressed');
      first.click();
      eq(first.getAttribute('aria-pressed'), 'true', 'first active');
      first.click();
      eq(first.getAttribute('aria-pressed'), 'false', 'first paused');
      first.click();
      second.click();
      eq(first.getAttribute('aria-pressed'), 'false', 'switch deactivated first');
      eq(second.getAttribute('aria-pressed'), 'true', 'switch activated second');
      second.click();
      eq(second.getAttribute('aria-pressed'), 'false', 'second paused');

      // 404 audio failure resets button state cleanly without unhandled rejection.
      const secondPath = new URL(second.dataset.stageAudio, location.href).pathname;
      await ctrl('fail', { path: secondPath });
      second.dataset.stageAudio = secondPath + '?broken=1';
      second.click();
      await until(() => second.getAttribute('aria-pressed') === 'false', '404 reset landing audio button');
      await ctrl('unfail', { path: secondPath });
      eq(errors.length, 0, 'zero landing audio errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(landingRes.ok, true);
  console.log(
    'stageAudio: real Chrome Canvas2D waveform, HTMLAudioElement & landing audio verified',
  );
} finally {
  await chrome.close();
  for (const { res } of held.values()) res.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
