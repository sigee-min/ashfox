import { is3dDomain } from '../state.js';

const toggleFullscreen = (screen) =>
  document.fullscreenElement ? document.exitFullscreen() : screen.requestFullscreen();

export const bindStageEvents = (els, stage3d, hud, { onBack, onStep, onOpen }) => {
  for (const [el, fn] of [
    [els.backBtn, onBack],
    [els.openBtn, onOpen],
    [els.prevBtn, () => onStep(-1)],
    [els.nextBtn, () => onStep(1)],
    [els.retryBtn, () => stage3d.retry()],
    [els.wireframeBtn, () => stage3d.setWireframe(!hud.wireframe)],
    [els.gridBtn, () => stage3d.setGrid(!hud.grid)],
    [els.rotateBtn, () => stage3d.setAutoRotate(!hud.autoRotate)],
    // The keyboard goes back to the view, where the flying keys work.
    [els.flyBtn, () => (stage3d.setFlying(hud.cameraMode !== 'fly'), els.flyBtn.blur())],
    [els.playBtn, () => stage3d.togglePlaying()],
  ])
    el.addEventListener('click', fn);
  // A phone browser may refuse fullscreen; the stage then stays as it is.
  for (const btn of els.fullscreenBtns)
    btn.addEventListener('click', () => void toggleFullscreen(els.screen)?.catch(() => {}));
  // The view is a command, not a state: the menu returns to its name after each choice.
  els.viewSelect.addEventListener('change', () => {
    stage3d.setCameraPreset(els.viewSelect.value);
    els.viewSelect.value = '';
  });
  for (const [select, fn] of [
    [els.backdropSelect, stage3d.setBackdrop],
    [els.lodSelect, stage3d.setLod],
    [els.clipSelect, stage3d.selectClip],
    [els.speedSelect, (value) => stage3d.setSpeed(Number(value))],
  ])
    select.addEventListener('change', () => fn(select.value));
  els.scrubInput.addEventListener('input', () => stage3d.seek(Number(els.scrubInput.value) / 1000));
};

export const handleStageShortcut = (e, { shown, els, stageAudio }) => {
  const key = e.key.toLowerCase();
  if (key === 'f') els.fullscreenBtns.find((btn) => btn.offsetParent)?.click();
  else if (is3dDomain(shown.domain)) {
    if (key === 'w') els.wireframeBtn.click();
    else if (key === 'g') els.gridBtn.click();
    else if (key === ' ' && !els.motionBar.hidden) {
      e.preventDefault();
      els.playBtn.click();
    }
  } else if (key === ' ' && shown.domain === 'sound') {
    e.preventDefault();
    stageAudio.togglePlay();
  }
};
