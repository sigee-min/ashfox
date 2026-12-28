import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localeRegistry } from '../../apps/site/src/locales.mjs';
import { siteMessages } from '../../apps/site/src/messages.mjs';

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
const { previewLooks } = require('./build/inspect.js');
const THREE = require('three');
const { createLodController } = require('../../packages/render-core/src/lodController.ts');

const makeGlb = (clips = []) => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const parts = [Buffer.from(pos.buffer)];
  const views = [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }];
  const accessors = [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
  ];
  let offset = pos.byteLength;
  const animations = clips.map(({ name, duration = 0.4, ashfoxLoop }) => {
    const t = new Float32Array([0, duration]);
    const v = new Float32Array([0, 0, 0, 0, 1, 0]);
    const add = (buf, type, max) => {
      const bv = views.push({ buffer: 0, byteOffset: offset, byteLength: buf.byteLength }) - 1;
      offset += buf.byteLength;
      parts.push(Buffer.from(buf.buffer));
      return (
        accessors.push({
          bufferView: bv,
          componentType: 5126,
          count: 2,
          type,
          min: type === 'SCALAR' ? [0] : [0, 0, 0],
          max,
        }) - 1
      );
    };
    return {
      name,
      extras: { ashfoxLoop, ashfoxActions: [name] },
      samplers: [
        {
          input: add(t, 'SCALAR', [duration]),
          interpolation: 'LINEAR',
          output: add(v, 'VEC3', [0, 1, 0]),
        },
      ],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
    };
  });
  const bin = Buffer.concat(parts);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: views,
      accessors,
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0, translation: [0, 0, 0] }],
      scenes: [{ nodes: [0] }],
      scene: 0,
      ...(animations.length ? { animations } : {}),
    }),
  );
  const pad = (b, fill) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, fill)]);
  const [jPad, bPad] = [pad(json, 0x20), pad(bin, 0)];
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

