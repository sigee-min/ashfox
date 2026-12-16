import * as THREE from 'three';
import {
  computeAssetBounds,
  createAssetViewer,
} from '../../packages/render-core/src/viewer/assetViewer.ts';
import { createLodController } from '../../packages/render-core/src/lodController.ts';
import { loadGlbFromCache } from '../../packages/render-core/src/glbCache.ts';
import { createAshfoxRuntime } from '../../packages/library/sdk/three/adapters/v185/index.ts';
import { shortcutOwner } from '../../apps/site/src/studio/state.js';
import {
  previewLabel as defaultPreviewLabel,
  previewAssetLabel as defaultPreviewAssetLabel,
} from '../../apps/site/src/messages/en.json';
import { landingLook } from './viewer/ibl.js';
import { createStudioStage } from './viewer/scene.js';
import { mountWorldBackdrop } from './viewer/backdrop.js';
import { createViewerMounts } from './viewer/mounts.js';
import { createSectionCut } from './viewer/section.js';
import { createSpectatorCameraController } from './viewer/spectatorCamera.js';
import { createThumbnailController } from './viewer/thumbs.js';

const isWorldManifestUrl = (url) =>
  typeof url === 'string' && url.split('?')[0].endsWith('.world.json');

const siteCopy = (() => {
  try {
    return JSON.parse(document.body.dataset.siteCopy || '{}');
  } catch {
    return {};
  }
})();

const previewAriaLabel = (host) => {
  const title = (
    host.closest('[data-scene]')?.querySelector('figcaption strong') ??
    host.closest('[data-studio-stage]')?.querySelector('[data-inspector-title]')
  )?.textContent?.trim();
  return title
    ? (siteCopy.previewAssetLabel || defaultPreviewAssetLabel).replace('{title}', () => title)
    : siteCopy.previewLabel || defaultPreviewLabel;
};

const resolveMaxDpr = (domain, explicitMax) =>
  typeof explicitMax === 'number' && Number.isFinite(explicitMax) && explicitMax > 0
    ? explicitMax
    : domain === 'world'
      ? 1.5
      : 2;

const ownsStudioInput = (host, event) =>
  host.isConnected &&
  !host.closest('[hidden]') &&
  (host.closest('[data-studio-stage]') ||
    document.pointerLockElement === host ||
    (event.target?.nodeType && host.contains(event.target)));

const loadWorldSource = async (viewer, src, opts, signal, onProgress) => {
  onProgress?.(0.08);
  const runtime = createAshfoxRuntime({
    scene: viewer.scene,
    renderer: viewer.renderer,
    quality: 'balanced',
    loader: { loadAsync: (url) => loadGlbFromCache(url, { signal }) },
    fetchFn: fetch,
  });
  try {
    const world = await runtime.loadWorld(src, {
      signal,
      structures: opts.structures,
      enableAtmosphere: false,
      enablePost: true,
      streamSidecars: true,
    });
    return { runtime, world, gltf: { scene: world.root, animations: [] } };
  } catch (err) {
    runtime.dispose();
    throw err;
  }
};

