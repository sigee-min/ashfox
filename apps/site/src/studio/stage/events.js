import { is3dDomain } from '../state.js';

// The view menu is a <details>: close it on an outside press, and let Escape close it before
// the studio shortcut handler (which would otherwise leave the detail view) sees the key.
export const bindStageEvents = (els, stage3d, hud, { onBack, onStep }) => {
  els.backBtn?.addEventListener('click', onBack);
  els.prevBtn?.addEventListener('click', () => onStep(-1));
  els.nextBtn?.addEventListener('click', () => onStep(1));
  const menu = els.hudMenu;
  if (menu) {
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
  }
  for (const [el, fn] of [
    [els.wireframeBtn, () => stage3d.setWireframe(!hud.wireframe)],
    [els.gridBtn, () => stage3d.setGrid(!hud.grid)],
    [els.rotateBtn, () => stage3d.setAutoRotate(!hud.autoRotate)],
    [els.fullscreenBtn, () => stage3d.toggleFullscreen()],
    [els.motionPlayBtn, () => stage3d.setPlaying(!hud.playing)],
    [els.vfxReplayBtn, () => stage3d.replay()],
  ])
    el?.addEventListener('click', fn);
  for (const [buttons, handler] of [
    [els.backdropBtns, (b) => stage3d.setBackdrop(b.dataset.hudBackdrop)],
    [els.camModeBtns, (b) => (stage3d.setCameraMode(b.dataset.hudCamMode), b.blur())],
    [els.camBtns, (b) => stage3d.setCameraPreset(b.dataset.hudCam)],
    [els.lodBtns, (b) => stage3d.setLod(b.dataset.hudLod)],
    [els.speedBtns, (b) => stage3d.setSpeed(Number(b.dataset.motionSpeed))],
  ])
    for (const btn of buttons) btn.addEventListener('click', () => handler(btn));
  els.scrubInput?.addEventListener('input', (e) => stage3d.seek(Number(e.target.value) / 1000));
};

export const handleStageShortcut = (e, { activeEntry, els, stageAudio }) => {
  if (!activeEntry) return;
  const key = e.key.toLowerCase();
  if (is3dDomain(activeEntry.domain)) {
    if (key === 'w') els.wireframeBtn?.click();
    else if (key === 'g') els.gridBtn?.click();
    else if (key === 'f') els.fullscreenBtn?.click();
    else if (e.key === ' ') (e.preventDefault(), els.motionPlayBtn?.click());
  } else if (activeEntry.domain === 'sound' && e.key === ' ') {
    e.preventDefault();
    stageAudio.togglePlay();
  }
};
