import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { STAGE_ITEMS } from '../../apps/site/src/templates/landingData.mjs';
import { localeRegistry } from '../../apps/site/src/locales.mjs';
import { siteMessages } from '../../apps/site/src/messages.mjs';
import catalog from './catalog.js';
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
    assert.equal(sharedDom.getAttribute('aria-label'), 'Primary');
    vpA.setAriaLabel('Primary updated');
    assert.equal(sharedDom.getAttribute('aria-label'), 'Primary updated');
    vpA.setAriaLabel('');
    assert.equal(sharedDom.getAttribute('aria-label'), null);
    vpA.setAriaLabel('Primary updated');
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
    assert.equal(hostA.children[0].getAttribute('aria-label'), 'Primary updated');
    vpA.setAriaLabel('Primary while unleased');
    assert.equal(hostA.children[0].getAttribute('aria-label'), 'Primary while unleased');
    assert.equal(sharedDom.getAttribute('aria-label'), 'Secondary');
    assert.ok(metrics.drawImages >= 1, 'handoff materializes fallback snapshot');
    vpB.dispose();
    const drawImagesBeforeRestore = metrics.drawImages;
    vpA.renderNow(0.016);
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(hostA.children.length, 1);
    assert.equal(sharedDom.getAttribute('aria-label'), 'Primary while unleased');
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
    assert.equal(sharedDom.getAttribute('aria-label'), null);
    assert.equal(sharedDom.getAttribute('aria-hidden'), 'true');
    const prevDraws = metrics.drawImages;
    vpA.renderNow(0.016);
    assert.equal(sharedDom.parentNode, hostA);
    assert.equal(sharedDom.getAttribute('aria-label'), 'Primary while unleased');
    assert.equal(sharedDom.getAttribute('aria-hidden'), null);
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
    assert.equal(canvasLabel(studioHost), 'Interactive 3D preview');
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
    pmremMetrics.pmremFromCubemapCount = 0;
    const worldHost = makeFakeElement('div', metrics);
    const worldCtrl = await mountUrl(
      worldHost,
      'https://cdn.example/worlds/test/test.world.json',
      'world',
    );
    assert.ok(worldCtrl, `world-first mount succeeds (error=${lastErr})`);
    assert.equal(vpA.renderer.getPixelRatio(), 1.5);
    assert.equal(pmremMetrics.pmremFromSceneCount, 0);
    assert.equal(pmremMetrics.pmremFromCubemapCount, 1);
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
  for (const locale of localeRegistry.locales) await testLocalizedLabels(locale);
};

const labelFixture = {
  en: { generic: 'Interactive 3D preview', suffix: 'interactive 3D preview' },
  ko: { generic: '인터랙티브 3D 미리 보기', suffix: '인터랙티브 3D 미리 보기' },
};

const assetTitle = (locale, id) =>
  catalog.ASSET_CATALOG.find((entry) => entry.id === id).name[locale];

const titleHost = (metrics, title, scope, selector) => {
  const host = makeFakeElement('div', metrics);
  host.closest = (sel) =>
    sel === scope ? { querySelector: (key) => (key === selector ? title : null) } : null;
  return host;
};

const canvasLabel = (host) => host.querySelector('canvas')?.getAttribute('aria-label');

const testLandingLabels = async (viewer, metrics, locale, expected) => {
  const scenes = [];
  try {
    for (const item of STAGE_ITEMS.filter((item) => item.view === '3d')) {
      const title = assetTitle(locale, item.id);
      const host = titleHost(metrics, { textContent: title }, '[data-scene]', 'figcaption strong');
      const ctrl = await viewer.mountScene(host, `https://example.test/${item.id}.glb`, {
        domain: item.mountDomain || item.domain,
      });
      assert.ok(ctrl, `${locale}: ${item.domain} scene must mount`);
      scenes.push({ ctrl, host, title });
    }
    // Check after all leases have changed, not just when each canvas is first mounted.
    assert.equal(scenes.length, 4);
    for (const { host, title } of scenes) {
      assert.equal(canvasLabel(host), expected(title));
    }
  } finally {
    for (const { ctrl } of scenes) ctrl.dispose();
  }
};

const testStudioLabels = async (viewer, metrics, locale, expected, generic, deferred) => {
  const title = { textContent: assetTitle(locale, 'goblin_wolf_rider') };
  const host = titleHost(metrics, title, '[data-studio-stage]', '[data-inspector-title]');
  const mount = (file, domain = 'model') =>
    viewer.mount(host, `https://example.test/${file}.glb`, { domain });
  const ctrl = await mount('goblin_wolf_rider');
  assert.ok(ctrl);
  try {
    assert.equal(canvasLabel(host), expected(title.textContent));
    title.textContent = assetTitle(locale, 'tavern');
    const next = mount('tavern', 'structure');
    assert.equal(
      canvasLabel(host),
      expected(title.textContent),
      'update before async load settles',
    );
    assert.equal(await next, ctrl, 'Studio reuses its controller');
    assert.equal(canvasLabel(host), expected(title.textContent));

    title.textContent = 'Previous selection';
    const stale = mount('deferred');
    title.textContent = 'Selected $& asset';
    assert.equal(await mount('new'), ctrl);
    deferred.resolve(new Response(makeMinimalGlb(true)));
    assert.equal(await stale, null);
    assert.equal(canvasLabel(host), expected(title.textContent));

    title.textContent = '   ';
    assert.equal(await mount('untitled'), ctrl);
    assert.equal(canvasLabel(host), generic);

    title.textContent = assetTitle(locale, 'flame_cleave');
    assert.equal(await mount('missing', 'vfx'), null);
    assert.equal(
      canvasLabel(host),
      expected(title.textContent),
      'failed load must not retain old label',
    );
  } finally {
    ctrl.dispose();
  }
};

const testLocalizedLabels = async (locale) => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-viewer-labels-'));
  try {
    const copy = siteMessages(locale);
    const fixture = labelFixture[locale.code];
    assert.equal(copy.previewLabel, fixture.generic);
    assert.equal(copy.previewAssetLabel, `{title} ${fixture.suffix}`);
    dom.doc.body.dataset.siteCopy = JSON.stringify(copy);
    dom.doc.hidden = true;
    await buildLeaseBundle(tempDir);
    const viewer = globalThis.window.ashfoxViewer;
    const deferred = Promise.withResolvers();
    globalThis.fetch = async (url) => {
      if (url.endsWith('deferred.glb')) return deferred.promise;
      if (url.endsWith('missing.glb')) return new Response(null, { status: 404 });
      return new Response(makeMinimalGlb(true));
    };
    const expected = (title) => `${title} ${fixture.suffix}`;
    await testLandingLabels(viewer, metrics, locale.code, expected);
    await testStudioLabels(viewer, metrics, locale.code, expected, fixture.generic, deferred);
  } finally {
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
};
