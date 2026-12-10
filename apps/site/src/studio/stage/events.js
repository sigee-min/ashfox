import { is3dDomain } from '../state.js';

export const bindNavEvents = (els, { onBack, onStep }) => {
  els.backBtn?.addEventListener('click', onBack);
  els.prevBtn?.addEventListener('click', () => onStep(-1));
  els.nextBtn?.addEventListener('click', () => onStep(1));
};

// The view menu is a <details>: close it on an outside press, and let Escape close it before
// the studio shortcut handler (which would otherwise leave the detail view) sees the key.
export const bindMenuDismiss = (menu) => {
  if (!menu) return;
  document.addEventListener('pointerdown', (e) => {
    if (menu.open && !menu.contains(e.target)) menu.open = false;
  });
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !menu.open) return;
      e.stopImmediatePropagation();
      menu.open = false;
      menu.querySelector('summary')?.focus();
    },
    true,
  );
};

export const bindHudEvents = (els, stage3d, hud) => {
  els.wireframeBtn?.addEventListener('click', () => {
    stage3d.setWireframe(!hud.wireframe);
  });
  els.gridBtn?.addEventListener('click', () => {
    stage3d.setGrid(!hud.grid);
  });
  els.rotateBtn?.addEventListener('click', () => {
    stage3d.setAutoRotate(!hud.autoRotate);
  });
  for (const btn of els.backdropBtns) {
    btn.addEventListener('click', () => {
      stage3d.setBackdrop(btn.dataset.hudBackdrop);
    });
  }
  for (const btn of els.camModeBtns) {
    btn.addEventListener('click', () => {
      stage3d.setCameraMode(btn.dataset.hudCamMode);
      btn.blur();
    });
  }
  for (const btn of els.camBtns) {
    btn.addEventListener('click', () => {
      stage3d.setCameraPreset(btn.dataset.hudCam);
    });
  }
  for (const btn of els.lodBtns) {
    btn.addEventListener('click', () => {
      stage3d.setLod(btn.dataset.hudLod);
    });
  }
  els.fullscreenBtn?.addEventListener('click', () => {
    stage3d.toggleFullscreen();
  });
};

export const bindMotionEvents = (els, stage3d, hud) => {
  els.motionPlayBtn?.addEventListener('click', () => {
    stage3d.setPlaying(!hud.playing);
  });
  for (const btn of els.speedBtns) {
    btn.addEventListener('click', () => {
      stage3d.setSpeed(Number(btn.dataset.motionSpeed));
    });
  }
  els.scrubInput?.addEventListener('input', (e) => {
    stage3d.seek(Number(e.target.value) / 1000);
  });
  els.vfxReplayBtn?.addEventListener('click', () => {
    stage3d.replay();
  });
};

export const handleStageShortcut = (e, { activeEntry, els, hud, stage3d, stageAudio }) => {
  if (!activeEntry) return;
  if (
    e.target instanceof HTMLElement &&
    e.target.closest('input, textarea, select, [contenteditable]')
  ) {
    return;
  }
  const key = e.key.toLowerCase();
  if (is3dDomain(activeEntry.domain)) {
    if (hud.cameraMode === 'fly' || document.pointerLockElement) {
      if (!document.pointerLockElement && key === 'f') els.fullscreenBtn?.click();
      return;
    }
    if (key === 'w') els.wireframeBtn?.click();
    else if (key === 'g') els.gridBtn?.click();
    else if (key === 'r') stage3d.setCameraPreset('reset');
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
