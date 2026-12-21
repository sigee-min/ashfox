import * as THREE from 'three';
import {
  computeAssetBounds,
  createAssetViewer,
} from '../../packages/render-core/src/viewer/assetViewer.ts';
import { getViewportLifecycleStats } from '../../packages/render-core/src/viewer/viewportHost.ts';
import { createLodController } from '../../packages/render-core/src/lodController.ts';
import { loadGlbFromCache } from '../../packages/render-core/src/glbCache.ts';
import { shortcutOwner } from '../../apps/site/src/studio/state.js';
import {
  previewLabel as defaultPreviewLabel,
  previewAssetLabel as defaultPreviewAssetLabel,
} from '../../apps/site/src/messages/en.json';
import {
  assertValidChunkSpec,
  assertValidWorldHandle,
  createStudioStage,
  disposeWorldSessions,
  getWorldAcquisitionStats,
  landingLook,
  loadWorldRuntime,
  renderSceneWithLayers,
} from './viewer/scene.js';
import { mountWorldBackdrop } from './viewer/backdrop.js';
import { createSpectatorCameraController } from './viewer/spectatorCamera.js';
import { createThumbnailController } from './viewer/thumbs.js';

const nextFrame = () =>
  typeof requestAnimationFrame === 'function'
    ? new Promise((resolve) => requestAnimationFrame(resolve))
    : Promise.resolve();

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

