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
      createStudioEnvironment,
      defaultLook,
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

    const renderer = new THREE.WebGLRenderer();
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const studio = createStudioEnvironment(renderer, scene, camera, {
      look: defaultLook,
      quality: 'balanced',
      backdrop: 'sky',
    });
    const first = scene.environment;
    assert.ok(first);
    studio.setBackdrop('neutral');
    assert.equal(scene.environment, first);
    assert.equal(pmremMetrics.pmremFromCubemapCount, 1);
    studio.rebake();
    assert.notEqual(scene.environment, first);
    assert.equal(pmremMetrics.pmremFromCubemapCount, 2);
    studio.dispose();
    assert.equal(scene.environment, null);
    assert.equal(pmremMetrics.pmremDisposeCount, 2);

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
    const remountCtrl = await mountUrl(studioHost, 'https://cdn.example/models/fox.glb', 'model');
    assert.ok(
      remountCtrl && remountCtrl !== ctrl && remountCtrl.getState().ready,
      'remount after dispose replaces disposed controller',
    );
    remountCtrl.dispose();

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
      viewerSrc.indexOf('viewer.orbit.frameBounds(') < viewerSrc.indexOf('stage.attachModel(') &&
        viewerSrc.indexOf('viewer.orbit.resize()') < viewerSrc.indexOf('stage.attachModel('),
      'camera framing and resize must precede stage.attachModel so CSM receives new world frustum',
    );
  } finally {
    delete globalThis.__ashfoxLeaseTestMetrics;
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
  for (const locale of localeRegistry.locales) await testLocalizedLabels(locale);
  await testStudioLoadCleanup();
};

const trackObjectDisposal = (root) => {
  const geoms = new Set();
  const mats = new Set();
  const counts = { geoms: 0, mats: 0 };
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    if (obj.geometry && !geoms.has(obj.geometry)) {
      geoms.add(obj.geometry);
      obj.geometry.addEventListener('dispose', () => {
        counts.geoms += 1;
      });
    }
    const list = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
    for (const mat of list) {
      if (!mats.has(mat)) {
        mats.add(mat);
        mat.addEventListener('dispose', () => {
          counts.mats += 1;
        });
      }
    }
  });
  return { geoms, mats, counts };
};

const assertWorldDetachedAndDisposedOnce = (wRec, label) => {
  assert.equal(wRec.runtime.runtimeDisposes, 1, `${label}: runtime disposed once`);
  assert.equal(wRec.worldDisposes, 1, `${label}: world disposed once`);
  assert.equal(wRec.root.parent, null, `${label}: world root detached from viewer.scene`);
  assert.equal(
    wRec.scene.children.includes(wRec.root),
    false,
    `${label}: world root absent from viewer.scene.children`,
  );
};

const awaitAbortingStream = (hooks, loadWorld) => {
  const entered = Promise.withResolvers();
  let worldRec = null;
  hooks.onStreamAround = (wRec, signal) => {
    worldRec = wRec;
    entered.resolve();
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted mid-stream', 'AbortError')),
        { once: true },
      );
    });
  };
  const pending = loadWorld();
  return {
    pending,
    waitEntered: async () => {
      await entered.promise;
      hooks.onStreamAround = null;
      assert.ok(worldRec, 'world loaded before streamAround');
      assert.equal(worldRec.root.parent, worldRec.scene, 'world root enters viewer.scene');
      assert.equal(worldRec.runtime.runtimeDisposes, 0);
      return worldRec;
    },
  };
};

