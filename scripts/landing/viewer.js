import {
  createAssetViewer,
  disposeWorldSessions,
  getWorldAcquisitionStats,
  getViewportLifecycleStats,
  loadPreview,
} from '@ashfox/render-core';
import { shortcutOwner } from '../../apps/site/src/studio/state.js';
import {
  previewLabel as defaultPreviewLabel,
  previewAssetLabel as defaultPreviewAssetLabel,
} from '../../apps/site/src/messages/en.json';
import { createStudioStage } from './viewer/scene.js';
import { mountBackdrop } from './viewer/backdrop.js';
import { createSpectatorCameraController } from './viewer/spectatorCamera.js';
import { createThumbnailController } from './viewer/thumbs.js';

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
  let stage = null;
  let parkedSpec = null;
  const externalLifecycle = Boolean(initialOptions.externalLifecycle);
  const isStudioHost = () => Boolean(host.closest?.('[data-studio-stage]'));

  const viewer = createAssetViewer(host, {
    ariaLabel: previewAriaLabel(host),
    createFlyController: createSpectatorCameraController,
    canHandleKey: (event, mode) =>
      ownsStudioInput(host, event) && shortcutOwner(event, mode) === 'camera',
    onVisibilityChange: (visible) => {
      if (viewer.disposed || isStudioHost() || externalLifecycle) return;
      if (!visible) {
        if (loading || viewer.getState().ready) {
          parkedSpec = { src: currentSrc, opts: lastLoadOpts };
          viewer.stop();
          resetHostState();
          parkedControllers.add(host);
          loading = false;
          pendingCameraMode = null;
        }
      } else {
        parkedControllers.delete(host);
        if (parkedSpec && !loading) {
          const spec = parkedSpec;
          parkedSpec = null;
          void load(spec.src, spec.opts);
        }
      }
    },
    onAfterRender: ({ wasPlaying, playback, lodChanged }) => {
      if (
        lodChanged ||
        (wasPlaying && !playback.playing) ||
        (playback.playing && playback.duration > 0 && performance.now() - lastTimelineEmit >= 80)
      ) {
        emitState();
      }
    },
    onStateChange: () => emitState(),
  });

  try {
    stage = createStudioStage(viewer, host);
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
      ...stage.getState(),
      ...core,
      ...(core.ready
        ? {}
        : { cameraMode: pendingCameraMode || core.cameraMode, pointerLocked: false }),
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
    stage.clear();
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
    parkedSpec = null;
    loading = true;
    errorMsg = null;
    delete host.dataset.ready;
    try {
      viewer.viewport.setAriaLabel(previewAriaLabel(host));
      pendingCameraMode = opts.cameraMode || (domain === 'world' ? 'fly' : 'orbit');
      resetHostState();
      if (opts.backdrop !== undefined) stage.setBackdrop(opts.backdrop);
      if (typeof opts.grid === 'boolean') stage.setGrid(opts.grid);
      if (typeof opts.wireframe === 'boolean') stage.setWireframe(opts.wireframe);
      if (typeof opts.autoRotate === 'boolean') viewer.orbit.setAutoRotate(opts.autoRotate);
      viewer.viewport.setPaused(false);
      emitState();
      const spec = await loadPreview(
        viewer,
        src,
        domain,
        ASHFOX_PREVIEW_LOOKS,
        signal,
        {
          domain,
          enableZoom: opts.enableZoom ?? initialOptions.enableZoom ?? false,
          enablePan: opts.enablePan ?? initialOptions.enablePan,
          cameraMode: opts.cameraMode,
        },
        onProgress,
      );
      if (!isCurrent()) {
        spec.dispose();
        return null;
      }
      viewer.commitContent({ ...spec, previewClip: opts.previewClip });
      stage.attachModel(spec.root, spec.bounds);
      if (fallback) fallback.hidden = true;
      host.dataset.ready = 'true';
      if (status) status.textContent = siteCopy.dragModel || '';
      loading = false;
      pendingCameraMode = null;
      emitState();
      return getState();
    } catch (err) {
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
    setLod: emitAfter(viewer.setLod),
    setClip: playClip,
    playClip,
    setStorey: viewer.setStorey,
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
    getState,
    stop: () => viewer.stop(),
    release: () => {
      viewer.stop();
      parkedSpec = null;
      resetHostState();
      loading = false;
      pendingCameraMode = null;
      delete host.dataset.ready;
    },
    dispose: () => {
      if (viewer.disposed) return;
      parkedControllers.delete(host);
      parkedSpec = null;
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
  getLifecycleStats: () => ({
    ...getViewportLifecycleStats(),
    worlds: getWorldAcquisitionStats(),
    parkedViews: parkedControllers.size,
    thumbs: thumbCtrl.getStats(),
  }),
  mount,
  mountBackdrop,
  mountScene,
  renderThumbnail: (spec, opts) => thumbCtrl.render(spec, opts),
};
if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
  window.dispatchEvent(new CustomEvent('ashfox:viewer-ready'));
}
