import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../../apps/site/src/locales.mjs';
import { siteMessages } from '../../apps/site/src/messages.mjs';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const siteDist = path.join(repoRoot, 'apps/site/dist');
require('../tests/tsRegister.js');
const {
  getSharedChrome,
  closeSharedChrome,
  runBrowserModule,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');
const { serveStaticFile } = require('../shared/staticServer.js');
const { landingLookDefines } = require('./build/inspect.js');
const { readWorldManifest } = require('../../packages/library/sdk/spec/worldManifest.ts');
const { WORLD_WIRE_FIXTURE } = require('../../packages/engine-core/tests/project/worldwirefix.ts');

const makeMinimalGlb = () => {
  const bin = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    }),
  );
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const out = Buffer.alloc(28 + jPad.length + bin.length);
  Buffer.from('glTF', 'ascii').copy(out, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  out.writeUInt32LE(bin.length, 20 + jPad.length);
  out.writeUInt32LE(0x004e4942, 24 + jPad.length);
  bin.copy(out, 28 + jPad.length);
  return out;
};

// 1. Real Chrome WebGL2: ViewportHost direct mount, 2D fallback pixel snapshot handoff, lease release,
//    studio PMREM bake/rebake, real WEBGL_lose_context recovery, and ground contact shadow / studio stage swaps.
const testViewportLeaseContextAndGround = async () => {
  const res = await runBrowserModule(
    `
    import * as THREE from 'three';
    import { createViewportHost } from './packages/render-core/src/viewer/viewportHost';
    import { createGroundContactShadow, createStudioEnvironment, groundContactY } from './packages/render-core/src/viewportEnvironment';
    import { computeRenderedSceneBounds } from './packages/library/sdk/three/adapters/v185';
    import { createStudioStage } from './scripts/landing/viewer/scene.js';
    declare const ASHFOX_DEFAULT_LOOK: any;
    const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
    const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
    const near = (a: number, b: number, eps = 1e-5) => ok(Math.abs(a - b) < eps, a + ' !~= ' + b);
    const mkHost = () => { const d = document.createElement('div'); d.style.cssText = 'width:64px;height:64px;'; document.body.append(d); return d; };
    const track = (root: THREE.Object3D, prev?: any) => {
      const t = prev ?? { geoms: new Set(), mats: new Set(), texs: new Set(), counts: { geoms: 0, mats: 0, texs: 0 } };
      const watch = (item: any, k: 'geoms' | 'mats' | 'texs') => {
        if (!item || t[k].has(item)) return;
        t[k].add(item);
        item.addEventListener('dispose', () => { t.counts[k] += 1; });
      };
      root.traverse((o: any) => {
        if (!o.isMesh) return;
        watch(o.geometry, 'geoms');
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) { watch(m, 'mats'); watch(m?.map, 'texs'); }
      });
      return t;
    };
    const mkBox = (minY: number, maxY: number, hx = 1, hz = 1, ox = 0, oz = 0) =>
      new THREE.Box3(new THREE.Vector3(ox - hx, minY, oz - hz), new THREE.Vector3(ox + hx, maxY, oz + hz));
    const mkModel = (w: number, h: number, d: number, x = 0, y = 0, z = 0) => {
      const root = new THREE.Group();
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial());
      mesh.position.set(x, y + h / 2, z);
      root.add(mesh); root.updateMatrixWorld(true); return root;
    };

    export async function run() {
      const [hostA, hostB, hostHero] = [mkHost(), mkHost(), mkHost()];
      let framesA = 0, lost = 0, restored = 0;
      const vpA = createViewportHost(hostA, {
        ariaLabel: 'Primary',
        onFrame: (_dt, r) => { framesA += 1; r.setClearColor(0x33aa66, 1); r.clear(); },
        onContextLost: () => { lost += 1; },
        onContextRestored: () => { restored += 1; },
      });
      const sharedDom = vpA.renderer.domElement;
      eq(sharedDom.parentNode, hostA, 'solo mounts canvas directly');
      eq(sharedDom.getAttribute('aria-label'), 'Primary', 'aria-label');
      vpA.setAriaLabel('Primary updated');
      eq(sharedDom.getAttribute('aria-label'), 'Primary updated', 'aria-label updated');
      vpA.setAriaLabel(''); eq(sharedDom.getAttribute('aria-label'), null, 'aria-label cleared');
      vpA.setAriaLabel('Primary updated');
      for (let i = 0; i < 5; i += 1) vpA.renderNow(0.016);
      eq(framesA, 5, '5 frames'); eq(hostA.querySelectorAll('canvas').length, 1, 'no solo fallback');

      const vpB = createViewportHost(hostB, {
        ariaLabel: 'Secondary',
        onFrame: (_dt, r) => { r.setClearColor(0x2244cc, 1); r.clear(); },
      });
      eq(vpB.renderer, vpA.renderer, 'one shared WebGL2 context');
      vpB.renderNow(0.016);
      eq(framesA, 6, 'outgoing re-renders before handoff');
      eq(sharedDom.parentNode, hostB, 'vpB leases shared canvas');
      const snap = hostA.children[0] as HTMLCanvasElement;
      ok(snap !== sharedDom && snap.tagName === 'CANVAS', 'distinct fallback canvas');
      eq(snap.getAttribute('aria-label'), 'Primary updated', 'fallback aria-label');
      const px = snap.getContext('2d')!.getImageData(8, 8, 1, 1).data;
      ok(px[1]! > 100 && px[3]! > 200, 'fallback snapshot copied real WebGL pixels');
      vpA.setAriaLabel('Primary while unleased');
      eq(snap.getAttribute('aria-label'), 'Primary while unleased', 'unleased aria-label');
      eq(sharedDom.getAttribute('aria-label'), 'Secondary', 'leased aria-label');

      vpB.dispose();
      eq(hostB.querySelector('canvas'), null, 'disposed vpB releases canvas from hostB');
      vpA.renderNow(0.016);
      eq(sharedDom.parentNode, hostA, 'vpA reclaims direct lease');
      eq(sharedDom.getAttribute('aria-label'), 'Primary while unleased', 'reclaimed aria-label');

      const vpHero = createViewportHost(hostHero, { isBackdrop: true, prepend: true, ariaHidden: true });
      vpHero.renderNow(0.016);
      eq(sharedDom.parentNode, hostHero, 'backdrop mounts'); eq(sharedDom.getAttribute('aria-hidden'), 'true', 'backdrop hidden');
      vpA.renderNow(0.016);
      eq(sharedDom.parentNode, hostA, 'interactive reclaims'); eq(sharedDom.getAttribute('aria-hidden'), null, 'interactive visible');

      // Ground contact shadow placement, transformed bounds reuse/resize & createStudioStage swaps.
      for (const [minY, maxY, expY] of [[-0.04, 2, -0.002], [1.25, 3, 1.247]] as const) {
        const b = mkBox(minY, maxY);
        near(groundContactY(b), expY);
        const sh = createGroundContactShadow(b, { studioStage: true });
        eq(sh.object.children.length, 3, '3-layer shadow');
        ok(sh.object.children.some((c) => c.type === 'Mesh' && Math.abs(c.position.y - expY) < 1e-6), 'y');
        sh.dispose();
      }
      {
        const p = mkModel(1, 2, 1); p.position.set(3, 0.5, -2); p.rotation.y = Math.PI / 4; p.scale.set(2, 1.5, 2); p.updateMatrixWorld(true);
        const tb = computeRenderedSceneBounds(p);
        const sh = createGroundContactShadow(tb, { studioStage: true });
        const recv = sh.object.children.find((c) => c.receiveShadow)!;
        near(recv.position.x, 3, 1e-3); near(recv.position.z, -2, 1e-3); near(recv.position.y, tb.min.y - 0.003, 1e-5);
        const r0 = ((sh.object.children[0] as THREE.Mesh).geometry as any).parameters.radius;
        const tr = track(sh.object);
        const sz = tb.getSize(new THREE.Vector3());
        sh.update(mkBox(0.02, 2, sz.x / 2, sz.z / 2, -4, 5));
        eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 0, mats: 0, texs: 0 }), 'reuse same footprint');
        sh.update(mkBox(0, 4, 4, 3, 1, 2));
        eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 3, mats: 0, texs: 0 }), 'resize disposes geoms');
        ok(((sh.object.children[0] as THREE.Mesh).geometry as any).parameters.radius > r0, 'radius grew');
        track(sh.object, tr); sh.dispose();
        eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 6, mats: 3, texs: 2 }), 'shadow dispose');
        (p.children[0] as THREE.Mesh).geometry.dispose(); ((p.children[0] as THREE.Mesh).material as THREE.Material).dispose();
      }
      {
        const sScene = new THREE.Scene();
        const stage = createStudioStage(sScene, vpA.renderer, document.createElement('div'));
        const sCam = new THREE.PerspectiveCamera(34, 4 / 3, 0.05, 500);
        const shObj = () => sScene.getObjectByName('ashfoxGroundContactShadow');
        const mA = mkModel(1, 2, 1);
        stage.attachModel(mA, 'model', sCam, undefined, ASHFOX_DEFAULT_LOOK);
        const shA = shObj()!; ok(shA && shA.children.length === 3 && shA.visible, 'studio shadow');
        const tr = track(shA);
        stage.disposeModel(mA); eq(shA.visible, false, 'hidden on disposeModel');
        const mB = mkModel(4, 2, 3, 2, 0.5, -1); mB.rotation.y = Math.PI / 6;
        stage.attachModel(mB, 'model', sCam, undefined, ASHFOX_DEFAULT_LOOK);
        eq(shObj(), shA, 'reused shadow group'); eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 3, mats: 0, texs: 0 }), 'resized');
        track(shA, tr); stage.setBackdrop('light');
        eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 6, mats: 3, texs: 2 }), 'sky->light');
        const shL = shObj()!; eq(shL.children.length, 2, '2-layer light'); track(shL, tr);
        stage.disposeModel(mB);
        const noop = () => {};
        const sw = { attachAtmosphere: noop, update: noop, render: () => true, atmosphere: { isActive: () => false, rebake: noop } };
        for (const [dom, b, w] of [['vfx', undefined, undefined], ['world', mkBox(0, 2, 2, 2), sw]] as const) {
          const r = mkModel(1, 1, 1); stage.attachModel(r, dom, sCam, b, ASHFOX_DEFAULT_LOOK, w);
          eq(shObj(), undefined, dom + ' drops shadow'); stage.disposeModel(r);
          if (w) { (r.children[0] as THREE.Mesh).geometry.dispose(); ((r.children[0] as THREE.Mesh).material as THREE.Material).dispose(); }
        }
        const mC = mkModel(2, 2, 2); stage.setBackdrop('obsidian');
        stage.attachModel(mC, 'model', sCam, undefined, ASHFOX_DEFAULT_LOOK);
        track(shObj()!, tr); stage.disposeModel(mC); stage.dispose();
        eq(sScene.children.length, 0, 'stage cleared');
        eq(JSON.stringify(tr.counts), JSON.stringify({ geoms: 11, mats: 8, texs: 5 }), 'all stage resources disposed');
      }

      // Studio PMREM bake/rebake + real WEBGL_lose_context loss & restore.
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      const studio = createStudioEnvironment(vpA.renderer, scene, cam, { look: ASHFOX_DEFAULT_LOOK, quality: 'balanced', backdrop: 'sky' });
      const env1 = scene.environment;
      ok(env1 instanceof THREE.Texture, 'studio baked PMREM');
      studio.setBackdrop('neutral'); eq(scene.environment, env1, 'neutral reuses PMREM');
      studio.rebake(); ok(scene.environment instanceof THREE.Texture && scene.environment !== env1, 'rebake replaces PMREM');

      const gl = vpA.renderer.getContext();
      const glErrBeforeLoss = gl.getError();
      const loseExt = gl.getExtension('WEBGL_lose_context');
      ok(loseExt, 'WEBGL_lose_context available');
      const lostP = new Promise<void>((r) => sharedDom.addEventListener('webglcontextlost', () => r(), { once: true }));
      const restoredP = new Promise<void>((r) => sharedDom.addEventListener('webglcontextrestored', () => r(), { once: true }));
      loseExt!.loseContext();
      await lostP;
      eq(lost, 1, 'onContextLost fired'); ok(gl.isContextLost(), 'context lost');
      await new Promise((r) => setTimeout(r, 20));
      loseExt!.restoreContext();
      await restoredP;
      eq(restored, 1, 'onContextRestored fired'); ok(!gl.isContextLost(), 'context restored');
      studio.rebake(); ok(scene.environment instanceof THREE.Texture, 'PMREM rebaked after restore');
      studio.dispose(); eq(scene.environment, null, 'studio dispose clears env');

      vpHero.dispose(); vpA.dispose();
      eq(hostA.querySelector('canvas'), null, 'vpA dispose removes canvas');
      eq(hostHero.querySelector('canvas'), null, 'vpHero dispose removes canvas');
      hostA.remove(); hostB.remove(); hostHero.remove();
      return { ok: true, glErr: glErrBeforeLoss };
    }
    `,
    undefined,
    repoRoot,
    landingLookDefines(),
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0, 'zero WebGL2 errors in lease/context/ground tests');
};

