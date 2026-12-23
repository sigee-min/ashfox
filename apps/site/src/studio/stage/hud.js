export const createHudState = () => ({
  wireframe: false,
  grid: false,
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
  time: 0,
  duration: 0,
  cameraMode: 'orbit',
  flySpeed: 1,
  pointerLocked: false,
});

const syncOptions = (select, values, label) => {
  const signature = values.join();
  if (select.dataset.options === signature) return;
  select.dataset.options = signature;
  select.replaceChildren(...values.map((value) => new Option(label(value), value)));
};

export const playLabel = (playing, copy) =>
  playing ? `❚❚ ${copy.motionPause}` : `▶ ${copy.motionPlay}`;

export const syncHudControls = (els, hud, copy, patch) => {
  // A viewer snapshot replaces every HUD field; an explicit partial update retains the rest.
  for (const key of Object.keys(hud)) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined) hud[key] = patch[key];
  }
  const flying = hud.cameraMode === 'fly';
  for (const [btn, on] of [
    [els.wireframeBtn, hud.wireframe],
    [els.gridBtn, hud.grid],
    [els.rotateBtn, hud.autoRotate],
    [els.flyBtn, flying],
  ])
    btn.setAttribute('aria-pressed', String(on));
  els.rotateBtn.disabled = flying;
  els.backdropSelect.value = hud.backdrop;

  els.lodSelect.parentElement.hidden = hud.availableLods.length < 2;
  for (const option of els.lodSelect.options)
    option.hidden = option.value !== 'auto' && !hud.availableLods.includes(option.value);
  els.lodSelect.value = hud.lodMode;
  els.caption.hidden = !(hud.triangles > 0);
  const triangles = copy.factTriangles.replace('{count}', hud.triangles.toLocaleString('en'));
  els.caption.textContent = flying ? `${triangles} · ${hud.flySpeed.toFixed(1)}×` : triangles;

  els.motionBar.hidden = hud.clips.length === 0;
  els.clipSelect.parentElement.hidden = hud.clips.length < 2;
  syncOptions(els.clipSelect, hud.clips, (clip) => clip.replaceAll('_', ' '));
  if (hud.activeClip) els.clipSelect.value = hud.activeClip;
  els.playBtn.setAttribute('aria-pressed', String(hud.playing));
  els.playBtn.textContent = playLabel(hud.playing, copy);
  els.speedSelect.value = String(hud.speed);
  els.timeEl.textContent = `${hud.time.toFixed(1)} / ${hud.duration.toFixed(1)} s`;
  if (document.activeElement !== els.scrubInput || hud.playing)
    els.scrubInput.value = String(Math.round(Math.max(0, Math.min(1, hud.progress)) * 1000));
};
