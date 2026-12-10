import { rebuildMotionClips } from './hud.js';

const createPendingIntent = () => ({
  clip: undefined,
  playing: undefined,
  cameraMode: undefined,
  cameraPreset: undefined,
  lod: undefined,
  seek: undefined,
  replay: false,
});

const getReadyController = (state) => (state.ready ? state.controller : null);

const setStageLoading = (els, visible, progress = 0) => {
  if (els.loadingEl) els.loadingEl.hidden = !visible;
  if (els.progressBarEl) {
    els.progressBarEl.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  }
};

const applyPendingIntent = (controller, intent) => {
  if (!intent) return;
  if (intent.cameraMode) controller.setCameraMode?.(intent.cameraMode);
  if (intent.cameraPreset) controller.setCameraPreset?.(intent.cameraPreset);
  if (intent.lod) controller.setLod?.(intent.lod);
  if (intent.clip) controller.setClip?.(intent.clip);
  if (intent.replay) controller.replay?.();
  if (typeof intent.playing === 'boolean') controller.setPlaying?.(intent.playing);
  if (typeof intent.seek === 'number') controller.seek?.(intent.seek);
};

const applyMountedOptions = (ctx, controller, intent) => {
  const { els, hud, syncHud, getActiveEntry, commands } = ctx;
  controller.setWireframe?.(hud.wireframe);
  controller.setGrid?.(hud.grid);
  controller.setAutoRotate?.(hud.autoRotate);
  controller.setBackdrop?.(hud.backdrop);
  controller.setSpeed?.(hud.speed);
  applyPendingIntent(controller, intent);
  const nextState = controller.getState?.();
  if (
    Array.isArray(nextState?.clips) &&
    nextState.clips.length &&
    !els.motionClipsEl?.children.length
  ) {
    rebuildMotionClips(els, nextState.clips, hud, getActiveEntry(), commands.selectClip);
  }
  if (nextState) syncHud(nextState);
};

const createViewCommands = (ctx) => {
  const { els, state, hud, syncHud } = ctx;
  return {
    setWireframe: (next) => {
      hud.wireframe = Boolean(next);
      getReadyController(state)?.setWireframe?.(hud.wireframe);
      syncHud();
    },
    setGrid: (next) => {
      hud.grid = Boolean(next);
      getReadyController(state)?.setGrid?.(hud.grid);
      syncHud();
    },
    setAutoRotate: (next) => {
      hud.autoRotate = Boolean(next);
      getReadyController(state)?.setAutoRotate?.(hud.autoRotate);
      syncHud();
    },
    setBackdrop: (backdrop) => {
      hud.backdrop = backdrop;
      getReadyController(state)?.setBackdrop?.(hud.backdrop);
      syncHud();
    },
    setCameraMode: (mode) => {
      hud.cameraMode = mode === 'fly' ? 'fly' : 'orbit';
      const controller = getReadyController(state);
      if (controller) {
        controller.setCameraMode?.(hud.cameraMode);
        syncHud(controller.getState?.() || {});
        return;
      }
      if (ctx.pendingIntent) {
        ctx.pendingIntent.cameraMode = hud.cameraMode;
        ctx.pendingIntent.cameraPreset = undefined;
      }
      syncHud();
    },
    setCameraPreset: (preset) => {
      const controller = getReadyController(state);
      if (controller) {
        controller.setCameraPreset?.(preset);
        syncHud(controller.getState?.() || {});
        return;
      }
      if (ctx.pendingIntent) {
        ctx.pendingIntent.cameraPreset = preset;
        if (preset !== 'reset' && hud.cameraMode === 'fly') {
          hud.cameraMode = 'orbit';
          ctx.pendingIntent.cameraMode = 'orbit';
        }
      }
      syncHud();
    },
    setLod: (lod) => {
      hud.activeLod = lod;
      const controller = getReadyController(state);
      if (controller) {
        controller.setLod?.(hud.activeLod);
        syncHud(controller.getState?.() || {});
        return;
      }
      if (ctx.pendingIntent) ctx.pendingIntent.lod = hud.activeLod;
      syncHud();
    },
    toggleFullscreen: () => {
      const controller = getReadyController(state);
      if (typeof controller?.toggleFullscreen === 'function') {
        controller.toggleFullscreen();
        return;
      }
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void els.stage3d?.requestFullscreen?.().catch(() => {});
    },
  };
};

const createMotionCommands = (ctx) => {
  const { state, hud, syncHud } = ctx;
  return {
    selectClip: (clip) => {
      hud.activeClip = clip;
      hud.playing = true;
      const controller = getReadyController(state);
      if (controller) {
        controller.setClip?.(clip);
        syncHud(controller.getState?.() || {});
        return;
      }
      if (ctx.pendingIntent) {
        ctx.pendingIntent.clip = clip;
        ctx.pendingIntent.playing = true;
        ctx.pendingIntent.replay = false;
        ctx.pendingIntent.seek = undefined;
      }
      syncHud();
    },
    setPlaying: (playing) => {
      hud.playing = Boolean(playing);
      const controller = getReadyController(state);
      if (controller) {
        controller.setPlaying?.(hud.playing);
        syncHud();
        return;
      }
      if (ctx.pendingIntent) {
        ctx.pendingIntent.playing = hud.playing;
        if (!hud.playing) ctx.pendingIntent.replay = false;
      }
      syncHud();
    },
    setSpeed: (speed) => {
      hud.speed = Number(speed);
      getReadyController(state)?.setSpeed?.(hud.speed);
      syncHud();
    },
    seek: (norm01) => {
      const controller = getReadyController(state);
      if (controller) {
        controller.seek?.(norm01);
        return;
      }
      if (ctx.pendingIntent) ctx.pendingIntent.seek = norm01;
    },
    replay: () => {
      hud.playing = true;
      const controller = getReadyController(state);
      if (controller) {
        controller.replay?.();
        syncHud();
        return;
      }
      if (ctx.pendingIntent) {
        ctx.pendingIntent.replay = true;
        ctx.pendingIntent.playing = true;
        ctx.pendingIntent.seek = undefined;
      }
      syncHud();
    },
  };
};

