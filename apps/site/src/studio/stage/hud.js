export const createHudState = () => ({
  wireframe: false,
  grid: true,
  autoRotate: false,
  backdrop: 'obsidian',
  playing: true,
  speed: 1,
  lodMode: 'auto',
  availableLods: [],
  triangles: 0,
  clips: [],
  activeClip: null,
  progress: 0,
  cameraMode: 'orbit',
  flySpeed: 1.0,
  pointerLocked: false,
});

const applyHudStatePatch = (hud, patch) => {
  // A viewer snapshot replaces every HUD field; an explicit partial update retains the rest.
  for (const key of Object.keys(hud)) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined) hud[key] = patch[key];
  }
};

const syncCameraHud = (els, hud) => {
  els.wireframeBtn?.setAttribute('aria-pressed', String(hud.wireframe));
  els.gridBtn?.setAttribute('aria-pressed', String(hud.grid));
  els.rotateBtn?.setAttribute('aria-pressed', String(hud.autoRotate));
  if (els.rotateBtn) els.rotateBtn.disabled = hud.cameraMode === 'fly';

  for (const btn of els.camModeBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hudCamMode === hud.cameraMode));
  }
  if (els.spectatorHud) els.spectatorHud.hidden = hud.cameraMode !== 'fly';
  if (els.spectatorLockHint) els.spectatorLockHint.hidden = hud.pointerLocked;
  if (els.spectatorSpeedEl) els.spectatorSpeedEl.textContent = `${hud.flySpeed.toFixed(1)}x`;
};

const syncBackdropAndLodHud = (els, hud, copy) => {
  for (const btn of els.backdropBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hudBackdrop === hud.backdrop));
  }
  if (els.stage3d) els.stage3d.dataset.viewerBackdrop = hud.backdrop;

  const lods = hud.availableLods;
  if (els.lodWrap) els.lodWrap.hidden = lods.length === 0;
  for (const btn of els.lodBtns) {
    const mode = btn.dataset.hudLod;
    const available = mode === 'auto' || lods.includes(mode);
    btn.hidden = !available;
    btn.setAttribute('aria-pressed', String(mode === hud.lodMode));
  }

  const tris = hud.triangles;
  if (els.trisBadge) {
    els.trisBadge.hidden = !Number.isFinite(tris) || tris <= 0;
    els.trisBadge.textContent = els.trisBadge.hidden
      ? ''
      : `${tris.toLocaleString()} ${copy.hudTris || 'tris'}`;
  }
};

const syncMotionHud = (els, hud, copy) => {
  if (els.motionPlayBtn) {
    els.motionPlayBtn.setAttribute('aria-pressed', String(hud.playing));
    els.motionPlayBtn.textContent = hud.playing
      ? `⏸ ${copy.motionPause || 'Pause'}`
      : `▶ ${copy.motionPlay || 'Play'}`;
  }
  for (const btn of els.speedBtns) {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.motionSpeed) === hud.speed));
  }
  for (const btn of els.motionClipsEl?.querySelectorAll('[data-clip-btn]') || []) {
    btn.setAttribute('aria-pressed', String(btn.dataset.clipBtn === hud.activeClip));
  }
  if (els.scrubInput && document.activeElement !== els.scrubInput) {
    els.scrubInput.value = String(Math.round(Math.max(0, Math.min(1, hud.progress)) * 1000));
  }
};

export const syncHudControls = (els, hud, ctx, state) => {
  applyHudStatePatch(hud, state);
  syncCameraHud(els, hud);
  syncBackdropAndLodHud(els, hud, ctx.copy);
  syncMotionHud(els, hud, ctx.copy);
};

export const rebuildMotionClips = (els, clips, hud, activeEntry, onSelectClip) => {
  if (!els.motionClipsEl) return;
  els.motionClipsEl.innerHTML = '';
  for (const clip of clips) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.clipBtn = clip;
    btn.textContent = clip.replaceAll('_', ' ');
    btn.setAttribute('aria-pressed', String(clip === hud.activeClip));
    btn.addEventListener('click', () => onSelectClip(clip));
    els.motionClipsEl.append(btn);
  }
  const isVfx = activeEntry?.domain === 'vfx';
  if (els.vfxReplayBtn) els.vfxReplayBtn.hidden = !isVfx;
  if (els.motionBar) els.motionBar.hidden = clips.length === 0 && !isVfx;
};