const testPreCommitFailureCleanup = async (ctrl, hooks) => {
  let streamFailWorld = null;
  hooks.onStreamAround = (wRec) => {
    streamFailWorld = wRec;
    return Promise.reject(new Error('streamAround boom'));
  };
  const streamFailResult = await ctrl.load(
    'https://cdn.example/worlds/stream-fail/stream-fail.world.json',
    { domain: 'world' },
  );
  hooks.onStreamAround = null;
  assert.equal(streamFailResult, null, 'failed streamAround returns null');
  assert.ok(streamFailWorld, 'world reached streamAround');
  assert.equal(ctrl.getState().error, 'streamAround boom');
  assertWorldDetachedAndDisposedOnce(streamFailWorld, 'current streamAround failure');

  let attachFailWorld = null;
  hooks.onAttachAtmosphere = (wRec) => {
    attachFailWorld = wRec;
    throw new Error('attachModel world boom');
  };
  const worldResult = await ctrl.load(
    'https://cdn.example/worlds/attach-fail/attach-fail.world.json',
    { domain: 'world' },
  );
  hooks.onAttachAtmosphere = null;
  assert.equal(worldResult, null, 'failed world attachModel returns null');
  assert.ok(attachFailWorld, 'world reached stage.attachModel');
  assert.equal(ctrl.getState().ready, false);
  assert.equal(ctrl.getState().loading, false);
  assert.equal(ctrl.getState().error, 'attachModel world boom');
  assertWorldDetachedAndDisposedOnce(attachFailWorld, 'world attachModel failure');

  let failedGlbRoot = null;
  let failedGlbTrack = null;
  let failedStudioRec = null;
  hooks.onPrepareStudio = (root, sRec) => {
    failedGlbRoot = root;
    failedGlbTrack = trackObjectDisposal(root);
    failedStudioRec = sRec;
    throw new Error('attachModel model boom');
  };
  const modelResult = await ctrl.load('https://cdn.example/models/attach-fail.glb', {
    domain: 'model',
  });
  hooks.onPrepareStudio = null;
  assert.equal(modelResult, null, 'failed model attachModel returns null');
  assert.ok(failedGlbRoot && failedGlbTrack && failedStudioRec);
  assert.ok(failedGlbTrack.geoms.size > 0 && failedGlbTrack.mats.size > 0);
  assert.equal(ctrl.getState().error, 'attachModel model boom');
  assert.equal(failedStudioRec.disposes, 1, 'studio environment disposed once');
  assert.equal(failedGlbTrack.counts.geoms, failedGlbTrack.geoms.size, 'GLTF geometries disposed');
  assert.equal(failedGlbTrack.counts.mats, failedGlbTrack.mats.size, 'GLTF materials disposed');
  assert.equal(failedGlbRoot.parent, null, 'failed GLTF root not left in viewer.scene');
  return { streamFailWorld, attachFailWorld, failedGlbTrack, failedStudioRec };
};

const testStreamAbortOnDispose = async (viewer, metrics, hooks) => {
  const host = makeFakeElement('div', metrics);
  const ctrl = await viewer.mount(host, 'https://cdn.example/models/seed.glb', {
    domain: 'model',
    autoRotate: false,
  });
  assert.ok(ctrl);
  const stream = awaitAbortingStream(hooks, () =>
    ctrl.load('https://cdn.example/worlds/dispose/dispose.world.json', { domain: 'world' }),
  );
  const disposeWorld = await stream.waitEntered();
  ctrl.dispose();
  assert.equal(await stream.pending, null, 'dispose-aborted world load returns null');
  assert.equal(ctrl.disposed, true);
  assertWorldDetachedAndDisposedOnce(disposeWorld, 'mid-stream dispose()');
  ctrl.dispose();
  assert.equal(disposeWorld.runtime.runtimeDisposes, 1, 'second dispose() never double-disposes');
};