try {
  // 0. LOD controller preserves world quality on partial updates, manual-to-auto, and reattach.
  const mkLodWorld = (quality) => {
    const world = Object.assign(new THREE.Group(), {
      userData: { worldMeta: quality ? { quality } : {} },
    });
    const parent = Object.assign(new THREE.Group(), {
      userData: { ashfoxLod: { distances: [0, 28, 75] } },
    });
    const tiers = [0, 1, 2].map((i) => {
      const g = Object.assign(new THREE.Group(), { userData: { ashfoxTier: i } });
      const m = new THREE.Mesh(new THREE.BoxGeometry(8, 8, 8));
      m.position.set(0, 4, 0);
      return (g.add(m), parent.add(g), g);
    });
    const flora = Object.assign(new THREE.Group(), { userData: { ashfoxRole: 'flora_ground' } });
    return { world: world.add(parent.add(flora)), tiers, flora };
  };
  const lodBounds = new THREE.Box3(new THREE.Vector3(-4, 0, -4), new THREE.Vector3(4, 8, 4));
  const lodCam = new THREE.PerspectiveCamera(60, 16 / 9, 0.25, 500);
  lodCam.position.set(0, 4, 49);
  lodCam.lookAt(0, 4, 0);
  lodCam.updateMatrixWorld(true);
  const lodCtrl = createLodController();
  const r720 = { getDrawingBufferSize: (v) => v.set(1280, 720) };
  let w = mkLodWorld('high');
  const posRig = new THREE.Group();
  posRig.position.set(0, 0, 10);
  const posCam = lodCam.clone();
  posCam.position.set(0, 4, 39);
  posRig.add(posCam).updateMatrixWorld(true);
  const snapCam = () =>
    [posRig, posCam].flatMap((o) => [
      ...o.position,
      ...o.quaternion,
      ...o.scale,
      ...o.matrixWorld.elements,
    ]);
  const camBefore = snapCam();
  const refCtrl = createLodController();
  const refW = mkLodWorld('high');
  const refCam = lodCam.clone();
  const refAt = (z) => (refCam.position.set(0, 4, z), refCam.updateMatrixWorld(true), refCam);
  const [farPos, nearPos] = [new THREE.Vector3(0, 4, 200), new THREE.Vector3(0, 4, 49)];
  const snapLod = (ctrl, obj) => [
    ctrl.getState().activeLod,
    obj.tiers.map((t) => t.visible),
    obj.flora.visible,
  ];
  const step = (fn, tier, refFn) => {
    fn();
    if (refFn) {
      refFn();
      assert.deepEqual(snapLod(lodCtrl, w), snapLod(refCtrl, refW));
      assert.deepEqual(snapCam(), camBefore);
      return;
    }
    assert.deepEqual(
      [lodCtrl.getState().activeLod, w.tiers.map((t) => t.visible)],
      [tier, [tier === 'LOD0', tier === 'LOD1', tier === 'LOD2']],
    );
  };
  for (const [fn, tier, refFn] of [
    [() => lodCtrl.attachModel(w.world, lodBounds, lodCam, { viewportHeightPx: 720 }), 'LOD0'],
    [() => lodCtrl.update(lodCam, { viewportHeightPx: 720 }), 'LOD0'],
    [() => lodCtrl.update(lodCam, { renderer: r720 }), 'LOD0'],
    [() => (lodCtrl.setLod('LOD1'), lodCtrl.update(lodCam, { viewportHeightPx: 720 })), 'LOD1'],
    [() => lodCtrl.setLod('auto'), 'LOD0'],
    [() => lodCtrl.attachModel((w = mkLodWorld('')).world, lodBounds, lodCam), 'LOD1'],
    [
      () =>
        lodCtrl.attachModel((w = mkLodWorld('high')).world, lodBounds, lodCam, {
          viewportHeightPx: 720,
        }),
      'LOD0',
    ],
    [() => lodCtrl.update(lodCam, { quality: 'balanced' }), 'LOD1'],
    [() => lodCtrl.update(lodCam, { viewportHeightPx: 720 }), 'LOD1'],
    [
      () =>
        lodCtrl.attachModel((w = mkLodWorld('high')).world, lodBounds, posCam, {
          viewportHeightPx: 720,
        }),
      null,
      () => refCtrl.attachModel(refW.world, lodBounds, refAt(49), { viewportHeightPx: 720 }),
    ],
    [() => lodCtrl.update(farPos), null, () => refCtrl.update(refAt(200))],
    [() => lodCtrl.update(nearPos), null, () => refCtrl.update(refAt(49))],
    [
      () => (lodCtrl.setLod('LOD1'), lodCtrl.update(farPos)),
      null,
      () => (refCtrl.setLod('LOD1'), refCtrl.update(refAt(200))),
    ],
    [() => lodCtrl.setLod('auto'), null, () => refCtrl.setLod('auto')],
    [() => lodCtrl.update(refAt(49)), null, () => refCtrl.update(refAt(49))],
  ])
    step(fn, tier, refFn);

  // 1. Real Chrome WebGL2: ViewportHost lease/fallback/atomicity, PMREM bake/rebake & WEBGL_lose_context recovery.
  const gpuRes = await runBrowserModule(
    `
    import * as THREE from 'three';
    import { createViewportHost, getViewportLifecycleStats, runWithSharedRenderer, createStudioEnvironment, acquireWorldSession, disposeWorldSessions, getWorldAcquisitionStats } from '@ashfox/render-core';
    import { createAshfoxAssetFetch } from './packages/library/sdk/three/adapters/v185/index';
    const eq = (a: unknown, b: unknown, m: string) => { if (a !== b) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(b)); };
    const ok = (c: unknown, m: string) => { if (!c) throw new Error(m); };
    const throws = (fn: () => void, re: RegExp, m: string) => { try { fn(); throw new Error(m + ': did not throw'); } catch (e) { ok(re.test(String(e)), m + ': ' + e); } };
    const mkHost = () => Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:0;width:64px;height:64px;' });
    export async function run(look) {
      const original = window.fetch, url = 'a.bin?v=1', key = 'a.bin?v=2', failure = e => e.name;
      for (const landing of [true, false]) {
        const life = new AbortController(), local = new AbortController();
        const late = Promise.withResolvers<Response>(), stale = Promise.withResolvers<Response>();
        const unavailable = () => new Response(null, { status: 503 });
        const broken = new Response(new ReadableStream({ start(c) { c.error(Error('body')); } }));
        const replies = [unavailable(), new Response('ok'), broken, new Response('peer'), late.promise, new Response('fresh'), stale.promise, new Response('new')];
        let calls = 0;
        window.fetch = async () => replies[calls++];
        let lease = landing && await acquireWorldSession(url);
        let read = lease ? lease.fetchFn : createAshfoxAssetFetch(life.signal);
        const failed = await Promise.all([read(url), read(url)]);
        eq(failed.map(r => r.status).join(), '503,503', 'shared failure');
        if (lease) { lease.loaded(); lease.release(); lease = await acquireWorldSession(url); read = lease.fetchFn; }
        for (const r of [await read(url), await read(url)]) eq(r.status + await r.text(), '200ok', 'independent bytes');
        eq(calls, 2, 'only explicit recovery');
        eq(await read(key).catch(failure), 'TypeError', 'body rejection');
        const waiter = read(key, { signal: local.signal }).catch(failure), peer = read(key);
        local.abort();
        eq(await waiter, 'AbortError', 'local cancellation');
        eq(await (await peer).text(), 'peer', 'peer recovered');
        const old = read('race');
        await read('race', { cache: 'reload' });
        late.resolve(unavailable());
        eq((await old).status, 503, 'late failure');
        eq(calls, 6, 'two race requests');
        const hit = read('race');
        eq(calls, 6, 'reload survives old failure');
        eq(await (await hit).text(), 'fresh', 'replacement bytes');
        const pending = read('pending').catch(failure);
        life.abort(); disposeWorldSessions();
        if (lease) { lease.release(); lease = await acquireWorldSession(url); }
        read = lease ? lease.fetchFn : createAshfoxAssetFetch(new AbortController().signal);
        stale.resolve(new Response('stale'));
        eq(await pending, 'AbortError', 'disposed read');
        eq(await (await read('pending')).text(), 'new', 'new owner');
        if (lease) lease.release();
        eq(getWorldAcquisitionStats().activeLeases + getWorldAcquisitionStats().warmSessions, 0, 'released');
      }
      window.fetch = original;
      const badR = new THREE.WebGLRenderer({ antialias: false });
      let badDisposed = false, threw = false;
      const origDispose = badR.dispose.bind(badR);
      badR.setPixelRatio = () => { throw new Error('renderer configuration rejected'); };
      badR.dispose = () => { badDisposed = true; origDispose(); };
      try { createViewportHost(document.createElement('div'), { createRenderer: () => badR }); } catch (e) { threw = /rejected/.test(String(e)); }
      badR.forceContextLoss();
      ok(threw && badDisposed, 'config throw disposes renderer');
      const [hostA, hostB] = [mkHost(), mkHost()];
      let framesA = 0, lost = 0, restored = 0;
      const vpA = createViewportHost(hostA, {
        ariaLabel: 'Primary',
        onFrame: (_dt, r) => { framesA += 1; r.setClearColor(0x33aa66, 1); r.clear(); },
        onContextLost: () => { lost += 1; },
        onContextRestored: () => { restored += 1; },
      });
      const sharedDom = vpA.renderer.domElement;
      eq(sharedDom.parentNode, hostA, 'solo mount');
      vpA.renderNow(0.016);
      const vpB = createViewportHost(hostB, { isBackdrop: true, minIntervalMs: 0, onFrame: (_dt, r) => { r.setClearColor(0x2244cc, 1); r.clear(); vpB.requestFrame(); } });
      eq(vpB.renderer, vpA.renderer, 'shared WebGL2');
      vpB.renderNow(0.016);
      eq(framesA, 2, 'outgoing re-renders before handoff');
      await runWithSharedRenderer((r) => { eq(r, vpA.renderer, 'borrow reuses shared WebGL2'); r.setSize(32, 32, false); });
      eq(sharedDom.parentNode, hostB, 'vpB leases');
      const cube = new THREE.WebGLCubeRenderTarget(16, { generateMipmaps: true });
      const r = vpB.renderer, ctx = r.getContext(), pixel = new Uint8Array(4);
      for (const target of [cube, null]) for (const fail of [false, true]) {
        r.setRenderTarget(target, target ? 3 : 0, target ? 1 : 0);
        r.shadowMap.type = THREE.VSMShadowMap;
        const before = [r.getActiveCubeFace(), r.getActiveMipmapLevel(), r.shadowMap.type];
        const capture = runWithSharedRenderer(renderer => {
          renderer.shadowMap.type = THREE.PCFShadowMap;
          renderer.setRenderTarget(null);
          if (fail) throw Error('capture');
        });
        eq(await capture.then(() => false, e => e.message === 'capture'), fail, 'borrow result');
        eq(r.getRenderTarget(), target, 'borrow target');
        eq([r.getActiveCubeFace(), r.getActiveMipmapLevel(), r.shadowMap.type].join(), before.join(), 'surface and filter');
        r.setClearColor(fail ? 0x00ff00 : 0xff0000, 1); r.clear();
        r.setRenderTarget(target, target ? 3 : 0, target ? 1 : 0);
        ctx.readPixels(0, 0, 1, 1, ctx.RGBA, ctx.UNSIGNED_BYTE, pixel);
        eq(pixel.join(), fail ? '0,255,0,255' : '255,0,0,255', 'next clear hits original surface');
      }
      cube.dispose(); r.shadowMap.type = THREE.PCFShadowMap;
      const snap = hostA.children[0] as HTMLCanvasElement;
      const px = snap.getContext('2d')!.getImageData(8, 8, 1, 1).data;
      ok(snap !== sharedDom && px[1]! > 100 && px[3]! > 200, 'fallback copied WebGL pixels');
      for (const dragging of [true, true, false]) {
        if (dragging) vpA.requestFrame();
        await new Promise(requestAnimationFrame);
        eq(sharedDom.parentNode, dragging ? hostA : hostB, 'drag takes priority until settled');
      }
      vpB.dispose(); vpA.renderNow(0.016); eq(sharedDom.parentNode, hostA, 'vpA reclaim');
      const fBeforeOut = framesA;
      vpA.renderer.setClearColor(0, 0); vpA.renderer.clear();
      hostA.style.top = '-2000px';
      for (const end = Date.now() + 1000; Date.now() < end && vpA.isVisible;) await new Promise((r) => requestAnimationFrame(r));
      eq(vpA.isVisible, false, 'vpA scrolled out');
      const outSnap = hostA.children[0] as HTMLCanvasElement;
      const outPx = outSnap.getContext('2d')!.getImageData(8, 8, 1, 1).data;
      ok(framesA > fBeforeOut && outSnap !== sharedDom && outPx[1]! > 100 && outPx[3]! > 200, 'scroll-out re-renders before fallback snapshot');
      vpA.setPaused(true); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      eq(getViewportLifecycleStats().rafActive, false, 'paused stops rAF loop');
      const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      const studio = createStudioEnvironment(vpA.renderer, scene, cam, { look, quality: 'balanced', backdrop: 'sky' });
      const texCanvas = Object.assign(document.createElement('canvas'), { width: 4, height: 4 });
      const origTdu = HTMLCanvasElement.prototype.toDataURL;
      let tduCalls = 0;
      HTMLCanvasElement.prototype.toDataURL = () => { tduCalls += 1; return ''; };
      const udMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshPhysicalMaterial());
      const udTex = new THREE.CanvasTexture(texCanvas);
      (udMesh.material as THREE.Material).userData.__ashfoxNormalTex = udTex;
      try { studio.prepare(udMesh); } finally { HTMLCanvasElement.prototype.toDataURL = origTdu; }
      eq(tduCalls, 0, 'studio.prepare skips userData texture toDataURL');
      eq((udMesh.material as THREE.Material).userData.__ashfoxNormalTex, udTex, 'userData texture preserved');
      udMesh.geometry.dispose(); (udMesh.material as THREE.Material).dispose(); udTex.dispose();
      const env1 = scene.environment;
      ok(env1 instanceof THREE.Texture, 'PMREM baked');
      studio.setBackdrop('neutral'); eq(scene.environment, env1, 'neutral reuses PMREM');
      const gl = vpA.renderer.getContext(), glErr = gl.getError(), loseExt = gl.getExtension('WEBGL_lose_context');
      const once = (evt: string) => new Promise<void>((r) => sharedDom.addEventListener(evt, () => r(), { once: true }));
      const lostP = once('webglcontextlost'), restoredP = once('webglcontextrestored');
      loseExt!.loseContext(); await lostP; eq(lost, 1, 'lost');
      const frozen = framesA;
      vpA.renderNow();
      eq(framesA, frozen, 'direct redraw blocked while lost');
      await new Promise((r) => setTimeout(r, 20));
      loseExt!.restoreContext(); await restoredP; eq(restored, 1, 'restored');
      studio.rebake(); ok(scene.environment instanceof THREE.Texture && scene.environment !== env1, 'rebake after restore');
      const broken = createViewportHost(hostB, { onFrame: () => { throw Error('ordinary failure'); } });
      throws(() => broken.renderNow(), /ordinary failure/, 'ordinary frame errors surface');
      broken.dispose();
      studio.dispose(); eq(scene.environment, null, 'dispose env');
      vpA.dispose(); hostA.remove(); hostB.remove();
      eq(getViewportLifecycleStats().activeContexts, 0, 'idle shared renderer disposed');
      return { ok: true, glErr };
    }
    `,
    previewLooks().model,
  );
  assert.deepEqual([gpuRes.ok, gpuRes.glErr], [true, 0]);

  // 2. Real built EN & KO landing & Studio pages in Chrome.
  const viewerReadySrc = await readFile(path.join(siteSrc, 'viewerReady.js'), 'utf8');
  const glbByPath = new Map([
    [
      '/test-assets/oneshot.glb',
      makeGlb([{ name: 'spore_bloom', duration: 0.125, ashfoxLoop: 'hold_on_last_frame' }]),
    ],
    ['/test-assets/loop.glb', makeGlb([{ name: 'idle', duration: 0.25, ashfoxLoop: 'loop' }])],
    [
      '/test-assets/motion-model.glb',
      makeGlb([
        { name: 'idle', ashfoxLoop: 'loop' },
        { name: 'fish', ashfoxLoop: 'loop' },
      ]),
    ],
  ]);
  const plainGlb = makeGlb();
  // A world of one plaza, built by the CLI: small, and with a start view of its own.
  const worldRoot = await mkdtemp(path.join(tmpdir(), 'ashfox-viewer-world-'));
  await writeFile(
    path.join(worldRoot, '.ashfoxworkspace'),
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'standalone',
      libraries: [{ name: 'std' }],
      packages: [
        {
          name: 'hamlet',
          root: '',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'hamlet', path: 'w.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['*.ashfox'],
      ignore: [],
      build: { directory: 'dist/hamlet/build' },
      exports: [],
    }),
  );
  await writeFile(
    path.join(worldRoot, 'w.ashfox'),
    `ashfox 1 world hamlet {
      import "std/world/terrain/landscapes" as land; import "std/world/surface/paths" as paths;
      seed = 7; block = 1m;
      eye_above = 16m; travel = (64m, 64m); projection_scale = 107;
      terrain ground { preset = land.open_plain; size = (64m, 64m); }
      zone core { on = ground; scale = small; density = paths.village; loops = 0; civic = green; }
      path spine { in = core; rank = local; street = paths.lane; surface = paths.country_lane; }
      plaza green { in = core; size = (9b, 9b); style = paths.clearing; links = [spine]; }
    }`,
  );
  const cli = path.join(repoRoot, 'apps/cli/dist/ashfox.cjs');
  const built = execFileSync(process.execPath, [cli, 'build', 'w.ashfox', '--json'], {
    cwd: worldRoot,
    encoding: 'utf8',
  });
  const worldDir = path.resolve(JSON.parse(built).result.directory, '../..');
  const held = new Map();
  let viewerMode = 'normal';
  let missingModel = false;
  const server = createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p.startsWith('/handshake/')) {
      const m = p.slice(11);
      const tag =
        m === 'missing' ? '' : `<script defer src="/static/viewer-test-${m}.js"></script>`;
      return void res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          `<!doctype html><html><head>${tag}</head><body><script>${viewerReadySrc}</script></body></html>`,
        );
    }
    if (p === '/static/viewer-test-ready.js')
      return void res
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end(
          'window.ashfoxViewer={ok:true};window.dispatchEvent(new Event("ashfox:viewer-ready"));',
        );
    if (
      p === '/static/viewer-test-error.js' ||
      (viewerMode === '404' && /^\/static\/viewer-.*\.js$/.test(p)) ||
      (missingModel && p.endsWith('/tideline-heron.glb')) ||
      p === '/test-assets/missing.glb'
    )
      return void res.writeHead(404).end();
    if (p.startsWith('/test-assets/held/')) return void held.set(p.slice(18), res);
    // Every `current.json` under the test assets names the one built world.
    const world = /^\/test-assets\/(?:[\w-]+\/)?(current\.json|generations\/.+)$/u.exec(p);
    if (world)
      return void serveStaticFile(req, res, { rootDir: worldDir, pathname: `/${world[1]}` });
    if (glbByPath.has(p) || (p.startsWith('/test-assets/') && p.endsWith('.glb')))
      return void res
        .writeHead(200, { 'content-type': 'model/gltf-binary' })
        .end(glbByPath.get(p) ?? plainGlb);
    serveStaticFile(req, res, { rootDir: siteDist, pathname: p });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const chrome = getSharedChrome();
  const setReduced = async (page, reduce) => {
    await page.cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
    });
    await page.evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
    );
  };
  try {
    // 2a. viewerReady handshake (ready, missing, error, abort).
    for (const mode of ['ready', 'missing', 'error']) {
      await chrome.withPage(async (page) => {
        await page.navigate(`${baseUrl}/handshake/${mode}`);
        const out = await page.evaluate(`(async () => {
          const ac = new AbortController(); ac.abort();
          const cancelled = await window.ashfoxWhenViewer(ac.signal);
          const terminal = await window.ashfoxWhenViewer();
          return { cancelled: cancelled.status, status: terminal.status, same: (await window.ashfoxWhenViewer()) === terminal };
        })()`);
        assert.deepEqual(
          [out.cancelled, out.status, out.same],
          ['cancelled', mode === 'ready' ? 'ready' : 'unavailable', true],
        );
      });
    }

    // 2b. Built EN & KO Studio pages: aria-labels, stationary writes, world DPR, keyboard/orbit/fly, remount.
    for (const locale of localeRegistry.locales) {
      const copy = siteMessages(locale);
      const suffix = locale.code === 'ko' ? '인터랙티브 3D 미리 보기' : 'interactive 3D preview';
      const generic = locale.code === 'ko' ? '인터랙티브 3D 미리 보기' : 'Interactive 3D preview';
      assert.deepEqual([copy.previewLabel, copy.previewAssetLabel], [generic, `{title} ${suffix}`]);
      await chrome.withPage(async (page) => {
        await page.cdp('Emulation.setDeviceMetricsOverride', {
          width: 800,
          height: 600,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await page.navigate(`${baseUrl}${locale.prefix}/assets/?domain=sprite`);
        const s = await page.evaluate(`(async () => {
          const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
          const ok = (c, m) => { if (!c) throw new Error(m); };
          const { viewer } = await window.ashfoxWhenViewer();
          const stage = document.querySelector('[data-studio-stage]');
          const stage3d = document.querySelector('[data-stage-3d]');
          const host = document.querySelector('[data-inspector-3d]');
          const titleEl = stage.querySelector('[data-inspector-title]');
          stage.hidden = stage3d.hidden = host.hidden = false;
          host.style.cssText = 'width:160px;height:120px;';
          titleEl.textContent = 'Tideline Heron';
          let writes = 0, snaps = 0;
          const obs = new MutationObserver(() => { writes += 1; });
          obs.observe(host, { attributes: true, attributeFilter: ['data-phase', 'data-ready'] });
          const ctrl = await viewer.mount(host, '/test-assets/fox.glb', { domain: 'model', enableZoom: true, autoRotate: false, onState: () => { snaps += 1; } });
          const modelLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          const sendKey = (t, key, code) => {
            const d = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
            t.dispatchEvent(d); t.dispatchEvent(new KeyboardEvent('keyup', { key, code, bubbles: true, cancelable: true }));
            return d.defaultPrevented;
          };
          const frame = () => new Promise(requestAnimationFrame);
          writes = 0; for (const view of ['iso', 'side']) ctrl.setView(view, true);
          await frame(); await frame();
          const stationaryWrites = writes, frames = ctrl.getState().renderedFrames;
          eq(frames, 1, 'startup commands share one presentation');
          eq(viewer.getLifecycleStats().rafActive, false, 'stationary model sleeps');
          eq(host.querySelector('canvas').width, Math.floor(host.clientWidth * 1.5), 'interactive DPR');
          host.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true }));
          await frame(); eq(ctrl.getState().renderedFrames, frames + 1, 'wheel wakes orbit');
          sendKey(host, 'r', 'KeyR');
          await frame(); await frame();
          ok(ctrl.getState().renderedFrames > frames + 2, 'keyboard wakes transition');
          obs.disconnect();
          await ctrl.load('/test-assets/current.json', { domain: 'world', cameraMode: 'orbit' });
          await frame();
          const worldCanvasW = host.querySelector('canvas').width, worldHostW = host.clientWidth;
          const gl = host.querySelector('canvas').getContext('webgl2');
          const canvasDraws = [];
          const methods = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'];
          for (const method of methods) {
            const draw = gl[method].bind(gl);
            gl[method] = (...args) => {
              if (!gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) canvasDraws.push(args[0]);
              return draw(...args);
            };
          }
          ctrl.setGrid(false); await frame();
          for (const method of methods) delete gl[method];
          eq(canvasDraws.length, 1, 'one world composite to canvas');
          eq(canvasDraws[0], gl.TRIANGLES, 'full-screen output');
          const creations = viewer.getLifecycleStats().rendererCreations;
          const png = await viewer.renderThumbnail({ src: '/test-assets/current.json', domain: 'world' }, { asDataUrl: true });
          ok(png?.startsWith('data:image/png'), 'world thumbnail');
          eq(viewer.getLifecycleStats().rendererCreations, creations, 'mounted world shares its context');
          const inp = document.createElement('input'); stage.append(inp);
          eq(sendKey(inp, 'r', 'KeyR'), false, 'input ignores r');
          const before = snaps; eq(sendKey(stage, 'r', 'KeyR'), true, 'orbit owns r'); ok(snaps > before, 'r snap');
          ok(await ctrl.load('/test-assets/current.json', { domain: 'world', cameraMode: 'fly' }), 'reopen fly');
          eq(ctrl.getState().cameraMode, 'fly', 'fly'); eq(sendKey(stage, ' ', 'Space'), true, 'fly owns Space');
          stage.hidden = true; eq(sendKey(document.body, 'r', 'KeyR'), false, 'hidden ignores r'); stage.hidden = false;
          inp.remove();
          titleEl.textContent = '   '; await viewer.mount(host, '/test-assets/untitled.glb', { domain: 'model' });
          const blankLabel = host.querySelector('canvas')?.getAttribute('aria-label');
          const missingRes = await viewer.mount(host, '/test-assets/missing.glb', { domain: 'vfx' });
          ctrl.dispose();
          const remount = await viewer.mount(host, '/test-assets/fox.glb', { domain: 'model', autoRotate: false });
          const remounted = Boolean(remount && remount !== ctrl && remount.getState().ready);
          remount?.dispose();
          return { modelLabel, stationaryWrites, worldCanvasW, worldHostW, blankLabel, missingRes, remounted };
        })()`);
        assert.equal(s.modelLabel, `Tideline Heron ${suffix}`);
        assert.equal(s.stationaryWrites, 0);
        assert.ok(Math.abs(s.worldCanvasW - Math.round(s.worldHostW * 1.5)) <= 2);
        assert.deepEqual([s.blankLabel, s.missingRes, s.remounted], [generic, null, true]);
      });
    }

    // 2c. Landing page: CDP prefers-reduced-motion, 404 sibling isolation, rAF timeline & held/aborted load.
    missingModel = true;
    await chrome.withPage(async (page) => {
      await setReduced(page, true);
      await page.navigate(`${baseUrl}/?fastLayout=1`);
      const m0 = await page.evaluate(`(async () => {
        const { viewer } = await window.ashfoxWhenViewer();
        for (const panel of document.querySelectorAll('[role="tabpanel"]')) panel.hidden = false;
        const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
        window.__m = await viewer.mountScene(hosts[0], '/test-assets/motion-model.glb', { domain: 'model', autoRotate: true, previewClip: 'fish' });
        return window.__m.getState();
      })()`);
      assert.deepEqual([m0.activeClip, m0.playing, m0.autoRotate], ['fish', false, false]);
      await setReduced(page, false);
      const m1 = await page.evaluate('window.__m.getState()');
      assert.deepEqual([m1.playing, m1.autoRotate], [true, true]);
      await setReduced(page, true);
      await page.evaluate('window.__m.setPlaying(true)');
      await setReduced(page, false);
      await setReduced(page, true);
      assert.equal(
        await page.evaluate(
          '(() => { const p = window.__m.getState().playing; window.__m.dispose(); return p; })()',
        ),
        true,
      );
      await setReduced(page, false);

      await page.evaluate(`(async () => {
        const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
        const ok = (c, m) => { if (!c) throw new Error(m); };
        const { viewer } = await window.ashfoxWhenViewer();
        const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
        const worldHost = document.querySelector('#scene-world [data-stage-model]');
        const worldDiorama = await viewer.mountScene(worldHost, '/test-assets/current.json', { domain: 'structure' });
        ok(worldDiorama?.getState().ready && !worldDiorama.getState().error, 'world diorama mounts with structure domain');
        eq(viewer.getLifecycleStats().worlds.activeLeases, 1, 'world holds one active lease');
        const creationsBeforeThumb = viewer.getLifecycleStats().rendererCreations;
        const thumbUrl = await viewer.renderThumbnail({ src: '/test-assets/loop.glb', domain: 'model' }, { asDataUrl: true });
        ok(thumbUrl?.startsWith('data:image/png'), 'thumbnail uses shared context');
        eq(viewer.getLifecycleStats().rendererCreations, creationsBeforeThumb, 'thumbnail creates zero extra WebGL contexts');
        eq(viewer.getLifecycleStats().activeContexts, 1, 'single shared WebGL context');
        worldDiorama.dispose();
        eq(viewer.getLifecycleStats().worlds.activeLeases, 0, 'disposing world releases lease');
        const preAborted = new AbortController(); preAborted.abort();
        eq(await viewer.mountScene(worldHost, '/test-assets/current.json', { domain: 'structure', signal: preAborted.signal }), null, 'aborted mountScene returns null');
        const remountWorld = await viewer.mountScene(worldHost, '/test-assets/current.json', { domain: 'structure' });
        ok(remountWorld?.getState().ready && !remountWorld.getState().error, 'world diorama remounts cleanly');
        eq(viewer.getLifecycleStats().worlds.activeLeases, 1, 'remount holds single lease');
        remountWorld.dispose();
        eq(viewer.getLifecycleStats().worlds.activeLeases, 0, 'remount dispose releases lease');
        const hero = Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:80px;width:96px;height:96px;' });
        const live = await viewer.mountBackdrop(hero, '/test-assets/current.json');
        eq(hero.dataset.ready, 'true', 'visible backdrop');
        const canvas = hero.querySelector('canvas'), gl = canvas.getContext('webgl2'), ext = gl.getExtension('WEBGL_lose_context');
        const once = name => new Promise(r => canvas.addEventListener(name, r, { once: true }));
        const frame = () => new Promise(requestAnimationFrame);
        let submissions = 0, errors = 0;
        const onError = () => errors++;
        window.addEventListener('error', onError);
        const draw = gl.drawArrays.bind(gl);
        gl.drawArrays = (...args) => { submissions++; return draw(...args); };
        for (const dispose of [false, true]) {
          const lost = once('webglcontextlost');
          ext.loseContext(); await lost;
          const before = submissions;
          live.renderNow();
          if (dispose) live.dispose();
          await frame(); await frame();
          eq(submissions, before, 'no lost draws');
          eq(viewer.getLifecycleStats().rafActive, false, 'loop stopped');
          const restored = once('webglcontextrestored');
          const raf = window.requestAnimationFrame;
          let wakes = 0;
          window.requestAnimationFrame = cb => { wakes++; return raf(cb); };
          ext.restoreContext(); await restored;
          window.requestAnimationFrame = raf;
          eq(wakes, dispose ? 0 : 1, 'one restore wake for a live backdrop');
          for (let i = 0; !dispose && i < 12 && submissions === before; i++) await frame();
          eq(viewer.getLifecycleStats().rafActive, !dispose, 'only live loop resumes');
          if (!dispose) ok(submissions > before && canvas.parentNode === hero, 'same host resumed');
        }
        window.removeEventListener('error', onError);
        eq(errors, 0, 'no uncaught frame error');
        hero.remove();
        const offHero = Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:-2000px;width:64px;height:64px;' });
        offHero.dataset.ready = 'true';
        const bh = await viewer.mountBackdrop(offHero, '/test-assets/current.json');
        bh.dispose();
        eq(offHero.dataset.ready, undefined, 'backdrop dispose clears stale ready flag');
        offHero.remove();
        const [OrigIO, origFetch, origMM] = [window.IntersectionObserver, window.fetch, window.matchMedia];
        const base = viewer.getLifecycleStats();
        let raceIo = null, bhRace = null, remRace = null, navRace = null, mmListeners = 0;
        const fetches = [], heldRace = [];
        const flush = () => new Promise((r) => setTimeout(r, 15));
        const waitFor = async (n) => { for (let i = 0; i < 40 && fetches.length < n; i += 1) await Promise.resolve(); };
        window.IntersectionObserver = class { constructor(cb) { raceIo = cb; } observe() {} disconnect() {} };
        window.matchMedia = (q) => ({ matches: false, media: q, addEventListener: () => { mmListeners += 1; }, removeEventListener: () => { mmListeners -= 1; } });
        window.fetch = (u, init) => String(u).includes('/race-')
          ? (fetches.push(String(u)), new Promise((res) => heldRace.push(() => res(new Response(null, { status: 404 })))))
          : origFetch(u, init);
        const mkBox = (top) => Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:' + top + 'px;width:64px;height:64px;' });
        const raceHero = mkBox(0), remHero = mkBox(-2000), navHero = mkBox(0);
        const atBase = (label) => {
          const s = viewer.getLifecycleStats();
          eq(s.activeEntries, base.activeEntries, label + ' entries');
          eq(s.activeContexts, base.activeContexts, label + ' contexts');
          eq(s.worlds.activeLeases, base.worlds.activeLeases, label + ' leases');
          eq(s.parkedViews, base.parkedViews, label + ' parked');
          eq(s.rafActive, base.rafActive, label + ' raf');
          eq(mmListeners, 0, label + ' listeners');
        };
        try {
          const bp = viewer.mountBackdrop(raceHero, '/test-assets/race-1/current.json');
          await waitFor(1);
          raceIo?.([{ isIntersecting: false }]);
          bhRace = await bp;
          ok(typeof bhRace?.dispose === 'function', 'parked acquire retains disposable handle');
          eq(viewer.getLifecycleStats().worlds.activeLeases, 0, 'parked acquire releases lease');
          eq(viewer.getLifecycleStats().activeEntries, base.activeEntries + 1, 'parked host keeps viewport');
          eq(mmListeners, 1, 'parked host keeps listener');
          raceIo?.([{ isIntersecting: true }]);
          await waitFor(2);
          eq(fetches.length, 2, 're-entry resumes acquire');
          bhRace.dispose();
          raceIo?.([{ isIntersecting: true }]);
          await flush();
          eq(fetches.length, 2, 'disposed observer cannot fetch');
          heldRace.splice(0).forEach((fn) => fn());
          await flush();
          atBase('after late completion');
          remRace = await viewer.mountBackdrop(remHero, '/test-assets/race-2/current.json');
          remHero.remove();
          raceIo?.([{ isIntersecting: true }]);
          await flush();
          eq(fetches.length, 2, 'detached host cannot fetch');
          remRace.dispose();
          atBase('after detached dispose');
          const navP = viewer.mountBackdrop(navHero, '/test-assets/race-3/current.json');
          await waitFor(3);
          eq(viewer.getLifecycleStats().worlds.activeLeases, 1, 'nav acquire holds lease');
          worldHost.dataset.stageModel = '/test-assets/race-4/current.json';
          worldHost.closest('[data-stage]').querySelector('[data-stage-toggle]').click();
          await waitFor(4);
          eq(fetches.length, 4, 'page stage pending');
          for (const event of ['pagehide', 'pageshow']) window.dispatchEvent(new PageTransitionEvent(event, { persisted: true }));
          navRace = await navP;
          eq(navRace, null, 'nav abort returns null');
          heldRace.splice(0).forEach((fn) => fn());
          await flush();
          atBase('after nav abort');
        } finally {
          heldRace.splice(0).forEach((fn) => fn());
          bhRace?.dispose(); remRace?.dispose(); navRace?.dispose();
          window.IntersectionObserver = OrigIO; window.fetch = origFetch; window.matchMedia = origMM;
          raceHero.remove(); remHero.remove(); navHero.remove();
        }
        eq(await viewer.mountScene(hosts[0], hosts[0].dataset.stageModel, { domain: 'model' }), null, '404 null');
        const sibling = await viewer.mountScene(hosts[1], hosts[1].dataset.stageModel, { domain: 'structure' });
        ok(sibling?.getState().ready, 'sibling mounts');
        const exterior = sibling.getPose();
        eq(sibling.getState().storeys.map(s => s.label).join(), '1', 'observatory floor');
        sibling.setStorey(0);
        const room = sibling.getPose();
        ok(room.target[1] < exterior.target[1], 'discarded tower cannot pull focus up');
        sibling.setCameraPreset('reset', true);
        eq(sibling.getPose().target.join(), room.target.join(), 'reset keeps room centered');
        sibling.setStorey(null);
        ok(exterior.position.every((x, i) => Math.abs(x - sibling.getPose().position[i]) < 1e-6), 'restore exterior');
        await sibling.load('/media/catalog/cliff-archive.glb', { domain: 'structure' });
        eq(sibling.getState().storeys.map(s => s.label).join(), '1,2', 'number by floor, not height');
        const outside = sibling.getPose();
        for (const id of [0, 6, 0, 6]) {
          sibling.setStorey(id);
          const y = sibling.getPose().target[1];
          ok(y > id && y < id + 3, 'focus inside selected floor');
        }
        sibling.setStorey(null);
        eq(sibling.getPose().target.join(), outside.target.join(), 'switches preserve exterior');
        sibling.dispose();
        const host = Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:0;width:160px;height:160px;z-index:9999;' });
        const snaps = [];
        const oneCtrl = await viewer.mountScene(host, '/test-assets/oneshot.glb', { domain: 'vfx', onState: (s) => snaps.push({ at: performance.now(), playing: s.playing, progress: s.progress }) });
        snaps.length = 0;
        for (const end = Date.now() + 3000; Date.now() < end && oneCtrl.getState().playing;) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 150));
        const stopped = snaps.filter((s) => !s.playing);
        eq(stopped.length, 1, 'one terminal snapshot'); eq(stopped[0].progress, 1, 'progress=1');
        eq(viewer.getLifecycleStats().rafActive, false, 'completed effect sleeps');
        oneCtrl.setPlaying(true); eq(oneCtrl.getState().playing, true, 'restarts');
        oneCtrl.setPlaying(false); await frame();
        eq(viewer.getLifecycleStats().rafActive, false, 'paused effect sleeps');
        const loopSnaps = [], peer = mkBox(0);
        const loopCtrl = await viewer.mountScene(peer, '/test-assets/loop.glb', { domain: 'model', onState: (s) => loopSnaps.push({ at: performance.now(), playing: s.playing }) });
        await frame();
        const handedOff = oneCtrl.getState().renderedFrames;
        loopSnaps.length = 0;
        for (const end = Date.now() + 3000; Date.now() < end && loopSnaps.length < 4;) await new Promise((r) => setTimeout(r, 25));
        eq(oneCtrl.getState().renderedFrames, handedOff, 'active sibling leaves paused effect asleep');
        ok(loopSnaps.length >= 3 && loopSnaps.every((s) => s.playing), 'loop stays playing');
        for (let i = 1; i < loopSnaps.length; i += 1) ok(loopSnaps[i].at - loopSnaps[i - 1].at >= 75, 'throttled >= 75ms');
        loopCtrl.setPlaying(false); await frame();
        const paused = loopCtrl.getState().time;
        await new Promise(r => setTimeout(r, 120));
        loopCtrl.setPlaying(true); await frame();
        eq(loopCtrl.getState().time, paused, 'resume excludes sleep time');
        loopCtrl.dispose(); peer.remove(); oneCtrl.dispose(); host.remove();
      })()`);

      const loadCheck = page.evaluate(`(async () => {
        const { viewer } = await window.ashfoxWhenViewer();
        const host = Object.assign(document.body.appendChild(document.createElement('div')), { style: 'position:fixed;left:0;top:0;width:160px;height:160px;z-index:9999;' });
        const ctrl = await viewer.mount(host, '/test-assets/initial.glb', { domain: 'model', autoRotate: false });
        const slowP = ctrl.load('/test-assets/held/slow.glb', { domain: 'model' });
        const midState = ctrl.getState();
        const slowRes = await slowP;
        const frame = () => new Promise(requestAnimationFrame);
        const thumb = () => viewer.renderThumbnail({ src: '/test-assets/loop.glb', domain: 'model' }, { asDataUrl: true });
        await frame(); await thumb(); await frame();
        const settled = ctrl.getState().renderedFrames;
        const abortedP = ctrl.load('/test-assets/held/aborted.glb', { domain: 'model' });
        await thumb(); await frame();
        const loading = ctrl.getState().renderedFrames;
        const replaceRes = await ctrl.load('/test-assets/after.glb', { domain: 'model' });
        const abortedRes = await abortedP;
        await frame();
        const replaced = ctrl.getState().renderedFrames;
        ctrl.dispose(); host.remove();
        return { settled, loading, replaced, midState, slowReady: slowRes?.ready, replaceReady: replaceRes?.ready, abortedRes };
      })()`);
      for (let i = 0; i < 250 && !held.has('slow.glb'); i += 1)
        await new Promise((r) => setTimeout(r, 20));
      if (!held.has('slow.glb')) {
        loadCheck.catch(() => {});
        assert.fail('slow.glb never arrived');
      }
      held.get('slow.glb').writeHead(200, { 'content-type': 'model/gltf-binary' }).end(plainGlb);
      held.delete('slow.glb');
      const r = await loadCheck;
      assert.deepEqual([r.settled, r.loading, r.replaced], [2, 0, 1]);
      assert.deepEqual(
        [
          r.midState.ready,
          r.midState.loading,
          r.midState.renderedFrames,
          r.slowReady,
          r.abortedRes,
          r.replaceReady,
        ],
        [false, true, 0, true, null, true],
      );
    });

    // 2d. Bundle failure fallback (404) on EN & KO Studio.
    missingModel = false;
    viewerMode = '404';
    for (const locale of localeRegistry.locales) {
      const copy = siteMessages(locale);
      await chrome.withPage(async (page) => {
        await page.navigate(`${baseUrl}${locale.prefix}/assets/`);
        const st = await page.evaluate(`(async () => {
          document.querySelector('[data-gallery-card]').click();
          for (const end = Date.now() + 8000; Date.now() < end;) {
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
  } finally {
    for (const r of held.values()) r.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(worldRoot, { recursive: true, force: true });
  }
  console.log('landing viewer, lease, keyboard, motion, timeline & failure tests passed');
} finally {
  await closeSharedChrome();
}
