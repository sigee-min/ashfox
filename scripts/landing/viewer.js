import * as THREE from 'three';
import { landingLook } from './viewer/ibl.js';
import { createStudioStage } from './viewer/scene.js';
import { createStudioControls, createMotionController } from './viewer/controls.js';
import { createLodController } from '../../packages/render-core/src/lodController.ts';
import { mountWorldBackdrop } from './viewer/backdrop.js';
import { createViewerMounts } from './viewer/mounts.js';
import { createSectionCut } from './viewer/section.js';
import { loadGlbFromCache } from '../../packages/render-core/src/glbCache.ts';
import { createThumbnailController } from './viewer/thumbs.js';
import { createViewportHost } from './viewer/viewportHost.js';
import { createAshfoxRuntime } from '../../packages/library/sdk/three/adapters/v185/index.ts';
import {
  previewLabel as defaultPreviewLabel,
  previewAssetLabel as defaultPreviewAssetLabel,
} from '../../apps/site/src/messages/en.json';

const isWorldManifestUrl = (url) =>
  typeof url === 'string' && url.split('?')[0].endsWith('.world.json');

const siteCopy = (() => {
  try {
    return JSON.parse(document.body.dataset.siteCopy || '{}');
  } catch {
    return {};
  }
})();

// Both pages already render the localized asset title: the landing figure caption and
// the Studio inspector heading (updated synchronously before the awaited viewer mount).
const previewAriaLabel = (host) => {
  const titleEl =
    host.closest('[data-scene]')?.querySelector('figcaption strong') ??
    host.closest('[data-studio-stage]')?.querySelector('[data-inspector-title]');
  const title = titleEl?.textContent?.trim();
  return title
    ? (siteCopy.previewAssetLabel || defaultPreviewAssetLabel).replace('{title}', () => title)
    : siteCopy.previewLabel || defaultPreviewLabel;
};