const createStudioController = (host, initialOptions = {}) => {
  let currentSrc = '';
  let currentDomain = initialOptions.domain || 'model';
  let onStateCb = typeof initialOptions.onState === 'function' ? initialOptions.onState : null;
  let loading = false;
  let pendingCameraMode = null;
  let errorMsg = null;
  let lastTimelineEmit = 0;
  let stateEmitSeq = 0;
  let activeWorld = null;
  let lastStreamPos = null;
  let loadedChunkCount = 0;
  let lodChanged = false;
  let stage = null;
  let section = null;
  const lod = createLodController();

  const viewer = createAssetViewer(host, {
    ariaLabel: previewAriaLabel(host),
    maxPixelRatio: resolveMaxDpr(currentDomain, initialOptions.maxPixelRatio),
    minIntervalMs: initialOptions.maxFps ? 1000 / initialOptions.maxFps : 0,
    createFlyController: createSpectatorCameraController,
    canHandleKey: (event, mode) =>
      ownsStudioInput(host, event) && shortcutOwner(event, mode) === 'camera',
    onResize: (w, h) => stage?.resize(w, h),
    onBeforeRender: (animDelta, cam) => {
      section.update(animDelta);
      if (activeWorld && (!lastStreamPos || lastStreamPos.distanceToSquared(cam.position) >= 16)) {
        lastStreamPos = (lastStreamPos ?? new THREE.Vector3()).copy(cam.position);
        void activeWorld.streamAround(cam).then(() => {
          if (!activeWorld || viewer.disposed) return;
          const next = activeWorld.getLoadedChunks().length;
          if (next === loadedChunkCount) return;
          loadedChunkCount = next;
          lod.attachModel(activeWorld.root, computeAssetBounds(activeWorld.root, 'world'));
        });
      }
      stage.update(cam, animDelta);
      lodChanged = lod.update(cam.position);
    },
    renderScene: (scene, cam, renderer) => {
      if (stage.render(cam)) return;
      cam.layers.enable(2);
      renderer.render(scene, cam);
      cam.layers.disable(2);
    },
    onAfterRender: ({ wasPlaying, playback }) => {
      if (
        lodChanged ||
        (wasPlaying && !playback.playing) ||
        (playback.playing && playback.duration > 0 && performance.now() - lastTimelineEmit >= 80)
      ) {
        emitState();
      }
    },
    onContextRestored: () => stage?.rebakeAtmosphere(),
    onStateChange: () => emitState(),
  });

  try {
    stage = createStudioStage(viewer.scene, viewer.renderer, host);
    section = createSectionCut(viewer.renderer);
  } catch (error) {
    viewer.dispose();
    stage?.dispose();
    throw error;
  }

  const getState = () => {
    const core = viewer.getState();
    return {
      src: currentSrc,
      domain: currentDomain,
      loading,
      error: errorMsg,
      fullscreen: document.fullscreenElement === host,
      sectionCut: section.getCurrent(),
      ...stage.getState(),
      ...core,
      ...(core.ready
        ? {}
        : { cameraMode: pendingCameraMode || core.cameraMode, pointerLocked: false }),
      ...lod.getState(),
    };
  };

  const emitState = () => {
    if (viewer.disposed || !onStateCb) return;
    stateEmitSeq += 1;
    lastTimelineEmit = performance.now();
    try {
      onStateCb(getState());
    } catch {
      // Ignore external listener errors so the render loop stays alive.
    }
  };

  const resetHostState = () => {
    activeWorld = lastStreamPos = null;
    loadedChunkCount = 0;
    lod.reset();
    section.attach(null);
    viewer.viewport.setLocalClipping(false);
  };

  const load = async (src, opts = {}) => {
    if (viewer.disposed) return null;
    const { signal, isCurrent } = viewer.beginLoad();
    viewer.orbit.detachInput();
    if (typeof opts.onState === 'function') onStateCb = opts.onState;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const domain = opts.domain || currentDomain || 'model';
    const status =
      opts.statusEl !== undefined ? opts.statusEl : document.querySelector('[data-model-status]');
    const fallback = host.querySelector('img');
    currentSrc = src;
    currentDomain = domain;
    loading = true;
    errorMsg = null;
    delete host.dataset.ready;
    let disposeUncommitted = null;
    const releaseUncommitted = () => {
      const fn = disposeUncommitted;
      disposeUncommitted = null;
      fn?.();
    };
    try {
      viewer.viewport.setAriaLabel(previewAriaLabel(host));
      pendingCameraMode = opts.cameraMode || (domain === 'world' ? 'fly' : 'orbit');
      viewer.clearContent();
      resetHostState();
      const maxDpr = resolveMaxDpr(domain, opts.maxPixelRatio ?? initialOptions.maxPixelRatio);
      viewer.viewport.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
      if (opts.backdrop !== undefined) stage.setBackdrop(opts.backdrop);
      if (typeof opts.grid === 'boolean') stage.setGrid(opts.grid);
      if (typeof opts.wireframe === 'boolean') stage.setWireframe(opts.wireframe);
      if (typeof opts.autoRotate === 'boolean') viewer.orbit.setAutoRotate(opts.autoRotate);
      viewer.viewport.setPaused(false);
      emitState();
      const loaded = isWorldManifestUrl(src)
        ? await loadWorldSource(viewer, src, opts, signal, onProgress)
        : { runtime: null, world: null, gltf: await loadGlbFromCache(src, { onProgress, signal }) };
      let disposed = false;
      let committed = false;
      const disposeLoaded = () => {
        if (disposed) return;
        disposed = true;
        if (committed || isCurrent()) resetHostState();
        stage.disposeModel(loaded.gltf.scene, Boolean(loaded.world));
        loaded.runtime?.dispose();
      };
      disposeUncommitted = disposeLoaded;
      if (!isCurrent()) return (releaseUncommitted(), null);
      const root = loaded.gltf.scene;
      const bounds = computeAssetBounds(root, domain);
      viewer.orbit.frameBounds(bounds, {
        domain,
        enableZoom: opts.enableZoom ?? initialOptions.enableZoom ?? false,
        enablePan: opts.enablePan ?? initialOptions.enablePan,
        cameraMode: opts.cameraMode,
        worldRoot: root,
        worldMeta: root.userData?.worldMeta,
      });
      const dims = viewer.orbit.resize();
      if (loaded.world) {
        onProgress?.(0.35);
        await loaded.world.streamAround(viewer.camera);
        if (!isCurrent()) return (releaseUncommitted(), null);
        activeWorld = loaded.world;
        lastStreamPos = viewer.camera.position.clone();
        loadedChunkCount = loaded.world.getLoadedChunks().length;
        onProgress?.(1);
      }
      stage.attachModel(
        root,
        domain,
        viewer.camera,
        bounds,
        domain === 'world' ? null : landingLook(loaded.gltf, domain),
        loaded.world,
      );
      stage.resize(dims.w, dims.h);
      viewer.viewport.setLocalClipping(domain === 'structure');
      if (domain === 'structure') section.attach(root, bounds);
      lod.attachModel(root, bounds);
      if (fallback) fallback.hidden = true;
      host.dataset.ready = 'true';
      if (status) status.textContent = siteCopy.dragModel || '';
      loading = false;
      pendingCameraMode = null;
      committed = true;
      viewer.commitContent({
        root,
        domain,
        bounds,
        addToScene: !loaded.world,
        framed: true,
        animations: loaded.gltf.animations,
        previewClip: opts.previewClip,
        dispose: disposeLoaded,
      });
      disposeUncommitted = null;
      emitState();
      return getState();
    } catch (err) {
      releaseUncommitted();
      if (!isCurrent()) return null;
      viewer.orbit.detachInput();
      loading = false;
      errorMsg = err?.message || 'Failed to load 3D asset';
      viewer.clearContent();
      resetHostState();
      viewer.viewport.setPaused(true);
      delete host.dataset.ready;
      if (fallback) fallback.hidden = false;
      if (status) status.textContent = siteCopy.viewerUnavailable || '';
      emitState();
      return null;
    }
  };

  document.addEventListener('fullscreenchange', emitState);
  const emitAfter =
    (fn) =>
    (...args) => {
      fn(...args);
      const before = stateEmitSeq;
      viewer.renderIfLive();
      if (stateEmitSeq === before) emitState();
    };
  const playClip = emitAfter((name) => viewer.playback.select(name, true));

  return {
    host,
    load,
    setWireframe: emitAfter(stage.setWireframe),
    setGrid: emitAfter(stage.setGrid),
    setAutoRotate: emitAfter((v) => viewer.orbit.setAutoRotate(v)),
    setBackdrop: emitAfter(stage.setBackdrop),
    setCameraPreset: emitAfter((p, i) => viewer.orbit.setPreset(p, i)),
    setCameraMode: emitAfter((m) => viewer.orbit.setMode(m)),
    setFlySpeed: emitAfter((m) => viewer.orbit.setSpeedMultiplier(m)),
    setView: emitAfter((a, i) => viewer.orbit.setAngle(a, i)),
    setPose: emitAfter((p, t) => viewer.orbit.setPose(p, t)),
    setLod: emitAfter(lod.setLod),
    setClip: playClip,
    playClip,
    setSection: (ratio) => section.set(ratio),
    setPlaying: emitAfter((v) => viewer.playback.setPlaying(v)),
    setSpeed: emitAfter((v) => viewer.playback.setSpeed(v)),
    seek: emitAfter((v) => viewer.playback.seek(v)),
    seekTime: emitAfter((v) => viewer.playback.seekTime(v)),
    replay: emitAfter((o) => viewer.playback.replay(o)),
    toggleFullscreen: async () => {
      if (document.fullscreenElement === host) await document.exitFullscreen?.();
      else if (host.requestFullscreen) await host.requestFullscreen();
      emitState();
    },
    get disposed() {
      return viewer.disposed;
    },
    get clips() {
      return viewer.playback.getState().clips;
    },
    getPose: () => viewer.getPose(),
    getExpressionVariantScales: () => viewer.playback.getExpressionVariantScales(),
    getState,
    stop: () => viewer.stop(),
    dispose: () => {
      if (viewer.disposed) return;
      document.removeEventListener('fullscreenchange', emitState);
      viewer.dispose();
      stage.dispose();
      const poster = host.querySelector('img');
      if (poster) poster.hidden = false;
      delete host.dataset.ready;
    },
  };
};