const testStudioLoadCleanup = async () => {
  const metrics = { getContext2d: 0, clearRects: 0, drawImages: 0 };
  const dom = installDomGlobals(metrics);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-load-cleanup-'));
  const hooks = {
    runtimes: [],
    studios: [],
    onStreamAround: null,
    onAttachAtmosphere: null,
    onPrepareStudio: null,
  };
  globalThis.__ashfoxViewerTestHooks = hooks;
  try {
    const { readWorldManifest, WORLD_WIRE_FIXTURE } = await buildLeaseBundle(tempDir, {
      instrumentLoad: true,
    });
    const viewer = globalThis.window.ashfoxViewer;
    let deferredGlb = null;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.endsWith('slow.glb') && deferredGlb) return deferredGlb.promise;
      if (s.endsWith('.world.json')) {
        return new Response(
          JSON.stringify(
            readWorldManifest({
              ...WORLD_WIRE_FIXTURE,
              id: 'cleanup',
              size: 64,
              chunkSize: 64,
              chunksPerAxis: 1,
              chunks: [{ cx: 0, cz: 0 }],
            }),
          ),
          { status: 200 },
        );
      }
      if (s.endsWith('.glb')) return new Response(makeMinimalGlb(true), { status: 200 });
      if (s.endsWith('.height.bin')) {
        return new Response(new Uint8Array(WORLD_WIRE_FIXTURE.heightBin.samplesPerAxis ** 2 * 2), {
          status: 200,
        });
      }
      return new Response(new Uint8Array(0), { status: 200 });
    };

    // 1. Landing viewer reports not ready (and renderedFrames === 0) while a new asset loads.
    const host = makeFakeElement('div', metrics);
    const observedLoadingStates = [];
    const ctrl = await viewer.mount(host, 'https://cdn.example/models/initial.glb', {
      domain: 'model',
      autoRotate: false,
      onState: (s) => observedLoadingStates.push({ ...s }),
    });
    assert.ok(ctrl && ctrl.getState().ready === true && ctrl.getState().renderedFrames >= 1);
    deferredGlb = Promise.withResolvers();
    observedLoadingStates.length = 0;
    const slowLoad = ctrl.load('https://cdn.example/models/slow.glb', { domain: 'model' });
    assert.equal(ctrl.getState().ready, false, 'landing viewer reports not ready while loading');
    assert.equal(
      ctrl.getState().loading,
      true,
      'landing viewer reports loading=true while loading',
    );
    assert.equal(ctrl.getState().renderedFrames, 0, 'clearContent resets renderedFrames on reload');
    assert.ok(
      observedLoadingStates.some((s) => s.loading === true && s.ready === false),
      'emitted loading state reports ready=false',
    );
    deferredGlb.resolve(new Response(makeMinimalGlb(true), { status: 200 }));
    const slowState = await slowLoad;
    assert.ok(slowState && slowState.ready === true && slowState.loading === false);
    deferredGlb = null;

    // 2. Abort mid-stream via asset switch: uncommitted world runtime & root are disposed once and leave viewer.scene.
    const switchStream = awaitAbortingStream(hooks, () =>
      ctrl.load('https://cdn.example/worlds/switch/switch.world.json', { domain: 'world' }),
    );
    const switchWorld = await switchStream.waitEntered();
    const replacementState = await ctrl.load('https://cdn.example/models/after-switch.glb', {
      domain: 'model',
    });
    assert.equal(await switchStream.pending, null, 'superseded world load returns null');
    assert.ok(replacementState && replacementState.ready === true, 'replacement asset commits');
    assertWorldDetachedAndDisposedOnce(switchWorld, 'mid-stream asset switch');

    // 3. streamAround() and stage.attachModel() failures release all resources once.
    const { streamFailWorld, attachFailWorld, failedGlbTrack, failedStudioRec } =
      await testPreCommitFailureCleanup(ctrl, hooks);

    // 4. Committed world transfers ownership to viewer and is disposed exactly once on ctrl.dispose().
    const committedWorldState = await ctrl.load(
      'https://cdn.example/worlds/committed/committed.world.json',
      { domain: 'world' },
    );
    assert.ok(committedWorldState && committedWorldState.ready === true);
    const committedWorld = hooks.runtimes.at(-1).worlds.at(-1);
    assert.equal(committedWorld.runtime.runtimeDisposes, 0, 'committed world stays live');
    assert.equal(committedWorld.root.parent, committedWorld.scene);

    ctrl.dispose();
    ctrl.dispose();
    assertWorldDetachedAndDisposedOnce(committedWorld, 'committed world dispose');
    assert.equal(switchWorld.runtime.runtimeDisposes, 1, 'aborted world never disposed twice');
    assert.equal(
      streamFailWorld.runtime.runtimeDisposes,
      1,
      'stream-fail world never disposed twice',
    );
    assert.equal(attachFailWorld.runtime.runtimeDisposes, 1, 'failed world never disposed twice');
    assert.equal(failedStudioRec.disposes, 1, 'failed studio never disposed twice');
    assert.equal(failedGlbTrack.counts.geoms, failedGlbTrack.geoms.size);
    assert.equal(failedGlbTrack.counts.mats, failedGlbTrack.mats.size);

    // 5. Abort mid-stream via ctrl.dispose().
    await testStreamAbortOnDispose(viewer, metrics, hooks);
  } finally {
    delete globalThis.__ashfoxViewerTestHooks;
    delete globalThis.__ashfoxLeaseTestMetrics;
    dom.restore();
    await rm(tempDir, { recursive: true, force: true });
  }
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
  const title = { textContent: assetTitle(locale, 'tideline_heron') };
  const host = titleHost(metrics, title, '[data-studio-stage]', '[data-inspector-title]');
  const mount = (file, domain = 'model') =>
    viewer.mount(host, `https://example.test/${file}.glb`, { domain });
  const ctrl = await mount('tideline_heron');
  assert.ok(ctrl);
  try {
    assert.equal(canvasLabel(host), expected(title.textContent));
    title.textContent = assetTitle(locale, 'tidal_observatory');
    const next = mount('tidal_observatory', 'structure');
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

    title.textContent = assetTitle(locale, 'spore_bloom');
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