const createStudioController = (host, initialOptions = {}) => {
  const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
  const scene = new THREE.Scene();

  let currentModel = null;
  let currentSrc = '';
  let currentDomain = initialOptions.domain || 'model';
  let onStateCb = typeof initialOptions.onState === 'function' ? initialOptions.onState : null;
  let loading = false;
  let ready = false;
  let pendingCameraMode = null;
  let errorMsg = null;
  let contextLost = false;
  let disposed = false;
  let loadSeq = 0;
  let abortCtrl = null;
  let lastTimelineEmit = 0;
  let stateEmitSeq = 0;
  let worldRuntime = null;
  let activeWorld = null;
  let lastStreamPos = null;
  let loadedChunkCount = 0;
  let renderedFrames = 0;
  let stage = null;
  let studioControls = null;
  const lod = createLodController();
  const motion = createMotionController(reducedQuery);
  let section = null;

  const drawScene = (cam, renderer) => {
    if (!stage.render(cam)) {
      cam.layers.enable(2);
      renderer.render(scene, cam);
      cam.layers.disable(2);
    }
    renderedFrames += 1;
  };

  const resolveMaxDpr = (domain, explicitMax) => {
    if (typeof explicitMax === 'number' && Number.isFinite(explicitMax) && explicitMax > 0) {
      return explicitMax;
    }
    return domain === 'world' ? 1.5 : 2;
  };

  const vp = createViewportHost(host, {
    ariaLabel: previewAriaLabel(host),
    maxPixelRatio: resolveMaxDpr(currentDomain, initialOptions.maxPixelRatio),
    minIntervalMs: initialOptions.maxFps ? 1000 / initialOptions.maxFps : 0,
    canDraw: () => !contextLost && ready,
    onResize: () => {
      const next = studioControls.resize();
      stage.resize(next.w, next.h);
    },
    onFrame: (delta, renderer) => {
      const animDelta = Math.min(delta, 0.05);
      const wasPlaying = motion.getState().playing;
      motion.update(animDelta);
      section.update(animDelta);
      studioControls.update(delta);
      const cam = studioControls.camera;
      if (activeWorld) {
        if (!lastStreamPos || lastStreamPos.distanceToSquared(cam.position) >= 16) {
          lastStreamPos = (lastStreamPos ?? new THREE.Vector3()).copy(cam.position);
          void activeWorld.streamAround(cam).then(() => {
            if (!activeWorld || disposed) return;
            const nextCount = activeWorld.getLoadedChunks().length;
            if (nextCount !== loadedChunkCount) {
              loadedChunkCount = nextCount;
              lod.attachModel(activeWorld.root, stage.computeBounds(activeWorld.root, 'world'));
            }
          });
        }
      }
      stage.update(cam, animDelta);
      const lodChanged = lod.update(cam.position);
      drawScene(cam, renderer);
      const mState = motion.getState();
      if (lodChanged || (wasPlaying && !mState.playing)) {
        emitState();
      } else if (
        mState.playing &&
        mState.duration > 0 &&
        performance.now() - lastTimelineEmit >= 80
      ) {
        emitState();
      }
    },
    onContextLost: () => {
      contextLost = true;
      emitState();
    },
    onContextRestored: () => {
      contextLost = false;
      stage.rebakeAtmosphere();
      emitState();
    },
  });

  const renderer = vp.renderer;
  try {
    stage = createStudioStage(scene, renderer, host);
    studioControls = createStudioControls(host, host, reducedQuery, () => emitState());
    section = createSectionCut(renderer);
  } catch (error) {
    vp.dispose();
    studioControls?.dispose();
    stage?.dispose();
    throw error;
  }

  const getState = () => {
    const controlsState = studioControls.getState();
    return {
      src: currentSrc,
      domain: currentDomain,
      loading,
      ready,
      error: errorMsg,
      contextLost,
      fullscreen: document.fullscreenElement === host,
      renderedFrames,
      sectionCut: section.getCurrent(),
      ...motion.getState(),
      ...stage.getState(),
      ...controlsState,
      ...(ready
        ? {}
        : {
            cameraMode: pendingCameraMode || controlsState.cameraMode,
            pointerLocked: false,
          }),
      ...lod.getState(),
    };
  };

  const emitState = () => {
    if (disposed || !onStateCb) return;
    stateEmitSeq += 1;
    lastTimelineEmit = performance.now();
    try {
      onStateCb(getState());
    } catch {
      // Ignore external listener errors so the render loop stays alive.
    }
  };

  const clearCurrentModel = () => {
    const ownedWorld = activeWorld;
    activeWorld = null;
    lastStreamPos = null;
    loadedChunkCount = 0;
    motion.dispose();
    lod.reset();
    section.attach(null);
    vp.setLocalClipping(false);
    if (currentModel) {
      if (!ownedWorld) scene.remove(currentModel);
      stage.disposeModel(currentModel);
      currentModel = null;
    }
    worldRuntime?.dispose();
    worldRuntime = null;
  };

  const load = async (src, opts = {}) => {
    if (disposed) return null;
    const seq = ++loadSeq;
    abortCtrl?.abort();
    abortCtrl = new AbortController();
    studioControls.detachInput();
    if (typeof opts.onState === 'function') onStateCb = opts.onState;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const domain = opts.domain || currentDomain || 'model';
    const status =
      opts.statusEl !== undefined ? opts.statusEl : document.querySelector('[data-model-status]');
    const fallback = host.querySelector('img');

    currentSrc = src;
    currentDomain = domain;
    loading = true;
    ready = false;
    errorMsg = null;
    renderedFrames = 0;
    delete host.dataset.ready;

    try {
      vp.setAriaLabel(previewAriaLabel(host));
      pendingCameraMode = opts.cameraMode || (domain === 'world' ? 'fly' : 'orbit');
      clearCurrentModel();
      vp.setPixelRatio(
        Math.min(
          window.devicePixelRatio || 1,
          resolveMaxDpr(domain, opts.maxPixelRatio ?? initialOptions.maxPixelRatio),
        ),
      );
      if (opts.backdrop !== undefined) stage.setBackdrop(opts.backdrop);
      if (typeof opts.grid === 'boolean') stage.setGrid(opts.grid);
      if (typeof opts.wireframe === 'boolean') stage.setWireframe(opts.wireframe);
      if (typeof opts.autoRotate === 'boolean') studioControls.setAutoRotate(opts.autoRotate);
      vp.setPaused(false);
      emitState();
      let gltf = null;
      let loadedRuntime = null;
      let loadedWorld = null;
      if (isWorldManifestUrl(src)) {
        onProgress?.(0.08);
        loadedRuntime = createAshfoxRuntime({
          scene,
          renderer,
          quality: 'balanced',
          loader: { loadAsync: (url) => loadGlbFromCache(url, { signal: abortCtrl.signal }) },
          fetchFn: fetch,
        });
        try {
          loadedWorld = await loadedRuntime.loadWorld(src, {
            signal: abortCtrl.signal,
            structures: opts.structures,
            enableAtmosphere: false,
            enablePost: true,
            streamSidecars: true,
          });
        } catch (err) {
          loadedRuntime.dispose();
          throw err;
        }
        if (disposed || seq !== loadSeq) {
          loadedRuntime.dispose();
          return null;
        }
        gltf = { scene: loadedWorld.root, animations: [] };
      } else {
        gltf = await loadGlbFromCache(src, { onProgress, signal: abortCtrl.signal });
        if (disposed || seq !== loadSeq) {
          stage.disposeModel(gltf.scene);
          return null;
        }
      }
      clearCurrentModel();
      worldRuntime = loadedRuntime;
      activeWorld = loadedWorld;
      currentModel = gltf.scene;
      if (!loadedWorld) scene.add(currentModel);

      const bounds = stage.computeBounds(currentModel, domain);
      studioControls.frameBounds(bounds, {
        domain,
        enableZoom: opts.enableZoom ?? initialOptions.enableZoom ?? false,
        enablePan: opts.enablePan ?? initialOptions.enablePan,
        cameraMode: opts.cameraMode,
        worldRoot: currentModel,
        worldMeta: currentModel.userData?.worldMeta,
      });
      const dims = studioControls.resize();
      if (loadedWorld) {
        onProgress?.(0.35);
        await loadedWorld.streamAround(studioControls.camera);
        if (disposed || seq !== loadSeq) {
          clearCurrentModel();
          return null;
        }
        lastStreamPos = studioControls.camera.position.clone();
        loadedChunkCount = loadedWorld.getLoadedChunks().length;
        onProgress?.(1);
      }
      stage.attachModel(
        currentModel,
        domain,
        studioControls.camera,
        bounds,
        domain === 'world' ? null : landingLook(gltf, domain),
        loadedWorld,
      );
      stage.resize(dims.w, dims.h);
      vp.setLocalClipping(domain === 'structure');
      if (domain === 'structure') section.attach(currentModel, bounds);
      lod.attachModel(currentModel, bounds);
      motion.attach(currentModel, gltf.animations, opts.previewClip);

      if (fallback) fallback.hidden = true;
      host.dataset.ready = 'true';
      if (status) status.textContent = siteCopy.dragModel || '';
      loading = false;
      ready = true;
      pendingCameraMode = null;
      studioControls.attachInput();
      emitState();
      vp.renderNow(0);
      return getState();
    } catch (err) {
      if (disposed || seq !== loadSeq) return null;
      studioControls.detachInput();
      loading = false;
      ready = false;
      errorMsg = err?.message || 'Failed to load 3D asset';
      clearCurrentModel();
      vp.setPaused(true);
      delete host.dataset.ready;
      if (fallback) fallback.hidden = false;
      if (status) status.textContent = siteCopy.viewerUnavailable || '';
      emitState();
      return null;
    }
  };

  const onReducedChange = () => {
    studioControls.syncAutoRotate();
    motion.syncReducedMotion();
    emitState();
  };
  reducedQuery.addEventListener('change', onReducedChange);
  document.addEventListener('fullscreenchange', emitState);

  const emitAfter =
    (fn) =>
    (...args) => {
      fn(...args);
      const before = stateEmitSeq;
      if (!disposed && !contextLost && ready) vp.renderNow(0);
      if (stateEmitSeq === before) emitState();
    };

  return {
    host,
    load,
    setWireframe: emitAfter(stage.setWireframe),
    setGrid: emitAfter(stage.setGrid),
    setAutoRotate: emitAfter(studioControls.setAutoRotate),
    setBackdrop: emitAfter(stage.setBackdrop),
    setCameraPreset: emitAfter(studioControls.setPreset),
    setCameraMode: emitAfter(studioControls.setMode),
    setFlySpeed: emitAfter(studioControls.setSpeedMultiplier),
    setView: emitAfter(studioControls.setAngle),
    setLod: emitAfter(lod.setLod),
    setClip: emitAfter((name) => motion.select(name, true)),
    setSection: (ratio) => section.set(ratio),
    playClip: emitAfter((name) => motion.select(name, true)),
    setPlaying: emitAfter(motion.setPlaying),
    setSpeed: emitAfter(motion.setSpeed),
    seek: emitAfter(motion.seek),
    replay: emitAfter(motion.replay),
    toggleFullscreen: async () => {
      if (document.fullscreenElement === host) await document.exitFullscreen?.();
      else if (host.requestFullscreen) await host.requestFullscreen();
      emitState();
    },
    get clips() {
      return motion.getState().clips;
    },
    getExpressionVariantScales: () => motion.getExpressionVariantScales(),
    getState,
    stop: () => {
      if (disposed) return;
      ++loadSeq;
      abortCtrl?.abort();
      studioControls.detachInput();
      motion.setPlaying(false);
      vp.setPaused(true);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      ++loadSeq;
      abortCtrl?.abort();
      reducedQuery.removeEventListener('change', onReducedChange);
      document.removeEventListener('fullscreenchange', emitState);
      vp.dispose();
      clearCurrentModel();
      stage.dispose();
      studioControls.dispose();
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
  if (!slot) {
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
    // A failed scene no longer owns a viewport; a newer load may still own this controller.
    if (slot.pending === pending) {
      slot.pending = null;
      if (!loaded) {
        sceneControllers.delete(host);
        controller.dispose();
      }
    }
  }
};

const viewerApi = {
  getExpressionVariantScales: () => mounts.active?.getExpressionVariantScales() ?? [],
  mount: mounts.mount,
  mountBackdrop: mountWorldBackdrop,
  mountScene,
  observeThumbnails: (root) => thumbCtrl.observe(root),
  renderThumbnail: (spec, opts) => thumbCtrl.render(spec, opts),
};
window.ashfoxViewer = viewerApi;
if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
  window.dispatchEvent(new CustomEvent('ashfox:viewer-ready'));
}

thumbCtrl.observe(document);
