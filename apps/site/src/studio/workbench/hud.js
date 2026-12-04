export const createHudState = () => ({
  wireframe: false,
  grid: true,
  autoRotate: false,
  backdrop: 'obsidian',
  playing: true,
  speed: 1,
  activeLod: 'auto',
  waterStyle: 'realistic_stylized',
  activeClip: '',
  cameraMode: 'orbit',
  flySpeed: 1.0,
  pointerLocked: false,
});

const applyHudStatePatch = (hud, state) => {
  if (typeof state.wireframe === 'boolean') hud.wireframe = state.wireframe;
  if (typeof state.grid === 'boolean') hud.grid = state.grid;
  if (typeof state.autoRotate === 'boolean') hud.autoRotate = state.autoRotate;
  if (state.backdrop) hud.backdrop = state.backdrop;
  if (typeof state.playing === 'boolean') hud.playing = state.playing;
  if (typeof state.speed === 'number') hud.speed = state.speed;
  if (state.lod || state.activeLod) hud.activeLod = state.lod || state.activeLod;
  if (state.waterStyle === 'realistic_stylized' || state.waterStyle === 'voxel_block') {
    hud.waterStyle = state.waterStyle;
  }
  if (state.clip || state.activeClip) hud.activeClip = state.clip || state.activeClip;
  if (state.cameraMode === 'orbit' || state.cameraMode === 'fly') {
    hud.cameraMode = state.cameraMode;
  }
  if (typeof state.flySpeed === 'number') hud.flySpeed = state.flySpeed;
  if (typeof state.pointerLocked === 'boolean') hud.pointerLocked = state.pointerLocked;
};

const syncCameraHud = (els, hud, isGameActive) => {
  els.wireframeBtn?.setAttribute('aria-pressed', String(hud.wireframe));
  els.gridBtn?.setAttribute('aria-pressed', String(hud.grid));
  els.rotateBtn?.setAttribute('aria-pressed', String(hud.autoRotate));
  if (els.rotateBtn) els.rotateBtn.disabled = hud.cameraMode === 'fly';

  for (const btn of els.camModeBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hudCamMode === hud.cameraMode));
  }
  // A running game parks the studio camera in orbit, so the fly HUD hides itself.
  if (els.spectatorHud) els.spectatorHud.hidden = hud.cameraMode !== 'fly' || isGameActive();
  if (els.spectatorLockHint) els.spectatorLockHint.hidden = hud.pointerLocked;
  if (els.spectatorSpeedEl) els.spectatorSpeedEl.textContent = `${hud.flySpeed.toFixed(1)}x`;
};

const syncBackdropAndLodHud = (els, hud, activeEntry, state, copy) => {
  for (const btn of els.backdropBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hudBackdrop === hud.backdrop));
  }
  if (els.stage3d) els.stage3d.dataset.viewerBackdrop = hud.backdrop;

  const lods = state.lods?.length ? state.lods : activeEntry?.meta?.lods || [];
  if (els.lodWrap) els.lodWrap.hidden = lods.length === 0;
  for (const btn of els.lodBtns) {
    const mode = btn.dataset.hudLod;
    const available = mode === 'auto' || lods.includes(mode);
    btn.hidden = !available;
    btn.setAttribute('aria-pressed', String(mode === hud.activeLod));
  }
  const isWorld = activeEntry?.domain === 'world';
  if (els.waterWrap) els.waterWrap.hidden = !isWorld;
  for (const btn of els.waterBtns || []) {
    btn.setAttribute('aria-pressed', String(btn.dataset.hudWater === hud.waterStyle));
  }

  const tris = Number.isFinite(state.triangles) ? state.triangles : activeEntry?.meta?.triangles;
  if (els.trisBadge) {
    els.trisBadge.hidden = !Number.isFinite(tris) || tris <= 0;
    if (Number.isFinite(tris) && tris > 0) {
      els.trisBadge.textContent = `${tris.toLocaleString()} ${copy.hudTris || 'tris'}`;
    }
  }
};

const syncMotionHud = (els, hud, state, copy) => {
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
    const norm =
      typeof state.progress === 'number'
        ? state.progress
        : state.duration > 0
          ? (state.time || 0) / state.duration
          : 0;
    els.scrubInput.value = String(Math.round(Math.max(0, Math.min(1, norm)) * 1000));
  }
};

export const syncHudControls = (els, hud, ctx, state = {}) => {
  applyHudStatePatch(hud, state);
  syncCameraHud(els, hud, ctx.gameActive);
  syncBackdropAndLodHud(els, hud, ctx.getActiveEntry(), state, ctx.copy);
  syncMotionHud(els, hud, state, ctx.copy);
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