const parkedControllers = new Set();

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
  let parkedWorldSpec = null;
  const externalLifecycle = Boolean(initialOptions.externalLifecycle);
  const isStudioHost = () => Boolean(host.closest?.('[data-studio-stage]'));
  const sectionPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), Infinity);
  let sectionBounds = null;
  let sectionTarget = 1;
  let sectionCurrent = 1;
  const applySection = () => {
    sectionPlane.constant =
      sectionBounds && sectionCurrent < 0.999
        ? sectionBounds.min.y + (sectionBounds.max.y - sectionBounds.min.y) * sectionCurrent
        : Infinity;
  };
  const attachSection = (model, box) => {
    sectionBounds = model && box ? box.clone() : null;
    sectionTarget = sectionCurrent = 1;
    applySection();
    if (!model) return;
    viewer.renderer.localClippingEnabled = true;
    model.traverse((obj) => {
      if (!obj.isMesh) return;
      for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
        if (mat) mat.clippingPlanes = [sectionPlane];
      }
    });
  };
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
      if (sectionCurrent !== sectionTarget) {
        sectionCurrent += (sectionTarget - sectionCurrent) * Math.min(1, animDelta * 4);
        if (Math.abs(sectionTarget - sectionCurrent) < 1e-3) sectionCurrent = sectionTarget;
        applySection();
      }
      if (activeWorld && (!lastStreamPos || lastStreamPos.distanceToSquared(cam.position) >= 16)) {
        const streamingWorld = activeWorld;
        lastStreamPos = (lastStreamPos ?? new THREE.Vector3()).copy(cam.position);
        void streamingWorld.streamAround(cam).then(() => {
          if (streamingWorld !== activeWorld || viewer.disposed) return;
          const next = streamingWorld.getLoadedChunks().length;
          if (next === loadedChunkCount) return;
          loadedChunkCount = next;
          lod.attachModel(
            streamingWorld.root,
            computeAssetBounds(streamingWorld.root, 'world'),
            cam,
            {
              renderer: viewer.renderer,
              quality: streamingWorld.root.userData?.worldMeta?.quality,
            },
          );
        });
      }
      stage.update(cam, animDelta);
      lodChanged = lod.update(cam, {
        renderer: viewer.renderer,
        quality: activeWorld?.root?.userData?.worldMeta?.quality,
      });
    },
    onVisibilityChange: (visible) => {
      if (viewer.disposed || isStudioHost() || externalLifecycle) return;
      if (!visible) {
        if (loading) {
          parkedWorldSpec = { src: currentSrc, opts: { ...lastLoadOpts } };
          viewer.stop();
          resetHostState();
          parkedControllers.add(host);
          loading = false;
          pendingCameraMode = null;
        } else if (activeWorld) {
          parkedWorldSpec = { src: currentSrc, opts: { ...lastLoadOpts } };
          resetHostState();
          parkedControllers.add(host);
          viewer.viewport.setPaused(true);
        } else if (stage?.park()) {
          parkedControllers.add(host);
        }
      } else {
        parkedControllers.delete(host);
        if (parkedWorldSpec && !loading) {
          const spec = parkedWorldSpec;
          parkedWorldSpec = null;
          void load(spec.src, spec.opts);
        } else if (stage?.restore(viewer.camera)) {
          viewer.renderIfLive();
        }
      }
    },
    renderScene: (scene, cam, renderer) => {
      if (!stage.render(cam)) renderSceneWithLayers(scene, cam, renderer);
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
      sectionCut: sectionCurrent,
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
      // Keep the render loop alive if an external listener throws.
    }
  };
  let lastLoadOpts = {};
  const resetHostState = () => {
    viewer.clearContent();
    activeWorld = lastStreamPos = null;
    loadedChunkCount = 0;
    lod.reset();
    attachSection(null);
    viewer.viewport.setLocalClipping(false);
    parkedControllers.delete(host);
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
    lastLoadOpts = { ...opts };
    parkedWorldSpec = null;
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
      resetHostState();
      viewer.viewport.setPixelRatio(
        Math.min(
          window.devicePixelRatio || 1,
          resolveMaxDpr(domain, opts.maxPixelRatio ?? initialOptions.maxPixelRatio),
        ),
      );
      if (opts.backdrop !== undefined) stage.setBackdrop(opts.backdrop);
      if (typeof opts.grid === 'boolean') stage.setGrid(opts.grid);
      if (typeof opts.wireframe === 'boolean') stage.setWireframe(opts.wireframe);
      if (typeof opts.autoRotate === 'boolean') viewer.orbit.setAutoRotate(opts.autoRotate);
      viewer.viewport.setPaused(false);
      emitState();
      const loaded = isWorldManifestUrl(src)
        ? await (async () => {
            onProgress?.(0.08);
            const { runtime, world } = await loadWorldRuntime({
              scene: viewer.scene,
              renderer: viewer.renderer,
              camera: viewer.camera,
              src,
              signal,
              structures: opts.structures,
            });
            assertValidWorldHandle(world, src);
            return {
              runtime,
              world,
              gltf: { scene: world.root, animations: [], userData: world.root.userData },
            };
          })()
        : { runtime: null, world: null, gltf: await loadGlbFromCache(src, { onProgress, signal }) };
      let disposed = false;
      let committed = false;
      disposeUncommitted = () => {
        if (disposed) return;
        disposed = true;
        if (committed || isCurrent()) resetHostState();
        stage.disposeModel(loaded.gltf.scene, Boolean(loaded.world));
        loaded.runtime?.dispose();
      };
      if (!isCurrent()) return (releaseUncommitted(), null);
      const isDiorama = Boolean(loaded.world && domain !== 'world');
      if (isDiorama) {
        const chunks = loaded.world.manifest?.chunks;
        if (!Array.isArray(chunks)) throw new Error(`World ${src} is missing manifest.chunks`);
        for (const c of chunks) assertValidChunkSpec(c, src);
        if (loaded.world.horizon) loaded.world.horizon.visible = false;
        if (loaded.world.canopy) loaded.world.canopy.visible = false;
        onProgress?.(0.35);
        for (let i = 0; i < chunks.length; i += 1) {
          if (!isCurrent()) return (releaseUncommitted(), null);
          const c = chunks[i];
          await loaded.world.loadChunk(c.cx, c.cz);
          if (!isCurrent()) return (releaseUncommitted(), null);
          onProgress?.(0.35 + ((i + 1) / Math.max(1, chunks.length)) * 0.55);
          await nextFrame();
        }
        if (!isCurrent()) return (releaseUncommitted(), null);
      }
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
      const spawn = isDiorama ? root.userData?.worldMeta?.cameraSpawn : null;
      if (spawn?.position && spawn?.target) {
        viewer.orbit.setPose(spawn.position, spawn.target);
      }
      if (loaded.world) {
        if (!isDiorama) {
          onProgress?.(0.35);
          await loaded.world.streamAround(viewer.camera);
          if (!isCurrent()) return (releaseUncommitted(), null);
        }
        activeWorld = loaded.world;
        lastStreamPos = viewer.camera.position.clone();
        loadedChunkCount = loaded.world.getLoadedChunks().length;
        onProgress?.(1);
        await nextFrame();
        if (!isCurrent()) return (releaseUncommitted(), null);
      }
      stage.attachModel(
        root,
        domain,
        viewer.camera,
        bounds,
        domain === 'world' ? null : landingLook(loaded.gltf, domain),
        loaded.world,
      );
      if (loaded.world) {
        await nextFrame();
        if (!isCurrent()) return (releaseUncommitted(), null);
      }
      stage.resize(dims.w, dims.h);
      viewer.viewport.setLocalClipping(domain === 'structure');
      if (domain === 'structure') attachSection(root, bounds);
      lod.attachModel(root, bounds, viewer.camera, {
        renderer: viewer.renderer,
        quality: root.userData?.worldMeta?.quality,
      });
      if (fallback) fallback.hidden = true;
      host.dataset.ready = 'true';
      if (status) status.textContent = siteCopy.dragModel || '';
      loading = false;
      pendingCameraMode = null;
      committed = true;
      const disposeLoaded = disposeUncommitted;
      disposeUncommitted = null;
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
      emitState();
      return getState();
    } catch (err) {
      releaseUncommitted();
      if (!isCurrent()) return null;
      viewer.orbit.detachInput();
      loading = false;
      errorMsg = err?.message || 'Failed to load 3D asset';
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
    setSection: (ratio) => (sectionTarget = ratio == null ? 1 : Math.min(1, Math.max(0, ratio))),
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
    release: () => {
      viewer.stop();
      parkedWorldSpec = null;
      resetHostState();
      loading = false;
      pendingCameraMode = null;
      delete host.dataset.ready;
    },
    dispose: () => {
      if (viewer.disposed) return;
      parkedControllers.delete(host);
      parkedWorldSpec = null;
      document.removeEventListener('fullscreenchange', emitState);
      stage.dispose();
      viewer.dispose();
      const poster = host.querySelector('img');
      if (poster) poster.hidden = false;
      delete host.dataset.ready;
    },
  };
};

