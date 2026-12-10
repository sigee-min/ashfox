import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildLeaseBundle,
  installDomGlobals,
  makeFakeElement,
  makeMinimalGlb,
  repoRoot,
} from './leaseDom.mjs';

export const runViewerLeaseTests = async () => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-lease-test-'));
  try {
    const mod = await buildLeaseBundle(tempDir);
    const {
      THREE,
      createViewportHost,
      getActiveWebGlContextCount,
      createStudioIbl,
      applyStudioEnvironment,
      resetStudioEnvironmentCache,
      readWorldManifest,
      WORLD_WIRE_FIXTURE,
    } = mod;
    const pmremMetrics = globalThis.__ashfoxLeaseTestMetrics;

    // 1. Single active entry mounts renderer.domElement directly with ZERO 2d drawImage copies
    let framesA = 0;
    const hostA = makeFakeElement('div', metrics);
    const vpA = createViewportHost(hostA, {
      ariaLabel: 'Primary',
      onFrame: () => {
        framesA += 1;
      },
    });
    const sharedDom = vpA.renderer.domElement;
    assert.equal(getActiveWebGlContextCount(), 1);
    assert.equal(sharedDom.parentNode, hostA);
    assert.deepEqual(
      [sharedDom.style.width, sharedDom.style.height, sharedDom.style.display],
      ['100%', '100%', 'block'],
    );
    for (let i = 0; i < 5; i += 1) vpA.renderNow(0.016);
    assert.equal(framesA, 5);
    assert.equal(metrics.getContext2d, 0, 'single active entry must not create 2d context');
    assert.equal(metrics.drawImages, 0, 'single active entry must do zero drawImage copies');

    // 2. Second concurrent visible entry leases renderer via fallback snapshot (re-rendering outgoing entry first)
    const hostB = makeFakeElement('div', metrics);
    const vpB = createViewportHost(hostB, { ariaLabel: 'Secondary' });
    vpB.renderNow(0.016);
    assert.equal(
      framesA,
      6,
      'outgoing un-snapshotted entry re-renders synchronously before drawImage',
    );
    assert.equal(sharedDom.parentNode, hostB, 'second visible entry leases renderer.domElement');
    assert.equal(hostA.children.length, 1, 'previous visible entry gets fallback snapshot canvas');
    assert.notEqual(hostA.children[0], sharedDom);
    assert.ok(metrics.drawImages >= 1, 'handoff materializes fallback snapshot');
    vpB.dispose();
    const drawImagesBeforeRestore = metrics.drawImages;
    vpA.renderNow(0.016);
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(hostA.children.length, 1);
    assert.equal(metrics.drawImages, drawImagesBeforeRestore);

    // 2b. Backdrop + primary interactive entry: interactive holds direct mount with zero per-frame drawImage
    const hostHero = makeFakeElement('div', metrics);
    const vpHero = createViewportHost(hostHero, {
      isBackdrop: true,
      prepend: true,
      ariaHidden: true,
    });
    vpHero.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostHero);
    const prevDraws = metrics.drawImages;
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(metrics.drawImages, prevDraws);
    for (let i = 0; i < 4; i += 1) vpA.renderNow(0.016);
    assert.equal(metrics.drawImages, prevDraws);
    dom.setIntersecting(hostA, false);
    vpHero.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostHero);
    assert.equal(metrics.drawImages, prevDraws);
    vpHero.dispose();
    vpA.dispose();

    // 3. Lazy domain-scoped Studio IBL + single PMREMGenerator reuse + context-loss envRT invalidation
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    const iblRenderer = new THREE.WebGLRenderer();
    const iblScene = new THREE.Scene();
    const ibl = createStudioIbl(iblRenderer, iblScene);
    assert.equal(pmremMetrics.pmremCount, 0, 'createStudioIbl must not bake eagerly');
    ibl.syncDomain('world');
    assert.equal(pmremMetrics.pmremCount, 0, 'world domain must never bake studio IBL');
    assert.equal(iblScene.environment, null);
    ibl.syncDomain('model');
    assert.equal(pmremMetrics.pmremCount, 1, 'model domain lazily allocates 1 PMREMGenerator');
    assert.equal(pmremMetrics.pmremFromSceneCount, 1);
    ibl.syncDomain('structure');
    assert.equal(
      pmremMetrics.pmremFromSceneCount,
      1,
      'reuses baked envRT across non-world domains',
    );
    const firstIblTex = iblScene.environment;
    ibl.syncDomain('world');
    ibl.invalidate();
    assert.equal(ibl.rebake(), null, 'rebake stays skipped while world domain is active');
    ibl.syncDomain('model');
    assert.equal(
      pmremMetrics.pmremFromSceneCount,
      2,
      'context loss invalidates envRT across world->model',
    );
    assert.notEqual(
      iblScene.environment,
      firstIblTex,
      're-baked environment replaces invalidated target',
    );
    applyStudioEnvironment(iblRenderer, new THREE.Scene());
    assert.equal(
      pmremMetrics.pmremCount,
      2,
      'WeakMap reuses single PMREMGenerator per live context',
    );
    assert.equal(pmremMetrics.pmremFromSceneCount, 3);
    ibl.dispose();
    resetStudioEnvironmentCache(iblRenderer);

    // 4. Viewer mount: world DPR capped at 1.5, zero studio IBL on world, zero stationary dataset thrash
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('test.world.json')) {
        return new Response(
          JSON.stringify(
            readWorldManifest({
              ...WORLD_WIRE_FIXTURE,
              id: 'test',
              size: 64,
              chunkSize: 64,
              chunksPerAxis: 1,
              chunks: [{ cx: 0, cz: 0 }],
            }),
          ),
          {
            status: 200,
          },
        );
      }
      if (s.endsWith('fox.glb')) return new Response(makeMinimalGlb(true), { status: 200 });
      if (s.endsWith('.glb')) return new Response(makeMinimalGlb(false), { status: 200 });
      if (s.endsWith('.height.bin')) {
        return new Response(new Uint8Array(WORLD_WIRE_FIXTURE.heightBin.samplesPerAxis ** 2 * 2), {
          status: 200,
        });
      }
      return new Response(new Uint8Array(0), { status: 200 });
    };
    const studioHost = makeFakeElement('div', metrics);
    const datasetWrites = [];
    studioHost.dataset = new Proxy(
      {},
      {
        set: (t, p, v) => (datasetWrites.push(String(p)), (t[p] = v), true),
        deleteProperty: (t, p) => (delete t[p], true),
      },
    );
    let lastErr = null;
    const mountUrl = (host, url, domain) =>
      globalThis.window.ashfoxViewer.mount(host, url, {
        domain,
        autoRotate: false,
        onState: (s) => s?.error && (lastErr = s.error),
      });
    const ctrl = await mountUrl(studioHost, 'https://cdn.example/models/fox.glb', 'model');
    assert.ok(ctrl, `model mount succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 2);
    assert.equal(pmremMetrics.pmremCount, 1);
    datasetWrites.length = 0;
    for (let i = 0; i < 4; i += 1) ctrl.setView('iso');
    assert.deepEqual(datasetWrites, []);
    assert.ok(ctrl.getState().renderedFrames >= 4);

    const worldState = await ctrl.load('https://cdn.example/worlds/test/test.world.json', {
      domain: 'world',
    });
    assert.ok(worldState, `world load succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 1.5);
    ctrl.dispose();

    // 5. Mounting world first never triggers Studio IBL bake, and framing precedes stage.attachModel
    pmremMetrics.pmremCount = 0;
    pmremMetrics.pmremFromSceneCount = 0;
    const worldHost = makeFakeElement('div', metrics);
    const worldCtrl = await mountUrl(
      worldHost,
      'https://cdn.example/worlds/test/test.world.json',
      'world',
    );
    assert.ok(worldCtrl, `world-first mount succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 1.5);
    assert.equal(pmremMetrics.pmremFromSceneCount, 1);
    worldCtrl.dispose();

    const viewerSrc = await readFile(path.join(repoRoot, 'scripts/landing/viewer.js'), 'utf8');
    assert.ok(
      viewerSrc.indexOf('studioControls.frameBounds(') < viewerSrc.indexOf('stage.attachModel(') &&
        viewerSrc.indexOf('studioControls.resize()') < viewerSrc.indexOf('stage.attachModel('),
      'camera framing and resize must precede stage.attachModel so CSM receives new world frustum',
    );
  } finally {
    delete globalThis.__ashfoxLeaseTestMetrics;
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
};
