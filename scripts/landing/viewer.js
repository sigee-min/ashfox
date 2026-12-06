import * as THREE from 'three';
import { createStudioIbl } from './viewer/ibl.js';
import { createStudioStage } from './viewer/scene.js';
import { createStudioControls, createMotionController } from './viewer/controls.js';
import { createLodController } from './viewer/lod.js';
import { mountWorldBackdrop } from './viewer/backdrop.js';
import { createViewerMounts } from './viewer/mounts.js';
import { createSectionCut } from './viewer/section.js';
import { loadGlbFromCache } from './viewer/cache.js';
import { createThumbnailController } from './viewer/thumbs.js';
import { createViewportHost } from './viewer/viewportHost.js';
import { loadWorldFromManifestUrl } from '../../packages/render-core/src/worldLoader.ts';
import { mountWorldWater } from '../../packages/render-core/src/worldWater.ts';

const isWorldManifestUrl = (url) =>
  typeof url === 'string' && url.split('?')[0].endsWith('.world.json');

const siteCopy = (() => {
  try {
    return JSON.parse(document.body.dataset.siteCopy || '{}');
  } catch {
    return {};
  }
})();

const bindLegacyDomControls = (scope, motion, ctrl, clips, reducedQuery, onUpdate) => {
  if (!scope) return;
  const syncPressed = (name) => {
    for (const btn of scope.querySelectorAll('[data-model-motion]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.modelMotion === name));
    }
  };
  for (const btn of scope.querySelectorAll('[data-model-motion]')) {
    btn.disabled = false;
    btn.onclick = () => {
      syncPressed(motion.select(btn.dataset.modelMotion, true));
      onUpdate();
    };
  }
  for (const btn of scope.querySelectorAll('[data-model-view]')) {
    btn.disabled = false;
    btn.onclick = () => {
      ctrl.setAngle(btn.dataset.modelView);
      onUpdate();
    };
  }
  if (clips.length) {
    syncPressed(motion.getState().activeClip);
    if (reducedQuery.matches) motion.setPlaying(false);
  }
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
  let errorMsg = null;
  let contextLost = false;
  let disposed = false;
  let loadSeq = 0;
  let abortCtrl = null;
  let lastTimelineEmit = 0;
  let worldWater = null;
  let renderedFrames = 0;
  let ibl = null;
  let stage = null;
  let studioControls = null;
  const lod = createLodController();
  const motion = createMotionController(reducedQuery);
  let section = null;

  const drawScene = (cam, renderer) => {
    if (!stage.render(cam)) renderer.render(scene, cam);
    renderedFrames += 1;
    host.dataset.renderedFrames = String(renderedFrames);
    host.dataset.cameraAzimuth = `${cam.position.x.toFixed(4)},${cam.position.z.toFixed(4)}`;
    host.dataset.clipTime = Number(motion.getState().time || 0).toFixed(4);
    host.dataset.sectionCut = section.getCurrent().toFixed(3);
  };

  const vp = createViewportHost(host, {
    ariaLabel: siteCopy.previewLabel || 'Interactive 3D model',
    maxPixelRatio: initialOptions.maxPixelRatio,
    minIntervalMs: initialOptions.maxFps ? 1000 / initialOptions.maxFps : 0,
    canDraw: () => !contextLost && ready,
    onResize: () => {
      const next = studioControls.resize();
      stage.resize(next.w, next.h);
    },
    onFrame: (delta, renderer) => {
      const animDelta = Math.min(delta, 0.05);
      motion.update(animDelta);
      section.update(animDelta);
      studioControls.update(delta);
      const cam = studioControls.camera;
      if (worldWater) worldWater.update(animDelta, stage.getWaterEnv?.());
      currentModel?.userData?.updateFlora?.(animDelta);
      stage.update(cam, animDelta);
      if (lod.update(cam.position)) emitState();
      drawScene(cam, renderer);
      const mState = motion.getState();
      if (mState.playing && mState.duration > 0) {
        const now = performance.now();
        if (now - lastTimelineEmit >= 80) {
          lastTimelineEmit = now;
          emitState();
        }
      }
    },
    onContextLost: () => {
      contextLost = true;
      emitState();
    },
    onContextRestored: () => {
      contextLost = false;
      ibl.rebake();
      stage.rebakeAtmosphere();
      emitState();
    },
  });

  if (initialOptions.maxPixelRatio) {
    vp.setPixelRatio(Math.min(window.devicePixelRatio || 1, initialOptions.maxPixelRatio));
  }
  const renderer = vp.renderer;
  ibl = createStudioIbl(renderer, scene);
  stage = createStudioStage(scene, renderer, host);
  studioControls = createStudioControls(vp.canvas, host, reducedQuery, () => emitState());
  section = createSectionCut(renderer);

  const getState = () => ({
    src: currentSrc,
    domain: currentDomain,
    loading,
    ready,
    error: errorMsg,
    contextLost,
    fullscreen: document.fullscreenElement === host,
    ...motion.getState(),
    ...stage.getState(),
    ...studioControls.getState(),
    ...lod.getState(),
  });

  const emitState = () => {
    if (disposed || !onStateCb) return;
    try {
      onStateCb(getState());
    } catch {
      // Ignore external listener errors so the render loop stays alive.
    }
  };

  const clearCurrentModel = () => {
    worldWater?.dispose();
    worldWater = null;
    motion.dispose();
    lod.reset();
    section.attach(null);
    vp.setLocalClipping(false);
    if (!currentModel) return;
    scene.remove(currentModel);
    stage.disposeModel(currentModel);
    currentModel = null;
  };

  const load = async (src, opts = {}) => {
    if (disposed) return null;
    const seq = ++loadSeq;
    abortCtrl?.abort();
    abortCtrl = new AbortController();
    if (typeof opts.onState === 'function') onStateCb = opts.onState;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const domain = opts.domain || currentDomain || 'model';
    const status =
      opts.statusEl !== undefined ? opts.statusEl : document.querySelector('[data-model-status]');
    const fallback = host.querySelector('img');

    currentSrc = src;
    currentDomain = domain;
    if (opts.backdrop !== undefined) stage.setBackdrop(opts.backdrop);
    if (typeof opts.grid === 'boolean') stage.setGrid(opts.grid);
    if (typeof opts.wireframe === 'boolean') stage.setWireframe(opts.wireframe);
    if (typeof opts.autoRotate === 'boolean') studioControls.setAutoRotate(opts.autoRotate);
    loading = true;
    ready = false;
    errorMsg = null;
    renderedFrames = 0;
    vp.setPaused(false);
    delete host.dataset.ready;
    delete host.dataset.renderedFrames;
    delete host.dataset.cameraAzimuth;
    delete host.dataset.clipTime;
    delete host.dataset.sectionCut;
    emitState();

    try {
      const gltf = isWorldManifestUrl(src)
        ? await loadWorldFromManifestUrl(src, {
            onProgress,
            signal: abortCtrl.signal,
            structures: opts.structures,
            camera: studioControls.camera,
            renderer,
            loadGlb: loadGlbFromCache,
          })
        : await loadGlbFromCache(src, { onProgress, signal: abortCtrl.signal });
      if (disposed || seq !== loadSeq) return null;
      clearCurrentModel();
      currentModel = gltf.scene;
      scene.add(currentModel);

      const bounds = stage.attachModel(currentModel, domain);
      vp.setLocalClipping(domain === 'structure');
      if (domain === 'structure') section.attach(currentModel, bounds);
      worldWater = domain === 'world' ? mountWorldWater(currentModel) : null;
      studioControls.frameBounds(bounds, {
        domain,
        enableZoom: opts.enableZoom ?? initialOptions.enableZoom ?? false,
        enablePan: opts.enablePan ?? initialOptions.enablePan,
        cameraMode: opts.cameraMode,
      });
      studioControls.camera.layers.enable(1);
      lod.attachModel(currentModel, bounds);
      motion.attach(currentModel, gltf.animations);

      const dims = studioControls.resize();
      stage.resize(dims.w, dims.h);
      if (opts.controlsRoot !== null) {
        bindLegacyDomControls(
          opts.controlsRoot || document,
          motion,
          studioControls,
          gltf.animations,
          reducedQuery,
          emitState,
        );
      }

      if (fallback) fallback.hidden = true;
      host.dataset.ready = 'true';
      if (status) status.textContent = siteCopy.dragModel || '';
      loading = false;
      ready = true;
      emitState();
      vp.renderNow(0);
      return getState();
    } catch (err) {
      if (disposed || seq !== loadSeq) return null;
      loading = false;
      ready = false;
      errorMsg = err?.message || 'Failed to load 3D asset';
      if (fallback) fallback.hidden = false;
      if (status) status.textContent = siteCopy.modelFailed || '';
      emitState();
      return null;
    }
  };

  const onReducedChange = () => {
    studioControls.syncAutoRotate();
    emitState();
  };
  reducedQuery.addEventListener('change', onReducedChange);
  document.addEventListener('fullscreenchange', emitState);

  const emitAfter =
    (fn) =>
    (...args) => {
      fn(...args);
      if (!disposed && !contextLost && ready) vp.renderNow(0);
      emitState();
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
      ibl.dispose();
      const poster = host.querySelector('img');
      if (poster) poster.hidden = false;
      delete host.dataset.ready;
      delete host.dataset.renderedFrames;
      delete host.dataset.cameraAzimuth;
      delete host.dataset.clipTime;
      delete host.dataset.sectionCut;
    },
  };
};

const mounts = createViewerMounts(createStudioController);
const thumbCtrl = createThumbnailController();
const sceneControllers = new WeakMap();

const mountScene = async (host, src, options = {}) => {
  if (!host) return null;
  let controller = sceneControllers.get(host);
  if (!controller) {
    controller = createStudioController(host, options);
    sceneControllers.set(host, controller);
  }
  return (await controller.load(src, options)) ? controller : null;
};

window.ashfoxViewer = {
  getExpressionVariantScales: () => mounts.active?.getExpressionVariantScales() ?? [],
  mount: mounts.mount,
  mountBackdrop: mountWorldBackdrop,
  mountScene,
  observeThumbnails: (root) => thumbCtrl.observe(root),
  renderThumbnail: (spec, opts) => thumbCtrl.render(spec, opts),
};

thumbCtrl.observe(document);
