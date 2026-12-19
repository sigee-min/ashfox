import { initInspector } from './inspector.js';
import { initStage2d } from './stage2d.js';
import { initStageAudio } from './stageAudio.js';
import { is2dDomain, is3dDomain } from './state.js';
import { bindStageEvents, handleStageShortcut } from './stage/events.js';
import { createHudState, syncHudControls } from './stage/hud.js';
import { createStage3dController } from './stage/stage3d.js';

export const initStage = (root, options) => {
  const q = (s) => root.querySelector(s);
  const qa = (s) => [...root.querySelectorAll(s)];
  const els = {
    stageEl: q('[data-studio-stage]'),
    backBtn: q('[data-studio-back]'),
    prevBtn: q('[data-studio-step="-1"]'),
    nextBtn: q('[data-studio-step="1"]'),
    positionEl: q('[data-studio-position]'),
    stage3d: q('[data-stage-3d]'),
    host3d: q('[data-inspector-3d]'),
    loadingEl: q('[data-stage-loading]'),
    progressBarEl: q('[data-stage-progress]'),
    wireframeBtn: q('[data-hud-wireframe]'),
    gridBtn: q('[data-hud-grid]'),
    rotateBtn: q('[data-hud-rotate]'),
    backdropBtns: qa('[data-hud-backdrop]'),
    camModeBtns: qa('[data-hud-cam-mode]'),
    camBtns: qa('[data-hud-cam]'),
    spectatorHud: q('[data-spectator-hud]'),
    spectatorLockHint: q('[data-spectator-lock-hint]'),
    spectatorSpeedEl: q('[data-spectator-speed]'),
    lodWrap: q('[data-hud-lod-wrap]'),
    lodBtns: qa('[data-hud-lod]'),
    trisBadge: q('[data-hud-tris]'),
    fullscreenBtn: q('[data-hud-fullscreen]'),
    hudMenu: q('[data-hud-menu]'),
    motionBar: q('[data-motion-bar]'),
    motionClipsEl: q('[data-motion-clips]'),
    motionPlayBtn: q('[data-motion-play]'),
    speedBtns: qa('[data-motion-speed]'),
    scrubInput: q('[data-motion-scrub]'),
    vfxReplayBtn: q('[data-vfx-replay]'),
  };
  const { lang, copy, onBack, onStep, onFilterTag } = options;
  let activeEntry = null;
  const hud = createHudState();
  const stage2d = initStage2d(root);
  const stageAudio = initStageAudio(root, copy);
  const inspector = initInspector(root, { lang, copy, onFilterTag });
  const syncHud = (state) => syncHudControls(els, hud, { copy }, state);
  const stage3d = createStage3dController(els, hud, syncHud, () => activeEntry, copy);
  const hideAll = () => {
    stage3d.stop();
    stage2d.hide();
    stageAudio.hide();
  };

  bindStageEvents(els, stage3d, hud, { onBack, onStep });

  return {
    setActive: (isActiveMode) => {
      if (!isActiveMode) activeEntry = null;
      if (els.stageEl) els.stageEl.hidden = !isActiveMode;
      if (!isActiveMode) hideAll();
    },
    setPosition: (index, total) => {
      if (els.positionEl) els.positionEl.textContent = total ? `${index} / ${total}` : '';
      for (const btn of [els.prevBtn, els.nextBtn]) if (btn) btn.disabled = total < 2;
    },
    showAsset: (entry) => {
      activeEntry = entry;
      if (!entry) return;
      hideAll();
      if (els.stage3d) els.stage3d.hidden = !is3dDomain(entry.domain);
      if (is3dDomain(entry.domain)) void stage3d.load(entry);
      else if (is2dDomain(entry.domain)) stage2d.show(entry, lang);
      else stageAudio.show(entry);
      void inspector.render(entry);
    },
    handleShortcut: (e) => handleStageShortcut(e, { activeEntry, els, hud, stage3d, stageAudio }),
    isFlyMode: () =>
      Boolean(activeEntry && is3dDomain(activeEntry.domain)) &&
      (hud.cameraMode === 'fly' || Boolean(document.pointerLockElement)),
  };
};
