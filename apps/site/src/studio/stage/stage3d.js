import { rebuildMotionClips } from './hud.js';

const getReadyController = (state) => (state.ready ? state.controller : null);

const dispatchCommand = (ctx, method, args, loadingPatch) => {
  const controller = getReadyController(ctx.state);
  if (controller) {
    controller[method](...args);
  } else if (ctx.pendingCommands) {
    ctx.pendingCommands.push([method, args]);
    if (loadingPatch) ctx.syncHud(loadingPatch);
  }
};

const setHudValue = (ctx, method, field, value) =>
  dispatchCommand(ctx, method, [value], { [field]: value });

const setStageLoading = (els, visible, progress = 0) => {
  if (els.loadingEl) els.loadingEl.hidden = !visible;
  if (els.progressBarEl) {
    els.progressBarEl.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  }
};

const setStageUnavailable = (ctx, visible) => {
  const { els } = ctx;
  if (visible && !ctx.unavailableEl) {
    const status = document.createElement('div');
    status.className = 'studio-loading';
    status.setAttribute('role', 'status');
    status.textContent = ctx.copy.viewerUnavailable;
    els.stage3d.append(status);
    ctx.unavailableEl = status;
  }
  if (ctx.unavailableEl) ctx.unavailableEl.hidden = !visible;
  if (els.host3d) els.host3d.hidden = visible;
};

const replayPendingCommands = (controller, pending, initialSpeed) => {
  controller.setSpeed(initialSpeed);
  for (const [method, args] of pending) controller[method](...args);
};

const createViewCommands = (ctx) => {
  const { els, state, hud } = ctx;
  return {
    setWireframe: (next) => setHudValue(ctx, 'setWireframe', 'wireframe', Boolean(next)),
    setGrid: (next) => setHudValue(ctx, 'setGrid', 'grid', Boolean(next)),
    setAutoRotate: (next) => setHudValue(ctx, 'setAutoRotate', 'autoRotate', Boolean(next)),
    setBackdrop: (backdrop) => setHudValue(ctx, 'setBackdrop', 'backdrop', backdrop),
    setCameraMode: (mode) =>
      setHudValue(ctx, 'setCameraMode', 'cameraMode', mode === 'fly' ? 'fly' : 'orbit'),
    setCameraPreset: (preset) => {
      const patch = preset !== 'reset' && hud.cameraMode === 'fly' ? { cameraMode: 'orbit' } : null;
      dispatchCommand(ctx, 'setCameraPreset', [preset], patch);
    },
    setLod: (lod) => setHudValue(ctx, 'setLod', 'lodMode', lod),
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
  return {
    selectClip: (clip) =>
      dispatchCommand(ctx, 'setClip', [clip], { activeClip: clip, playing: true, progress: 0 }),
    setPlaying: (playing) => setHudValue(ctx, 'setPlaying', 'playing', Boolean(playing)),
    setSpeed: (speed) => setHudValue(ctx, 'setSpeed', 'speed', Number(speed)),
    seek: (norm01) => setHudValue(ctx, 'seek', 'progress', norm01),
    replay: () => dispatchCommand(ctx, 'replay', [], { playing: true, progress: 0 }),
  };
};

const invalidateStage3d = (ctx) => {
  const seq = ++ctx.state.loadSeq;
  ctx.state.controller = null;
  ctx.state.ready = false;
  ctx.pendingCommands = null;
  ctx.mountAbort?.abort();
  ctx.mountAbort = null;
  return seq;
};

const prepareStage3dEntry = (ctx, entry) => {
  const { els, hud, syncHud, getActiveEntry, commands } = ctx;
  if (!els.stage3d || !els.host3d) return 0;
  const seq = invalidateStage3d(ctx);
  ctx.mountAbort = new AbortController();
  els.stage3d.hidden = false;
  setStageUnavailable(ctx, false);
  ctx.pendingCommands = [];
  const clips = Array.isArray(entry.meta?.clips) ? entry.meta.clips : [];
  syncHud({
    clips,
    activeClip: clips[0] ?? null,
    playing: !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
    lodMode: 'auto',
    availableLods: entry.meta?.lods || [],
    triangles: entry.meta?.triangles ?? 0,
    grid: entry.domain === 'world' ? false : hud.grid,
    cameraMode: entry.domain === 'world' ? 'fly' : 'orbit',
    pointerLocked: false,
    flySpeed: 1,
    progress: 0,
  });
  rebuildMotionClips(els, clips, hud, getActiveEntry(), commands.selectClip);
  setStageLoading(els, true, 0.15);
  return seq;
};

const createStage3dStateHandler = (ctx, seq) => (nextState) => {
  const { els, state, hud, syncHud, getActiveEntry, commands } = ctx;
  if (seq !== state.loadSeq || !nextState || !state.ready) return;
  const clipsChanged =
    nextState.clips !== undefined &&
    (nextState.clips.length !== hud.clips.length ||
      nextState.clips.some((clip, index) => clip !== hud.clips[index]));
  syncHud(nextState);
  if (clipsChanged) {
    rebuildMotionClips(els, nextState.clips, hud, getActiveEntry(), commands.selectClip);
  }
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
  const signal = ctx.mountAbort.signal;
  try {
    const result = await window.ashfoxWhenViewer(signal);
    if (seq !== state.loadSeq || result.status !== 'ready') return;
    const onProgress = (ratio) => {
      if (seq === state.loadSeq && !signal.aborted && !state.ready)
        setStageLoading(els, true, ratio);
    };
    const onState = createStage3dStateHandler(ctx, seq);
    // The mount owner stops the active generation immediately when the signal aborts.
    const mounted = await result.viewer.mount(els.host3d, entry.outputHref, {
      ...mountOpts,
      signal,
      onProgress,
      onState,
    });
    if (seq === state.loadSeq && mounted) {
      const pending = ctx.pendingCommands;
      ctx.pendingCommands = null;
      state.controller = mounted;
      state.ready = true;
      // The mounted viewer emits the authoritative snapshot after each setter, including replay.
      replayPendingCommands(mounted, pending, initialSpeed);
    }
  } catch {
    if (seq === state.loadSeq) {
      state.controller = null;
      state.ready = false;
    }
  } finally {
    if (seq === state.loadSeq) {
      if (!state.ready) {
        ctx.pendingCommands = null;
        ctx.mountAbort.abort();
        setStageUnavailable(ctx, true);
      }
      setStageLoading(els, false);
    }
  }
};

export const createStage3dController = (els, hud, syncHud, getActiveEntry, copy) => {
  const state = { controller: null, ready: false, loadSeq: 0 };
  const ctx = {
    els,
    state,
    hud,
    copy,
    unavailableEl: null,
    syncHud,
    getActiveEntry,
    mountAbort: null,
    pendingCommands: null,
    commands: null,
  };
  ctx.commands = {
    ...createViewCommands(ctx),
    ...createMotionCommands(ctx),
  };

  const stop = () => {
    invalidateStage3d(ctx);
    setStageUnavailable(ctx, false);
    setStageLoading(els, false);
  };

  return {
    state,
    stop,
    load: (entry) => loadStage3dEntry(ctx, entry),
    ...ctx.commands,
  };
};
