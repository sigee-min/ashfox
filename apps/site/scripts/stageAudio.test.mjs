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

const failPaths = new Set();
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname.startsWith('/__ctrl/')) {
    let raw = '';
    for await (const c of req) raw += c;
    const { path: target } = raw ? JSON.parse(raw) : {};
    if (pathname === '/__ctrl/fail') failPaths.add(target);
    else failPaths.delete(target);
    return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  }
  if (failPaths.has(pathname)) return void res.writeHead(404).end();
  if (pathname === '/__landing-audio') {
    const html = readFileSync(path.join(siteDist, 'index.html'), 'utf8');
    const [btn] = html.match(/<button[^>]*data-stage-audio="[^"]+"[\s\S]*?<\/button>/u) ?? [];
    assert.ok(btn);
    return void res
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        html.replace(
          btn,
          btn +
            btn.replace(
              /data-stage-audio="[^"]+"/u,
              'data-stage-audio="/media/catalog/ferry-bell.wav"',
            ),
        ),
      );
  }
  serveStaticFile(req, res, { rootDir: siteDist, pathname, rangeRequests: true });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const sharedChrome = globalThis.__ashfoxSiteChrome;
const chrome = sharedChrome ?? new ChromeRenderer({ observerBundle: null });
const clickGesture = async (page) => {
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.cdp('Input.dispatchMouseEvent', {
      type,
      x: 10,
      y: 10,
      button: 'left',
      clickCount: 1,
    });
};

try {
  const studioRes = await chrome.withPage(async (page) => {
    await page.cdp('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.navigate(`${baseUrl}/assets/?asset=evening_marsh`);
    await clickGesture(page);
    return page.evaluate(`(async () => {
      const q = (s) => document.querySelector(s);
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const until = async (fn, m) => { for (let i = 0; i < 250; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error('Timeout: ' + m); };
      const ctrl = (cmd, path) => fetch('/__ctrl/' + cmd, { method: 'POST', body: JSON.stringify({ path }) });
      const errors = [];
      addEventListener('error', (e) => errors.push(e.message || 'error'));
      addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
      const hashCanvas = (c) => {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lit = 0, h = 2166136261;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 0) lit += 1;
          h = Math.imul(h ^ d[i] ^ (d[i + 1] << 8) ^ (d[i + 2] << 16) ^ (d[i + 3] << 24), 16777619) >>> 0;
        }
        return { lit, h };
      };
      const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const audio = q('[data-studio-audio]'), canvas = q('[data-audio-canvas]'), playBtn = q('[data-audio-play]');
      await until(() => !q('[data-stage-audio]').hidden && canvas.width > 0, 'audio stage ready');
      await raf2();
      const baseHash = hashCanvas(canvas);
      ok(baseHash.lit > 50, 'Canvas2D rendered waveform bars');
      playBtn.click(); await until(() => !audio.paused && playBtn.getAttribute('aria-pressed') === 'true', 'playing');
      playBtn.click(); await until(() => audio.paused, 'paused');
      q('[data-audio-variant="alternate"]').click();
      await until(() => audio.src.includes('evening-marsh-alternate.wav'), 'alt src');
      await raf2();
      ok(hashCanvas(canvas).h !== baseHash.h, 'alternate variant redrew waveform');
      await ctrl('fail', '/media/catalog/ferry-bell.wav');
      q('[data-studio-back]').click(); q('[data-gallery-card="ferry_bell"]').click();
      await until(() => audio.src.includes('ferry-bell.wav'), 'ferry_bell loaded');
      audio.load(); await until(() => Boolean(audio.error), '404 audio load error propagated');
      await ctrl('unfail', '/media/catalog/ferry-bell.wav');
      eq(errors.length, 0, 'zero studio audio page errors: ' + errors.join('; '));
      return { ok: true };
    })()`);
  });
  assert.equal(studioRes.ok, true);
  const landingRes = await chrome.withPage(async (page) => {
    await page.navigate(`${baseUrl}/__landing-audio?fastLayout=1`);
    await clickGesture(page);
    return page.evaluate(`(() => {
      const [a, b] = [...document.querySelectorAll('[data-stage-audio]')];
      a.click(); if (a.getAttribute('aria-pressed') !== 'true') throw new Error('first active');
      b.click(); if (a.getAttribute('aria-pressed') !== 'false' || b.getAttribute('aria-pressed') !== 'true') throw new Error('switch');
      b.click(); return { ok: b.getAttribute('aria-pressed') === 'false' };
    })()`);
  });
  assert.equal(landingRes.ok, true);
  console.log(
    'stageAudio: real Chrome Canvas2D waveform, HTMLAudioElement & landing audio verified',
  );
} finally {
  if (!sharedChrome) await chrome.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
}
