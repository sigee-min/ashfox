import { is3dDomain } from '../state.js';

export const bindRailEvents = (els, { onSelectAsset, onResetFilters }) => {
  for (const row of els.railRows) {
    row.addEventListener('click', () => onSelectAsset(row.dataset.catalogRow));
  }
  els.railResetBtn?.addEventListener('click', onResetFilters);
  els.railToggleBtn?.addEventListener('click', () => {
    const collapsed = els.workbenchEl?.classList.toggle('is-rail-collapsed');
    els.railToggleBtn.setAttribute('aria-expanded', String(!collapsed));
  });
  els.inspectorToggleBtn?.addEventListener('click', () => {
    const collapsed = els.workbenchEl?.classList.toggle('is-inspector-collapsed');
    els.inspectorToggleBtn.setAttribute('aria-expanded', String(!collapsed));
  });
};

export const bindHudEvents = (els, stage3d, hud, syncHud) => {
  const controller = () => stage3d.state.controller;
  els.wireframeBtn?.addEventListener('click', () => {
    hud.wireframe = !hud.wireframe;
    controller()?.setWireframe?.(hud.wireframe);
    syncHud();
  });
  els.gridBtn?.addEventListener('click', () => {
    hud.grid = !hud.grid;
    controller()?.setGrid?.(hud.grid);
    syncHud();
  });
  els.rotateBtn?.addEventListener('click', () => {
    hud.autoRotate = !hud.autoRotate;
    controller()?.setAutoRotate?.(hud.autoRotate);
    syncHud();
  });
  for (const btn of els.backdropBtns) {
    btn.addEventListener('click', () => {
      hud.backdrop = btn.dataset.hudBackdrop;
      controller()?.setBackdrop?.(hud.backdrop);
      syncHud();
    });
  }
  for (const btn of els.camModeBtns) {
    btn.addEventListener('click', () => {
      hud.cameraMode = btn.dataset.hudCamMode === 'fly' ? 'fly' : 'orbit';
      controller()?.setCameraMode?.(hud.cameraMode);
      syncHud(controller()?.getState?.() || {});
      btn.blur();
    });
  }
  for (const btn of els.camBtns) {
    btn.addEventListener('click', () => {
      controller()?.setCameraPreset?.(btn.dataset.hudCam);
      syncHud(controller()?.getState?.() || {});
    });
  }
  for (const btn of els.lodBtns) {
    btn.addEventListener('click', () => {
      hud.activeLod = btn.dataset.hudLod;
      controller()?.setLod?.(hud.activeLod);
      syncHud(controller()?.getState?.() || {});
    });
  }
  for (const btn of els.waterBtns || []) {
    btn.addEventListener('click', () => {
      hud.waterStyle =
        btn.dataset.hudWater === 'voxel_block' ? 'voxel_block' : 'realistic_stylized';
      controller()?.setWaterStyle?.(hud.waterStyle);
      syncHud(controller()?.getState?.() || {});
    });
  }
  els.fullscreenBtn?.addEventListener('click', () => {
    if (typeof controller()?.toggleFullscreen === 'function') {
      controller().toggleFullscreen();
      return;
    }
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void els.stage3d?.requestFullscreen?.().catch(() => {});
  });
};

export const bindMotionEvents = (els, stage3d, hud, syncHud) => {
  const controller = () => stage3d.state.controller;
  els.motionPlayBtn?.addEventListener('click', () => {
    hud.playing = !hud.playing;
    controller()?.setPlaying?.(hud.playing);
    syncHud();
  });
  for (const btn of els.speedBtns) {
    btn.addEventListener('click', () => {
      hud.speed = Number(btn.dataset.motionSpeed);
      controller()?.setSpeed?.(hud.speed);
      syncHud();
    });
  }
  els.scrubInput?.addEventListener('input', (e) => {
    controller()?.seek?.(Number(e.target.value) / 1000);
  });
  els.vfxReplayBtn?.addEventListener('click', () => {
    hud.playing = true;
    controller()?.replay?.();
    syncHud();
  });
};

export const handleWorkbenchShortcut = (
  e,
  { activeEntry, els, hud, stage3d, stageAudio, gameActive },
) => {
  if (!activeEntry) return;
  if (
    e.target instanceof HTMLElement &&
    e.target.closest('input, textarea, select, [contenteditable]')
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  if (is3dDomain(activeEntry.domain)) {
    if (gameActive()) return;
    if (hud.cameraMode === 'fly' || document.pointerLockElement) {
      if (!document.pointerLockElement && key === 'f') els.fullscreenBtn?.click();
      return;
    }
    if (key === 'w') els.wireframeBtn?.click();
    else if (key === 'g') els.gridBtn?.click();
    else if (key === 'r') stage3d.state.controller?.setCameraPreset?.('reset');
    else if (key === 'f') els.fullscreenBtn?.click();
    else if (e.key === ' ') {
      e.preventDefault();
      els.motionPlayBtn?.click();
    }
  } else if (activeEntry.domain === 'sound' && e.key === ' ') {
    e.preventDefault();
    stageAudio.togglePlay();
  }
};
