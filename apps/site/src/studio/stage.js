import { initInspector } from './inspector.js';
import { initStage2d } from './stage2d.js';
import { initStageAudio } from './stageAudio.js';
import { is2dDomain, is3dDomain } from './state.js';
import {
  bindHudEvents,
  bindMotionEvents,
  bindMenuDismiss,
  bindNavEvents,
  handleStageShortcut,
} from './stage/events.js';
import { createHudState, syncHudControls } from './stage/hud.js';
import { createStage3dController } from './stage/stage3d.js';

const queryStageElements = (root) => ({
  stageEl: root.querySelector('[data-studio-stage]'),
  backBtn: root.querySelector('[data-studio-back]'),
  prevBtn: root.querySelector('[data-studio-step="-1"]'),
  nextBtn: root.querySelector('[data-studio-step="1"]'),
  positionEl: root.querySelector('[data-studio-position]'),
  stage3d: root.querySelector('[data-stage-3d]'),
  host3d: root.querySelector('[data-inspector-3d]'),
  loadingEl: root.querySelector('[data-stage-loading]'),
  progressBarEl: root.querySelector('[data-stage-progress]'),
  wireframeBtn: root.querySelector('[data-hud-wireframe]'),
  gridBtn: root.querySelector('[data-hud-grid]'),
  rotateBtn: root.querySelector('[data-hud-rotate]'),
  backdropBtns: [...root.querySelectorAll('[data-hud-backdrop]')],
  camModeBtns: [...root.querySelectorAll('[data-hud-cam-mode]')],
  camBtns: [...root.querySelectorAll('[data-hud-cam]')],
  spectatorHud: root.querySelector('[data-spectator-hud]'),
  spectatorLockHint: root.querySelector('[data-spectator-lock-hint]'),
  spectatorSpeedEl: root.querySelector('[data-spectator-speed]'),
  lodWrap: root.querySelector('[data-hud-lod-wrap]'),
  lodBtns: [...root.querySelectorAll('[data-hud-lod]')],
  trisBadge: root.querySelector('[data-hud-tris]'),
  fullscreenBtn: root.querySelector('[data-hud-fullscreen]'),
  hudMenu: root.querySelector('[data-hud-menu]'),
  motionBar: root.querySelector('[data-motion-bar]'),
  motionClipsEl: root.querySelector('[data-motion-clips]'),
  motionPlayBtn: root.querySelector('[data-motion-play]'),
  speedBtns: [...root.querySelectorAll('[data-motion-speed]')],
  scrubInput: root.querySelector('[data-motion-scrub]'),
  vfxReplayBtn: root.querySelector('[data-vfx-replay]'),
});

const setStageActive = (els, stages, isActiveMode) => {
  if (els.stageEl) els.stageEl.hidden = !isActiveMode;
  if (isActiveMode) return;
  stages.stage3d.stop();
  stages.stage2d.hide();
  stages.stageAudio.hide();
};

const setStagePosition = (els, index, total) => {
  if (els.positionEl) els.positionEl.textContent = total ? `${index} / ${total}` : '';
  for (const btn of [els.prevBtn, els.nextBtn]) if (btn) btn.disabled = total < 2;
};

const showStageAsset = (els, stages, entry, lang) => {
  if (is3dDomain(entry.domain)) {
    stages.stage2d.hide();
    stages.stageAudio.hide();
    void stages.stage3d.load(entry);
  } else if (is2dDomain(entry.domain)) {
    stages.stage3d.stop();
    if (els.stage3d) els.stage3d.hidden = true;
    stages.stageAudio.hide();
    stages.stage2d.show(entry, lang);
  } else {
    stages.stage3d.stop();
    if (els.stage3d) els.stage3d.hidden = true;
    stages.stage2d.hide();
    stages.stageAudio.show(entry);
  }
  void stages.inspector.render(entry);
};

const createStages = (root, els, options, getActiveEntry) => {
  const { lang, copy, onFilterTag } = options;
  const hud = createHudState();
  const stage2d = initStage2d(root);
  const stageAudio = initStageAudio(root, copy);
  const inspector = initInspector(root, { lang, copy, onFilterTag });
  const syncHud = (state) => syncHudControls(els, hud, { copy, getActiveEntry }, state);
  const stage3d = createStage3dController(els, hud, syncHud, getActiveEntry, copy);
  return { hud, stage2d, stage3d, stageAudio, inspector, syncHud };
};

export const initStage = (root, options) => {
  const { lang, onBack, onStep } = options;
  const els = queryStageElements(root);
  let activeEntry = null;
  const stages = createStages(root, els, options, () => activeEntry);
  const { hud, stage3d, stageAudio, syncHud } = stages;

  bindNavEvents(els, { onBack, onStep });
  bindMenuDismiss(els.hudMenu);
  bindHudEvents(els, stage3d, hud, syncHud);
  bindMotionEvents(els, stage3d, hud, syncHud);

  return {
    setActive: (isActiveMode) => {
      if (!isActiveMode) activeEntry = null;
      setStageActive(els, stages, isActiveMode);
    },
    setPosition: (index, total) => setStagePosition(els, index, total),
    showAsset: (entry) => {
      activeEntry = entry;
      if (entry) showStageAsset(els, stages, entry, lang);
    },
    handleShortcut: (e) => handleStageShortcut(e, { activeEntry, els, hud, stage3d, stageAudio }),
    isFlyMode: () =>
      Boolean(activeEntry && is3dDomain(activeEntry.domain)) &&
      (hud.cameraMode === 'fly' || Boolean(document.pointerLockElement)),
  };
};