const prepareStage3dEntry = (ctx, entry) => {
  const { els, state, hud, syncHud, getActiveEntry, commands } = ctx;
  if (!els.stage3d || !els.host3d) return 0;
  els.stage3d.hidden = false;
  const seq = ++state.loadSeq;
  state.controller = null;
  state.ready = false;
  ctx.pendingIntent = createPendingIntent();
  const clips = Array.isArray(entry.meta?.clips) ? entry.meta.clips : [];
  hud.activeClip = clips[0] || '';
  hud.activeLod = 'auto';
  hud.playing = !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (entry.domain === 'world') hud.grid = false;
  hud.cameraMode = entry.domain === 'world' ? 'fly' : 'orbit';
  hud.pointerLocked = false;
  rebuildMotionClips(els, clips, hud, getActiveEntry(), commands.selectClip);
  syncHud({
    lods: entry.meta?.lods || [],
    triangles: entry.meta?.triangles,
    cameraMode: hud.cameraMode,
    pointerLocked: false,
    progress: 0,
  });
  setStageLoading(els, true, 0.15);
  return seq;
};

const createStage3dStateHandler = (ctx, seq, getApplyingLoad) => (nextState) => {
  const { els, state, hud, syncHud, getActiveEntry, commands } = ctx;
  if (seq !== state.loadSeq || !nextState || getApplyingLoad()) return;
  if (
    Array.isArray(nextState.clips) &&
    nextState.clips.length &&
    !els.motionClipsEl?.children.length
  ) {
    rebuildMotionClips(els, nextState.clips, hud, getActiveEntry(), commands.selectClip);
  }
  syncHud(nextState);
};

const buildMountOpts = (ctx, entry, onProgress, onState) => ({
  domain: entry.domain,
  enableZoom: true,
  cameraMode: ctx.hud.cameraMode,
  wireframe: ctx.hud.wireframe,
  grid: ctx.hud.grid,
  autoRotate: ctx.hud.autoRotate,
  backdrop: ctx.hud.backdrop,
  previewClip: ctx.pendingIntent?.clip,
  playing: ctx.pendingIntent?.playing,
  maxPixelRatio: entry.domain === 'world' ? 1.5 : 2,
  onProgress,
  onState,
  structures: entry.domain === 'world' ? entry.structures : undefined,
});

const loadStage3dEntry = async (ctx, entry) => {
  const { els, state } = ctx;
  const seq = prepareStage3dEntry(ctx, entry);
  if (!seq) return;
  const viewer = await window.ashfoxWhenViewer();
  if (seq !== state.loadSeq || !viewer) {
    if (seq === state.loadSeq) {
      ctx.pendingIntent = null;
      setStageLoading(els, false);
    }
    return;
  }
  let applyingLoad = true;
  const onProgress = (ratio) => {
    if (seq === state.loadSeq) setStageLoading(els, true, ratio);
  };
  const onState = createStage3dStateHandler(ctx, seq, () => applyingLoad);
  try {
    // The viewer owns the controller; a superseded mount resolves null without clobbering it.
    const mounted = await viewer.mount(
      els.host3d,
      entry.outputHref,
      buildMountOpts(ctx, entry, onProgress, onState),
    );
    if (mounted) ctx.mountedController = mounted;
    if (seq === state.loadSeq && mounted) {
      const intent = ctx.pendingIntent;
      ctx.pendingIntent = null;
      state.controller = mounted;
      state.ready = true;
      applyMountedOptions(ctx, mounted, intent);
    } else if (mounted && !ctx.pendingIntent) {
      mounted.stop?.();
    }
  } finally {
    applyingLoad = false;
    if (seq === state.loadSeq) {
      if (!state.ready) ctx.pendingIntent = null;
      setStageLoading(els, false);
    }
  }
};

export const createStage3dController = (els, hud, syncHud, getActiveEntry) => {
  const state = { controller: null, ready: false, loadSeq: 0 };
  const ctx = {
    els,
    state,
    hud,
    syncHud,
    getActiveEntry,
    mountedController: null,
    pendingIntent: null,
    commands: null,
  };
  ctx.commands = {
    ...createViewCommands(ctx),
    ...createMotionCommands(ctx),
  };

  const stop = () => {
    state.loadSeq += 1;
    state.ready = false;
    state.controller = null;
    ctx.pendingIntent = null;
    ctx.mountedController?.stop?.();
  };

  return {
    state,
    stop,
    load: (entry) => loadStage3dEntry(ctx, entry),
    ...ctx.commands,
  };
};
