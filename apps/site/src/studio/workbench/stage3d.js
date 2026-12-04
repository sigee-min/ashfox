import { rebuildMotionClips } from './hud.js';

const waitForViewer = async () => {
  for (let i = 0; i < 60; i += 1) {
    if (window.ashfoxViewer) return window.ashfoxViewer;
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  return null;
};

const setStageLoading = (els, visible, progress = 0) => {
  if (els.loadingEl) els.loadingEl.hidden = !visible;
  if (els.progressBarEl) {
    els.progressBarEl.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
  }
};

const applyMountedOptions = (controller, hud, syncHud) => {
  controller.setWireframe?.(hud.wireframe);
  controller.setGrid?.(hud.grid);
  controller.setAutoRotate?.(hud.autoRotate);
  controller.setBackdrop?.(hud.backdrop);
  controller.setWaterStyle?.(hud.waterStyle);
  controller.setSpeed?.(hud.speed);
  if (controller.getState) syncHud(controller.getState());
};

const selectClip = (state, hud, syncHud, clip) => {
  hud.activeClip = clip;
  state.controller?.setClip?.(clip);
  syncHud();
};

const prepareStage3dEntry = (els, state, hud, gameBar, syncHud, getActiveEntry, entry) => {
  if (!els.stage3d || !els.host3d) return 0;
  els.stage3d.hidden = false;
  const seq = ++state.loadSeq;
  const clips = entry.meta?.clips?.length ? entry.meta.clips : entry.motions || [];
  hud.activeClip = clips[0] || '';
  hud.activeLod = 'auto';
  if (entry.domain === 'world') hud.grid = false;
  hud.cameraMode = entry.domain === 'world' ? 'fly' : 'orbit';
  hud.pointerLocked = false;
  rebuildMotionClips(els, clips, hud, getActiveEntry(), (clip) =>
    selectClip(state, hud, syncHud, clip),
  );
  gameBar.setGames(entry.domain === 'world' ? entry.games || [] : []);
  syncHud({
    lods: entry.meta?.lods || [],
    triangles: entry.meta?.triangles,
    cameraMode: hud.cameraMode,
    pointerLocked: false,
  });
  setStageLoading(els, true, 0.15);
  return seq;
};

const createStage3dStateHandler = (ctx, seq, getApplyingLoad) => (nextState) => {
  const { els, state, hud, gameBar, syncHud, getActiveEntry } = ctx;
  if (seq !== state.loadSeq || !nextState) return;
  if (
    Array.isArray(nextState.clips) &&
    nextState.clips.length &&
    !els.motionClipsEl?.children.length
  ) {
    rebuildMotionClips(els, nextState.clips, hud, getActiveEntry(), (clip) =>
      selectClip(state, hud, syncHud, clip),
    );
  }
  if (getApplyingLoad()) {
    gameBar.sync(nextState.game);
    syncHud({
      ...nextState,
      wireframe: hud.wireframe,
      grid: hud.grid,
      autoRotate: hud.autoRotate,
      backdrop: hud.backdrop,
      speed: hud.speed,
    });
    return;
  }
  syncHud(nextState);
  gameBar.sync(nextState.game);
};

const loadStage3dEntry = async (ctx, entry) => {
  const { els, state, hud, gameBar, syncHud, getActiveEntry } = ctx;
  const seq = prepareStage3dEntry(els, state, hud, gameBar, syncHud, getActiveEntry, entry);
  if (!seq) return;
  const viewer = await waitForViewer();
  if (seq !== state.loadSeq || !viewer) {
    setStageLoading(els, false);
    return;
  }
  let applyingLoad = true;
  const onProgress = (ratio) => {
    if (seq === state.loadSeq) setStageLoading(els, true, ratio);
  };
  const onState = createStage3dStateHandler(ctx, seq, () => applyingLoad);
  try {
    const mountOpts = {
      domain: entry.domain,
      enableZoom: true,
      cameraMode: hud.cameraMode,
      wireframe: hud.wireframe,
      grid: hud.grid,
      autoRotate: hud.autoRotate,
      backdrop: hud.backdrop,
      waterStyle: hud.waterStyle,
      onProgress,
      onState,
      structures: entry.domain === 'world' ? entry.structures : undefined,
    };
    // The viewer owns the controller; a superseded mount resolves null without clobbering it.
    const mounted = await viewer.mount(els.host3d, entry.outputHref, mountOpts);
    if (mounted) state.controller = mounted;
  } finally {
    applyingLoad = false;
    if (seq === state.loadSeq) setStageLoading(els, false);
  }
  if (seq === state.loadSeq && state.controller) {
    applyMountedOptions(state.controller, hud, syncHud);
  }
};

export const createStage3dController = (els, hud, gameBar, syncHud, getActiveEntry) => {
  const state = { controller: null, loadSeq: 0 };
  const ctx = { els, state, hud, gameBar, syncHud, getActiveEntry };

  const leaveGame = () => {
    state.controller?.stopGame?.();
    gameBar.setGames([]);
  };

  const stop = () => {
    state.loadSeq += 1;
    state.controller?.setPlaying?.(false);
    leaveGame();
  };

  return { state, leaveGame, stop, load: (entry) => loadStage3dEntry(ctx, entry) };
};