// 2. Real built EN & KO landing and Studio pages served over HTTP in Chrome.
const testBuiltLandingAndStudioPages = async () => {
  const glbBytes = makeMinimalGlb();
  const heightBin = new Uint8Array(WORLD_WIRE_FIXTURE.heightBin.samplesPerAxis ** 2 * 2);
  const worldJson = (id) =>
    JSON.stringify(
      readWorldManifest({
        ...WORLD_WIRE_FIXTURE,
        id,
        size: 64,
        chunkSize: 64,
        chunksPerAxis: 1,
        chunks: [{ cx: 0, cz: 0 }],
      }),
    );
  const held = new Map();
  const server = createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p.startsWith('/test-assets/held/')) return void held.set(p.slice(18), res);
    if (p === '/test-assets/missing.glb') return res.writeHead(404).end();
    if (p.startsWith('/test-assets/') && p.endsWith('.world.json'))
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(worldJson(path.basename(p, '.world.json')));
    if (p.startsWith('/test-assets/') && p.endsWith('.height.bin'))
      return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(heightBin);
    if (p.startsWith('/test-assets/') && p.endsWith('.glb'))
      return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(glbBytes);
    serveStaticFile(req, res, { rootDir: siteDist, pathname: p });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const chrome = getSharedChrome();
  try {
    for (const locale of localeRegistry.locales) {
      const copy = siteMessages(locale);
      const suffix = locale.code === 'ko' ? '인터랙티브 3D 미리 보기' : 'interactive 3D preview';
      const generic = locale.code === 'ko' ? '인터랙티브 3D 미리 보기' : 'Interactive 3D preview';
      assert.equal(copy.previewLabel, generic);
      assert.equal(copy.previewAssetLabel, `{title} ${suffix}`);

      await chrome.withPage(async (page) => {
        await page.cdp('Emulation.setDeviceMetricsOverride', {
          width: 960,
          height: 640,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page.navigate(`${baseUrl}${locale.prefix}/?fastLayout=1`);
        const labels = await page.evaluate(`(async () => {
          const { status, viewer } = await window.ashfoxWhenViewer();
          if (status !== 'ready') throw new Error('viewer not ready');
          const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
          const mounted = [];
          for (const host of hosts) {
            host.scrollIntoView({ behavior: 'instant', block: 'center' });
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const title = host.closest('[data-scene]').querySelector('figcaption strong').textContent.trim();
            const ctrl = await viewer.mountScene(host, '/test-assets/scene.glb', { domain: 'model' });
            if (!ctrl) throw new Error('scene failed to mount');
            mounted.push({ ctrl, title, onMount: host.querySelector('canvas')?.getAttribute('aria-label') });
          }
          hosts[0].scrollIntoView({ behavior: 'instant', block: 'center' });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          mounted[0].ctrl.setView('iso');
          const reclaimed = hosts[0].querySelector('canvas')?.getAttribute('aria-label');
          for (const { ctrl } of mounted) ctrl.dispose();
          return { items: mounted.map(({ title, onMount }) => ({ title, onMount })), reclaimed };
        })()`);
        assert.equal(labels.items.length, 4);
        for (const { title, onMount } of labels.items) assert.equal(onMount, `${title} ${suffix}`);
        assert.equal(labels.reclaimed, `${labels.items[0].title} ${suffix}`);
      });

      await chrome.withPage(async (page) => {
        await page.cdp('Emulation.setDeviceMetricsOverride', {
          width: 800,
          height: 600,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await page.navigate(`${baseUrl}${locale.prefix}/assets/?domain=sprite`);
        const s = await page.evaluate(`(async () => {
          const { viewer } = await window.ashfoxWhenViewer();
          const stage = document.querySelector('[data-studio-stage]');
          const stage3d = document.querySelector('[data-stage-3d]');
          const host = document.querySelector('[data-inspector-3d]');
          const titleEl = stage.querySelector('[data-inspector-title]');
          stage.hidden = stage3d.hidden = host.hidden = false;
          host.style.cssText = 'width:160px;height:120px;';
          titleEl.textContent = 'Tideline Heron';
          let writes = 0;
          const obs = new MutationObserver(() => { writes += 1; });
          obs.observe(host, { attributes: true, attributeFilter: ['data-phase', 'data-ready'] });
          const ctrl = await viewer.mount(host, '/test-assets/fox.glb', { domain: 'model', autoRotate: false });
          const modelLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          writes = 0;
          for (let i = 0; i < 4; i += 1) ctrl.setView('iso');
          await new Promise((r) => setTimeout(r, 20));
          const stationaryWrites = writes;
          const frames = ctrl.getState().renderedFrames;
          obs.disconnect();
          await ctrl.load('/test-assets/test.world.json', { domain: 'world' });
          const worldCanvasW = host.querySelector('canvas').width;
          const worldHostW = host.clientWidth;
          titleEl.textContent = 'Selected $& asset';
          const switchP = viewer.mount(host, '/test-assets/next.glb', { domain: 'model' });
          const syncLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          const sameCtrl = (await switchP) === ctrl;
          titleEl.textContent = '   ';
          await viewer.mount(host, '/test-assets/untitled.glb', { domain: 'model' });
          const blankLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          titleEl.textContent = 'Spore Bloom';
          const missingRes = await viewer.mount(host, '/test-assets/missing.glb', { domain: 'vfx' });
          const missingLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          ctrl.dispose();
          const remount = await viewer.mount(host, '/test-assets/fox.glb', { domain: 'model', autoRotate: false });
          const remounted = Boolean(remount && remount !== ctrl && remount.getState().ready);
          remount?.dispose();
          return { modelLabel, stationaryWrites, frames, worldCanvasW, worldHostW, syncLabel, sameCtrl, blankLabel, missingRes, missingLabel, remounted };
        })()`);
        assert.equal(s.modelLabel, `Tideline Heron ${suffix}`);
        assert.equal(s.stationaryWrites, 0);
        assert.ok(s.frames >= 4);
        assert.ok(Math.abs(s.worldCanvasW - Math.round(s.worldHostW * 1.5)) <= 2);
        assert.equal(s.syncLabel, `Selected $& asset ${suffix}`);
        assert.equal(s.sameCtrl, true);
        assert.equal(s.blankLabel, generic);
        assert.equal(s.missingRes, null);
        assert.equal(s.missingLabel, `Spore Bloom ${suffix}`);
        assert.equal(s.remounted, true);
      });
    }

    await chrome.withPage(async (page) => {
      await page.navigate(`${baseUrl}/?fastLayout=1`);
      const loadCheck = page.evaluate(`(async () => {
        const { viewer } = await window.ashfoxWhenViewer();
        const host = document.createElement('div');
        host.style.cssText = 'width:160px;height:160px;';
        document.body.append(host);
        const ctrl = await viewer.mount(host, '/test-assets/initial.glb', { domain: 'model', autoRotate: false });
        const slowP = ctrl.load('/test-assets/held/slow.glb', { domain: 'model' });
        const midState = ctrl.getState();
        const slowRes = await slowP;
        const abortedP = ctrl.load('/test-assets/held/aborted.glb', { domain: 'model' });
        await new Promise((r) => setTimeout(r, 40));
        const replaceRes = await ctrl.load('/test-assets/after.glb', { domain: 'model' });
        const abortedRes = await abortedP;
        ctrl.dispose(); ctrl.dispose(); host.remove();
        return { midState, slowReady: slowRes?.ready, replaceReady: replaceRes?.ready, abortedRes };
      })()`);
      for (let i = 0; i < 250 && !held.has('slow.glb'); i += 1)
        await new Promise((r) => setTimeout(r, 20));
      if (!held.has('slow.glb')) {
        loadCheck.catch(() => {});
        assert.fail('slow.glb never arrived');
      }
      held.get('slow.glb').writeHead(200, { 'content-type': 'model/gltf-binary' }).end(glbBytes);
      held.delete('slow.glb');
      const res = await loadCheck;
      assert.deepEqual(
        [res.midState.ready, res.midState.loading, res.midState.renderedFrames],
        [false, true, 0],
      );
      assert.equal(res.slowReady, true);
      assert.equal(res.abortedRes, null);
      assert.equal(res.replaceReady, true);
    });
  } finally {
    for (const r of held.values()) r.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
};

export const runViewerLeaseTests = async () => {
  try {
    await testViewportLeaseContextAndGround();
    await testBuiltLandingAndStudioPages();
  } finally {
    await closeSharedChrome();
  }
};
