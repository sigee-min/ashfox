import * as THREE from 'three';
import { createStudioIbl, configureStudioRenderer } from './viewer/ibl.js';
import { createStudioStage } from './viewer/scene.js';
import { createStudioControls, createMotionController } from './viewer/controls.js';
import { createLodController } from './viewer/lod.js';
import { createViewerMounts } from './viewer/mounts.js';
import { loadGlbFromCache } from './viewer/cache.js';
import { isWorldManifestUrl, loadWorldFromManifestUrl } from './viewer/worldLoader.js';
import { mountWorldWater } from './viewer/worldWater.js';
import { createGameSession } from '../../showcase/demo/platform/session.js';
import * as gameRegistry from '../../showcase/demo/games/index.js';

const siteCopy = (() => {
  try {
    return JSON.parse(document.body.dataset.siteCopy || '{}');
  } catch {
    return {};
  }
})();

/**
 * Registry lookup by game id only. Several games may share one world, so there is no
 * world fallback: an unknown id resolves to null (the caller reports 'unknown-game').
 */
const findGameDef = (record) => gameRegistry.getGameDef?.(record?.id) ?? null;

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
  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  configureStudioRenderer(renderer);
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.setAttribute('aria-label', siteCopy.previewLabel || 'Interactive 3D model');
  for (const prev of host.querySelectorAll('canvas')) prev.remove();
  host.append(renderer.domElement);

  const scene = new THREE.Scene();
  const ibl = createStudioIbl(renderer, scene);
  const stage = createStudioStage(scene, renderer, host);
  const studioControls = createStudioControls(renderer, host, reducedQuery, () => emitState());
  const lod = createLodController();
  const motion = createMotionController(reducedQuery);
  const clock = new THREE.Clock();

  let currentModel = null;
  let currentSrc = '';
  let currentDomain = initialOptions.domain || 'model';
  let onStateCb = typeof initialOptions.onState === 'function' ? initialOptions.onState : null;
  let visible = true;
  let loading = false;
  let ready = false;
  let errorMsg = null;
  let contextLost = false;
  let disposed = false;
  let loadSeq = 0;
  let abortCtrl = null;
  let lastTimelineEmit = 0;
  let currentWorld = null;
  let worldWater = null;
  let waterStyle = initialOptions.waterStyle || 'realistic_stylized';
  let activeGame = null;
  let gameLoading = null;
  let gameError = null;
  let gameAbort = null;
  // Studio camera mode to restore once a game stops driving the view; null while the
  // studio camera is in charge.
  let gamePrevCameraMode = null;

  const activeCamera = () => activeGame?.camera || studioControls.camera;
  const draw = (cam) => {
    if (!stage.render(cam)) renderer.render(scene, cam);
  };
  const gameState = () => {
    if (activeGame) {
      const s = activeGame.getState();
      return { ...s, loading: false, error: null };
    }
    if (!gameLoading && !gameError) return null;
    return { id: gameLoading, loading: Boolean(gameLoading), error: gameError, state: null };
  };

  const getState = () => ({
    src: currentSrc,
    domain: currentDomain,
    loading,
    ready,
    error: errorMsg,
    contextLost,
    fullscreen: document.fullscreenElement === host,
    game: gameState(),
    ...motion.getState(),
    ...stage.getState(),
    ...studioControls.getState(),
    ...lod.getState(),
    waterStyle,
  });

  const emitState = () => {
    if (disposed || !onStateCb) return;
    try {
      onStateCb(getState());
    } catch {
      // Ignore external listener errors so the render loop stays alive.
    }
  };

  /** Marks the stage host so the studio hides its HUD and suspends its shortcuts. */
  const setGameFlag = (on) => {
    if (on) host.dataset.gameActive = 'true';
    else delete host.dataset.gameActive;
  };

  /**
   * The game owns the view and the keyboard: park the studio controls (orbit, disabled)
   * so neither the spectator nor orbit controls listen for keys, wheel or pointer lock.
   */
  const yieldStudioCamera = () => {
    if (gamePrevCameraMode === null) gamePrevCameraMode = studioControls.getState().cameraMode;
    studioControls.setMode('orbit');
    studioControls.controls.enabled = false;
    setGameFlag(true);
  };

  /** Hands the view back to the studio camera, continuing from the game's last frame. */
  const reclaimStudioCamera = (fromCamera) => {
    setGameFlag(false);
    if (gamePrevCameraMode === null) return;
    const mode = gamePrevCameraMode;
    const cam = studioControls.camera;
    if (fromCamera) {
      cam.position.copy(fromCamera.position);
      cam.quaternion.copy(fromCamera.quaternion);
    }
    gamePrevCameraMode = null;
    studioControls.controls.enabled = true;
    // Re-attaching re-derives orbit target / spectator yaw from the copied pose.
    studioControls.setMode('fly');
    if (mode === 'orbit') studioControls.setMode('orbit');
  };

  const stopGame = () => {
    gameAbort?.abort();
    gameAbort = null;
    gameLoading = null;
    gameError = null;
    if (!activeGame) {
      reclaimStudioCamera(null);
      return;
    }
    const session = activeGame;
    activeGame = null;
    reclaimStudioCamera(session.camera);
    session.dispose();
    stage.resetAtmosphere?.();
  };

  const langOf = () => ((document.documentElement.lang || 'en').startsWith('ko') ? 'ko' : 'en');

  /** Starts a playable game (catalog `world.games[]` record) on the loaded world. */
  const startGame = async (record) => {
    stopGame();
    const def = findGameDef(record);
    if (!def || !currentWorld || !currentModel) {
      // Error codes; the studio maps them to localized copy.
      gameError = def ? 'world-not-loaded' : 'unknown-game';
      emitState();
      return null;
    }
    const ctrl = new AbortController();
    gameAbort = ctrl;
    gameLoading = def.id;
    emitState();
    try {
      const session = await createGameSession({
        def,
        record,
        world: { root: currentModel, ...currentWorld },
        scene,
        renderer,
        host,
        atmosphere: stage.atmosphere,
        signal: ctrl.signal,
        lang: langOf(),
        reducedMotion: reducedQuery.matches,
        loadGlb: loadGlbFromCache,
        onQuit: () => {
          stopGame();
          emitState();
        },
        onChange: emitState,
      });
      if (ctrl.signal.aborted || disposed) {
        session.dispose();
        return null;
      }
      gameAbort = null;
      gameLoading = null;
      activeGame = session;
      yieldStudioCamera();
      const dims = studioControls.resize();
      session.resize(dims.w, dims.h);
      emitState();
      return gameState();
    } catch (err) {
      // Silent only when this start was itself cancelled; any other failure clears loading.
      if (ctrl.signal.aborted) return null;
      console.warn('[game] failed to start', err);
      gameAbort = null;
      gameLoading = null;
      gameError = 'start-failed';
      emitState();
      return null;
    }
  };

  const clearCurrentModel = () => {
    stopGame();
    worldWater?.dispose();
    worldWater = null;
    currentWorld = null;
    motion.dispose();
    lod.reset();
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
    if (typeof opts.waterStyle === 'string') {
      waterStyle = opts.waterStyle === 'voxel_block' ? 'voxel_block' : 'realistic_stylized';
    }
    if (typeof opts.autoRotate === 'boolean') studioControls.setAutoRotate(opts.autoRotate);
    loading = true;
    ready = false;
    errorMsg = null;
    delete host.dataset.ready;
    emitState();

    try {
      const gltf = isWorldManifestUrl(src)
        ? await loadWorldFromManifestUrl(src, {
            onProgress,
            signal: abortCtrl.signal,
            structures: opts.structures,
          })
        : await loadGlbFromCache(src, { onProgress, signal: abortCtrl.signal });
      if (disposed || seq !== loadSeq) return null;
      clearCurrentModel();
      currentModel = gltf.scene;
      currentWorld = gltf.manifest
        ? { manifest: gltf.manifest, heightBins: gltf.heightBins }
        : null;
      scene.add(currentModel);

      const bounds = stage.attachModel(currentModel, domain);
      worldWater = domain === 'world' ? mountWorldWater(currentModel, waterStyle) : null;
      studioControls.frameBounds(bounds, {
        domain,
        enableZoom: opts.enableZoom ?? initialOptions.enableZoom ?? false,
        enablePan: opts.enablePan ?? initialOptions.enablePan,
        cameraMode: opts.cameraMode,
      });
      lod.attachModel(currentModel, bounds);
      motion.attach(currentModel, gltf.animations);

      const dims = studioControls.resize();
      renderer.setSize(dims.w, dims.h);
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
      draw(activeCamera());
      return getState();
    } catch (err) {
      // Silent only when this load was superseded or disposed (its own signal aborted).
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

  const resizeObs = new ResizeObserver(() => {
    const next = studioControls.resize();
    renderer.setSize(next.w, next.h);
    stage.resize(next.w, next.h);
    activeGame?.resize(next.w, next.h);
  });
  resizeObs.observe(host);
  const visObs = new IntersectionObserver((entries) => {
    visible = entries[0]?.isIntersecting ?? true;
  });
  visObs.observe(host);

  const cleanups = [() => resizeObs.disconnect(), () => visObs.disconnect()];
  const listen = (target, type, fn) => {
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener(type, fn));
  };
  listen(reducedQuery, 'change', () => {
    studioControls.syncAutoRotate();
    emitState();
  });
  listen(document, 'fullscreenchange', emitState);
  listen(renderer.domElement, 'webglcontextlost', (e) => {
    e.preventDefault();
    contextLost = true;
    emitState();
  });
  listen(renderer.domElement, 'webglcontextrestored', () => {
    contextLost = false;
    ibl.rebake();
    stage.rebakeAtmosphere();
    emitState();
  });

  renderer.setAnimationLoop(() => {
    if (disposed || contextLost || !visible || document.hidden) return;
    const frameDelta = Math.min(clock.getDelta(), 0.1);
    const delta = Math.min(frameDelta, 0.05);
    motion.update(delta);
    if (!activeGame) studioControls.update(delta);
    const gameTicked = activeGame ? activeGame.update(frameDelta) : false;
    const cam = activeCamera();
    if (worldWater) worldWater.update(delta, stage.getWaterEnv?.());
    stage.update(cam, delta);
    if (lod.update(cam.position)) emitState();
    draw(cam);

    const mState = motion.getState();
    if ((mState.playing && mState.duration > 0) || gameTicked) {
      const now = performance.now();
      if (now - lastTimelineEmit >= 80) {
        lastTimelineEmit = now;
        emitState();
      }
    }
  });

  const emitAfter =
    (fn) =>
    (...args) => {
      fn(...args);
      if (!disposed && !contextLost && ready) {
        draw(activeCamera());
      }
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
    setWaterStyle: emitAfter((style) => {
      waterStyle = style === 'voxel_block' ? 'voxel_block' : 'realistic_stylized';
      worldWater?.setStyle(waterStyle);
    }),
    setClip: emitAfter((name) => motion.select(name, true)),
    playClip: emitAfter((name) => motion.select(name, true)),
    setPlaying: emitAfter(motion.setPlaying),
    setSpeed: emitAfter(motion.setSpeed),
    seek: emitAfter(motion.seek),
    replay: emitAfter(motion.replay),
    startGame,
    stopGame: emitAfter(stopGame),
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
    dispose: () => {
      if (disposed) return;
      disposed = true;
      ++loadSeq;
      abortCtrl?.abort();
      renderer.setAnimationLoop(null);
      for (const fn of cleanups) fn();
      clearCurrentModel();
      stage.dispose();
      studioControls.dispose();
      ibl.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      delete host.dataset.ready;
    },
  };
};

const mounts = createViewerMounts(createStudioController);

window.ashfoxViewer = {
  getExpressionVariantScales: () => mounts.active?.getExpressionVariantScales() ?? [],
  mount: mounts.mount,
};

const initialHost = document.querySelector('[data-live-model]');
if (initialHost?.dataset.modelSrc) {
  void window.ashfoxViewer.mount(initialHost, initialHost.dataset.modelSrc);
}