const mounts = createViewerMounts(createStudioController);
const thumbCtrl = createThumbnailController();
const sceneControllers = new WeakMap();

const mountScene = async (host, src, options = {}) => {
  if (!host) return null;
  let slot = sceneControllers.get(host);
  if (!slot || slot.controller.disposed) {
    slot = { controller: createStudioController(host, options), pending: null };
    sceneControllers.set(host, slot);
  }
  const { controller } = slot;
  const pending = controller.load(src, options);
  slot.pending = pending;
  let loaded = null;
  try {
    loaded = await pending;
    return loaded ? controller : null;
  } finally {
    if (slot.pending === pending) {
      slot.pending = null;
      if (!loaded) {
        sceneControllers.delete(host);
        controller.dispose();
      }
    }
  }
};

window.ashfoxViewer = {
  getExpressionVariantScales: () => mounts.active?.getExpressionVariantScales() ?? [],
  mount: mounts.mount,
  mountBackdrop: mountWorldBackdrop,
  mountScene,
  observeThumbnails: (root) => thumbCtrl.observe(root),
  renderThumbnail: (spec, opts) => thumbCtrl.render(spec, opts),
};
if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
  window.dispatchEvent(new CustomEvent('ashfox:viewer-ready'));
}
thumbCtrl.observe(document);