// Single owner for the page's active Studio viewer; superseded mounts return null.
let activeMount = null;
let mountSeq = 0;
let releaseMountSignal = null;
const mount = async (host, src, options = {}) => {
  const { signal, ...loadOptions } = options;
  if (!host || signal?.aborted) return null;
  const mySeq = ++mountSeq;
  releaseMountSignal?.();
  releaseMountSignal = null;
  if (!activeMount || activeMount.disposed || activeMount.host !== host) {
    activeMount?.dispose();
    activeMount = createStudioController(host, loadOptions);
  }
  const instance = activeMount;
  if (signal) {
    const cancel = () => {
      if (mySeq !== mountSeq || activeMount !== instance) return;
      ++mountSeq;
      releaseMountSignal = null;
      instance.release();
    };
    signal.addEventListener('abort', cancel, { once: true });
    releaseMountSignal = () => signal.removeEventListener('abort', cancel);
  }
  const state = await instance.load(src, loadOptions);
  return mySeq === mountSeq && state && activeMount === instance ? instance : null;
};

const thumbCtrl = createThumbnailController();
const sceneControllers = new WeakMap();
const mountScene = async (host, src, options = {}) => {
  const { signal, ...loadOptions } = options;
  if (!host || signal?.aborted) return null;
  let slot = sceneControllers.get(host);
  if (!slot || slot.controller.disposed) {
    slot = {
      controller: createStudioController(host, {
        ...loadOptions,
        externalLifecycle: Boolean(signal),
      }),
      pending: null,
    };
    sceneControllers.set(host, slot);
  }
  const { controller } = slot;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    controller.release();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const pending = controller.load(src, loadOptions);
  slot.pending = pending;
  let loaded = null;
  try {
    loaded = await pending;
    return !aborted && loaded ? controller : null;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (slot.pending === pending) {
      slot.pending = null;
      if (aborted || !loaded) {
        sceneControllers.delete(host);
        controller.dispose();
      }
    }
  }
};

window.ashfoxViewer = {
  disposeWorldSessions,
  getExpressionVariantScales: () => activeMount?.getExpressionVariantScales() ?? [],
  getLifecycleStats: () => ({
    ...getViewportLifecycleStats(),
    worlds: getWorldAcquisitionStats(),
    parkedViews: parkedControllers.size,
    thumbs: thumbCtrl.getStats(),
  }),
  mount,
  mountBackdrop: mountWorldBackdrop,
  mountScene,
  observeThumbnails: (root) => thumbCtrl.observe(root),
  renderThumbnail: (spec, opts) => thumbCtrl.render(spec, opts),
};
if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
  window.dispatchEvent(new CustomEvent('ashfox:viewer-ready'));
}
thumbCtrl.observe(document);
