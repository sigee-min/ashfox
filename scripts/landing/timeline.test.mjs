import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewerMounts } from './viewer/mounts.js';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const siteDist = path.join(repoRoot, 'apps/site/dist');
const siteSrc = path.join(repoRoot, 'apps/site/src');
require('../tests/tsRegister.js');
const {
  getSharedChrome,
  closeSharedChrome,
  runBrowserModule,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');
const { serveStaticFile } = require('../shared/staticServer.js');

const makeTimedGlb = (name, duration, ashfoxLoop) => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const t = new Float32Array([0, duration]);
  const v = new Float32Array([0, 0, 0, 0, 1, 0]);
  const bin = Buffer.concat([
    Buffer.from(pos.buffer),
    Buffer.from(t.buffer),
    Buffer.from(v.buffer),
  ]);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: t.byteLength },
        {
          buffer: 0,
          byteOffset: pos.byteLength + t.byteLength,
          byteLength: v.byteLength,
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        {
          bufferView: 1,
          componentType: 5126,
          count: 2,
          type: 'SCALAR',
          min: [0],
          max: [duration],
        },
        {
          bufferView: 2,
          componentType: 5126,
          count: 2,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [0, 1, 0],
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0, translation: [0, 0, 0] }],
      scenes: [{ nodes: [0] }],
      scene: 0,
      animations: [
        {
          name,
          extras: { ashfoxLoop },
          samplers: [{ input: 1, interpolation: 'LINEAR', output: 2 }],
          channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        },
      ],
    }),
  );
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bPad = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
  const out = Buffer.alloc(28 + jPad.length + bPad.length);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  out.writeUInt32LE(bPad.length, 20 + jPad.length);
  out.writeUInt32LE(0x004e4942, 24 + jPad.length);
  bPad.copy(out, 28 + jPad.length);
  return out;
};

// 1. Pure data: createViewerMounts replacement failure disposes previous controller & recovers cleanly.
{
  const originalHost = {};
  const brokenHost = {};
  const mounts = createViewerMounts((host) => {
    if (host === brokenHost) throw Error('renderer rejected');
    return {
      host,
      load: async () => ({}),
      dispose() {
        this.disposed = true;
      },
    };
  });
  const original = await mounts.mount(originalHost, 'first.glb');
  await assert.rejects(mounts.mount(brokenHost, 'broken.glb'), /renderer rejected/);
  assert.equal(original.disposed, true);
  assert.equal(mounts.active, null);
  const recovered = await mounts.mount(originalHost, 'recovered.glb');
  assert.ok(recovered !== original && mounts.active === recovered);
}

