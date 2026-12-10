import { rebuildMotionClips } from './hud.js';

const getReadyController = (state) => (state.ready ? state.controller : null);

const dispatchCommand = (ctx, method, ...args) => {
  const controller = getReadyController(ctx.state);
  if (controller) controller[method]?.(...args);
  else ctx.pendingCommands?.push([method, args]);
  return controller;
};

const commandAndSync = (ctx, method, ...args) => {
  const controller = dispatchCommand(ctx, method, ...args);
  ctx.syncHud(controller?.getState?.() || {});
};

const setStageLoading = (els, visible, progress = 0) => {
  if (els.loadingEl) els.loadingEl.hidden = !visible;
  if (els.progressBarEl) {
    els.progressBarEl.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  }
};

const replayPendingCommands = (ctx, controller, pending, initialSpeed) => {
  const { els, hud, syncHud, getActiveEntry, commands } = ctx;
  controller.setSpeed?.(initialSpeed);
  for (const [method, args] of pending) controller[method]?.(...args);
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
  const { els, state, hud } = ctx;
  return {
    setWireframe: (next) => {
      hud.wireframe = Boolean(next);
      commandAndSync(ctx, 'setWireframe', hud.wireframe);
    },
    setGrid: (next) => {
      hud.grid = Boolean(next);
      commandAndSync(ctx, 'setGrid', hud.grid);
    },
    setAutoRotate: (next) => {
      hud.autoRotate = Boolean(next);
      commandAndSync(ctx, 'setAutoRotate', hud.autoRotate);
    },
    setBackdrop: (backdrop) => {
      hud.backdrop = backdrop;
      commandAndSync(ctx, 'setBackdrop', hud.backdrop);
    },
    setCameraMode: (mode) => {
      hud.cameraMode = mode === 'fly' ? 'fly' : 'orbit';
      commandAndSync(ctx, 'setCameraMode', hud.cameraMode);
    },
    setCameraPreset: (preset) => {
      if (ctx.pendingCommands && preset !== 'reset' && hud.cameraMode === 'fly') {
        hud.cameraMode = 'orbit';
      }
      commandAndSync(ctx, 'setCameraPreset', preset);
    },
    setLod: (lod) => {
      hud.activeLod = lod;
      commandAndSync(ctx, 'setLod', hud.activeLod);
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
  const { hud } = ctx;
  return {
    selectClip: (clip) => {
      hud.activeClip = clip;
      hud.playing = true;
      commandAndSync(ctx, 'setClip', clip);
    },
    setPlaying: (playing) => {
      hud.playing = Boolean(playing);
      commandAndSync(ctx, 'setPlaying', hud.playing);
    },
    setSpeed: (speed) => {
      hud.speed = Number(speed);
      commandAndSync(ctx, 'setSpeed', hud.speed);
    },
    seek: (norm01) => {
      dispatchCommand(ctx, 'seek', norm01);
    },
    replay: () => {
      hud.playing = true;
      commandAndSync(ctx, 'replay');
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
  ctx.pendingCommands = [];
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

const buildMountOpts = (ctx, entry) => ({
  domain: entry.domain,
  enableZoom: true,
  cameraMode: ctx.hud.cameraMode,
  wireframe: ctx.hud.wireframe,
  grid: ctx.hud.grid,
  autoRotate: ctx.hud.autoRotate,
  backdrop: ctx.hud.backdrop,
  maxPixelRatio: entry.domain === 'world' ? 1.5 : 2,
  structures: entry.domain === 'world' ? entry.structures : undefined,
});

const loadStage3dEntry = async (ctx, entry) => {
  const { els, state } = ctx;
  const seq = prepareStage3dEntry(ctx, entry);
  if (!seq) return;
  // Frame the asset from its initial options; only the command log contains pending input.
  const mountOpts = buildMountOpts(ctx, entry);
  const initialSpeed = ctx.hud.speed;
  const viewer = await window.ashfoxWhenViewer();
  if (seq !== state.loadSeq || !viewer) {
    if (seq === state.loadSeq) {
      ctx.pendingCommands = null;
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
    const mounted = await viewer.mount(els.host3d, entry.outputHref, {
      ...mountOpts,
      onProgress,
      onState,
    });
    if (mounted) ctx.mountedController = mounted;
    if (seq === state.loadSeq && mounted) {
      const pending = ctx.pendingCommands;
      ctx.pendingCommands = null;
      state.controller = mounted;
      state.ready = true;
      replayPendingCommands(ctx, mounted, pending, initialSpeed);
    } else if (mounted && !ctx.pendingCommands) {
      mounted.stop?.();
    }
  } finally {
    applyingLoad = false;
    if (seq === state.loadSeq) {
      if (!state.ready) ctx.pendingCommands = null;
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
    pendingCommands: null,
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
    ctx.pendingCommands = null;
    ctx.mountedController?.stop?.();
  };

  return {
    state,
    stop,
    load: (entry) => loadStage3dEntry(ctx, entry),
    ...ctx.commands,
  };
};