// 2. Real Chrome WebGL2: createViewportHost atomicity when renderer config throws.
try {
  const atomicity = await runBrowserModule(
    `
    import * as THREE from 'three';
    import { createViewportHost } from './packages/render-core/src/viewer/viewportHost';
    export async function run() {
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      let disposed = false;
      const origDispose = renderer.dispose.bind(renderer);
      renderer.setPixelRatio = () => { throw new Error('renderer configuration rejected'); };
      renderer.dispose = () => { disposed = true; origDispose(); };
      let threw = false;
      try { createViewportHost(document.createElement('div'), { createRenderer: () => renderer }); }
      catch (e) { threw = /rejected/.test(String(e)); }
      renderer.forceContextLoss();
      const recovered = createViewportHost(document.createElement('div'));
      const freshRenderer = recovered.renderer !== renderer;
      recovered.dispose();
      return { threw, disposed, freshRenderer };
    }
    `,
    undefined,
    repoRoot,
  );
  assert.deepEqual(atomicity, { threw: true, disposed: true, freshRenderer: true });

  // 3. Real built landing & Studio pages in Chrome: viewerReady handshake, bundle failures (404 /
  //    missing / incomplete), 404 asset fallback alongside sibling, and real rAF timeline throttle/completion.
  const viewerReadySrc = await readFile(path.join(siteSrc, 'viewerReady.js'), 'utf8');
  const oneShotGlb = makeTimedGlb('spore_bloom', 0.125, 'hold_on_last_frame');
  const loopGlb = makeTimedGlb('idle', 0.25, 'loop');
  let viewerMode = 'normal';
  let missingModel = false;
  const server = createServer(async (req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p.startsWith('/handshake/')) {
      const mode = p.slice(11);
      const tag =
        mode === 'missing' ? '' : `<script defer src="/static/viewer-test-${mode}.js"></script>`;
      return res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          `<!doctype html><html><head>${tag}</head><body><script>${viewerReadySrc}</script></body></html>`,
        );
    }
    if (p === '/static/viewer-test-ready.js')
      return res
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end(
          'window.ashfoxViewer={ok:true};window.dispatchEvent(new Event("ashfox:viewer-ready"));',
        );
    if (p === '/static/viewer-test-error.js') return res.writeHead(404).end();
    if (p === '/static/viewer-test-load.js')
      return res.writeHead(200, { 'content-type': 'application/javascript' }).end('');
    if (viewerMode === '404' && /^\/static\/viewer-.*\.js$/.test(p))
      return res.writeHead(404).end();
    if (viewerMode === 'incomplete' && /^\/static\/viewer-.*\.js$/.test(p))
      return res
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end('window.ashfoxViewer={};window.dispatchEvent(new Event("ashfox:viewer-ready"));');
    if (missingModel && p.endsWith('/tideline-heron.glb')) return res.writeHead(404).end();
    if (
      viewerMode === 'strip' &&
      (p === '/' || p === '/ko/' || p === '/assets/' || p === '/ko/assets/')
    ) {
      const htmlPath = path.join(siteDist, p === '/' ? 'index.html' : `${p.slice(1)}index.html`);
      const html = (await readFile(htmlPath, 'utf8')).replace(
        /<script defer src="\/static\/viewer-[^"]+\.js"><\/script>/,
        '',
      );
      return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    }
    if (p === '/test-timeline/oneshot.glb')
      return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(oneShotGlb);
    if (p === '/test-timeline/loop.glb')
      return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(loopGlb);
    serveStaticFile(req, res, { rootDir: siteDist, pathname: p });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const chrome = getSharedChrome();
  try {
    for (const mode of ['ready', 'missing', 'error', 'load']) {
      await chrome.withPage(async (page) => {
        await page.navigate(`${baseUrl}/handshake/${mode}`);
        const out = await page.evaluate(`(async () => {
          const ac = new AbortController(); ac.abort();
          const cancelled = await window.ashfoxWhenViewer(ac.signal);
          const terminal = await window.ashfoxWhenViewer();
          window.ashfoxViewer = { late: true };
          window.dispatchEvent(new Event('ashfox:viewer-ready'));
          return { cancelled: cancelled.status, status: terminal.status, ok: Boolean(terminal.viewer?.ok), same: (await window.ashfoxWhenViewer()) === terminal };
        })()`);
        assert.equal(out.cancelled, 'cancelled');
        assert.equal(out.status, mode === 'ready' ? 'ready' : 'unavailable');
        if (mode === 'ready') assert.equal(out.ok, true);
        assert.equal(out.same, true);
      });
    }
    for (const lang of ['en', 'ko']) {
      const prefix = lang === 'ko' ? '/ko' : '';
      const copy = JSON.parse(
        await readFile(path.join(siteSrc, 'messages', `${lang}.json`), 'utf8'),
      );
      for (const mode of ['404', 'strip', 'incomplete']) {
        viewerMode = mode;
        await chrome.withPage(async (page) => {
          await page.navigate(`${baseUrl}${prefix}/`);
          const hosts = await page.evaluate(`(async () => {
            document.querySelector('[data-stage]').scrollIntoView({ behavior: 'instant' });
            const hs = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
            const end = Date.now() + 8000;
            while (Date.now() < end && !hs.every((h) => h.dataset.phase === 'failed')) await new Promise((r) => setTimeout(r, 40));
            return hs.map((h) => ({ phase: h.dataset.phase, ready: h.dataset.ready, posterHidden: h.querySelector('img')?.hidden, text: h.querySelector('[data-scene-status]')?.textContent, role: h.querySelector('[data-scene-status]')?.getAttribute('role') }));
          })()`);
          assert.equal(hosts.length, 4);
          for (const h of hosts) {
            assert.equal(h.ready, undefined);
            assert.deepEqual(h, {
              phase: 'failed',
              posterHidden: false,
              text: copy.viewerUnavailable,
              role: 'status',
            });
          }
        });
        await chrome.withPage(async (page) => {
          await page.navigate(`${baseUrl}${prefix}/assets/`);
          const st = await page.evaluate(`(async () => {
            document.querySelector('[data-gallery-card]').click();
            const end = Date.now() + 8000;
            while (Date.now() < end) {
              const s = document.querySelector('[data-stage-3d] [role="status"]:not([hidden])');
              if (s) return { text: s.textContent, loadingHidden: document.querySelector('[data-stage-loading]').hidden, hostHidden: document.querySelector('[data-inspector-3d]').hidden };
              await new Promise((r) => setTimeout(r, 40));
            }
            return null;
          })()`);
          assert.deepEqual(st, {
            text: copy.viewerUnavailable,
            loadingHidden: true,
            hostHidden: true,
          });
        });
      }
    }
    viewerMode = 'normal';
    missingModel = true;
    await chrome.withPage(async (page) => {
      await page.navigate(`${baseUrl}/?fastLayout=1`);
      const res = await page.evaluate(`(async () => {
        const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
        const ok = (c, m) => { if (!c) throw new Error(m); };
        const { viewer } = await window.ashfoxWhenViewer();
        const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
        const failed = await viewer.mountScene(hosts[0], hosts[0].dataset.stageModel, { domain: 'model' });
        eq(failed, null, '404 returns null');
        eq(hosts[0].querySelector('canvas'), null, 'failed asset releases viewport');
        const sibling = await viewer.mountScene(hosts[1], hosts[1].dataset.stageModel, { domain: 'structure' });
        ok(sibling?.getState().ready, 'sibling still mounts');
        sibling.dispose();

        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:0;top:0;width:160px;height:160px;z-index:9999;';
        document.body.append(host);
        const snaps = [];
        const ctrl = await viewer.mountScene(host, '/test-timeline/oneshot.glb', {
          domain: 'vfx',
          onState: (s) => snaps.push({ at: performance.now(), playing: s.playing, progress: s.progress }),
        });
        ok(ctrl && ctrl.getState().playing, 'one-shot starts playing');
        snaps.length = 0;
        const waitEnd = Date.now() + 3000;
        while (Date.now() < waitEnd && ctrl.getState().playing) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 150));
        const stopped = snaps.filter((s) => !s.playing);
        eq(stopped.length, 1, 'exactly one terminal stopped snapshot');
        eq(stopped[0].progress, 1, 'terminal progress=1');
        ctrl.setPlaying(true);
        eq(ctrl.getState().playing, true, 'single click restarts one-shot');
        const restartEnd = Date.now() + 3000;
        while (Date.now() < restartEnd && ctrl.getState().progress === 0)
          await new Promise((r) => requestAnimationFrame(r));
        ok(ctrl.getState().progress > 0, 'restarted clip advances');
        ctrl.dispose();

        const loopSnaps = [];
        const loopCtrl = await viewer.mountScene(host, '/test-timeline/loop.glb', {
          domain: 'model',
          onState: (s) => loopSnaps.push({ at: performance.now(), playing: s.playing }),
        });
        loopSnaps.length = 0;
        const loopEnd = Date.now() + 3000;
        while (Date.now() < loopEnd && loopSnaps.length < 4) await new Promise((r) => setTimeout(r, 25));
        loopCtrl.dispose(); host.remove();
        ok(loopSnaps.length >= 3 && loopSnaps.every((s) => s.playing), 'looping clip stays playing');
        for (let i = 1; i < loopSnaps.length; i += 1) ok(loopSnaps[i].at - loopSnaps[i - 1].at >= 75, 'throttled >= 75ms');
        return { ok: true };
      })()`);
      assert.equal(res.ok, true);
    });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  console.log('landing startup failures & real Chrome rAF timeline completion/throttle passed');
} finally {
  await closeSharedChrome();
}
