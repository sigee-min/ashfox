import { initGameBar } from './gameBar.js';
import { initInspector } from './inspector.js';
import { initStage2d } from './stage2d.js';
import { initStageAudio } from './stageAudio.js';
import { is2dDomain, is3dDomain } from './state.js';
import { initStdlibStage } from './stdlibStage.js';
import {
  bindHudEvents,
  bindMotionEvents,
  bindRailEvents,
  handleWorkbenchShortcut,
} from './workbench/events.js';
import { createHudState, syncHudControls } from './workbench/hud.js';
import { createStage3dController } from './workbench/stage3d.js';

const queryWorkbenchElements = (root) => ({
  workbenchEl: root.querySelector('[data-studio-workbench]'),
  listEl: root.querySelector('[data-studio-list]'),
  railTitleEl: root.querySelector('[data-rail-title]'),
  railRows: [...root.querySelectorAll('[data-catalog-row]')],
  railEmptyEl: root.querySelector('[data-rail-empty]'),
  railEmptyTitleEl: root.querySelector('[data-rail-empty-title]'),
  railResetBtn: root.querySelector('[data-reset-filters]'),
  railToggleBtn: root.querySelector('[data-rail-toggle]'),
  inspectorToggleBtn: root.querySelector('[data-inspector-toggle]'),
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
  waterWrap: root.querySelector('[data-hud-water-wrap]'),
  waterBtns: [...root.querySelectorAll('[data-hud-water]')],
  trisBadge: root.querySelector('[data-hud-tris]'),
  fullscreenBtn: root.querySelector('[data-hud-fullscreen]'),
  motionBar: root.querySelector('[data-motion-bar]'),
  motionClipsEl: root.querySelector('[data-motion-clips]'),
  motionPlayBtn: root.querySelector('[data-motion-play]'),
  speedBtns: [...root.querySelectorAll('[data-motion-speed]')],
  scrubInput: root.querySelector('[data-motion-scrub]'),
  vfxReplayBtn: root.querySelector('[data-vfx-replay]'),
});

const syncSelectedRailRow = (railRows, listEl, entryId) => {
  for (const row of railRows) {
    const selected = row.dataset.catalogRow === entryId;
    row.setAttribute('aria-selected', String(selected));
    if (!selected || row.hidden || !listEl) continue;
    const rowTop = row.offsetTop - listEl.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < listEl.scrollTop) listEl.scrollTop = Math.max(0, rowTop - 6);
    else if (rowBottom > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = rowBottom - listEl.clientHeight + 6;
    }
  }
};

const updateWorkbenchList = (els, stages, visibleIds, isActiveMode, source, copy) => {
  if (els.workbenchEl) els.workbenchEl.hidden = !isActiveMode;
  const isStdlib = source === 'stdlib';
  if (els.railTitleEl) {
    els.railTitleEl.textContent = isStdlib
      ? copy.studioSourceStdlib || 'std/ Library'
      : copy.studioListLabel || 'Asset list';
  }
  if (els.railEmptyTitleEl) {
    els.railEmptyTitleEl.textContent = isStdlib
      ? copy.stdlibEmptyTitle || 'No matching std/ modules'
      : copy.studioEmptyTitle || 'No matching assets';
  }
  if (els.listEl) els.listEl.hidden = isStdlib;

  let visibleCount = 0;
  if (isStdlib) {
    visibleCount = stages.stdlibStage.updateRail(visibleIds, isActiveMode);
  } else {
    stages.stdlibStage.updateRail(visibleIds, false);
    for (const row of els.railRows) {
      const show = visibleIds.has(row.dataset.catalogRow);
      row.hidden = !show;
      if (show) visibleCount += 1;
    }
  }
  if (els.railEmptyEl) els.railEmptyEl.hidden = visibleCount > 0;
  if (!isActiveMode) {
    stages.stage3d.stop();
    stages.stageAudio.hide();
    if (!isStdlib) stages.stdlibStage.hide();
  }
};

const showWorkbenchAsset = (els, stages, entry, lang) => {
  stages.stdlibStage.hide();
  syncSelectedRailRow(els.railRows, els.listEl, entry.id);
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

const showWorkbenchStdlib = (els, stages, entry) => {
  stages.stage3d.stop();
  if (els.stage3d) els.stage3d.hidden = true;
  stages.stage2d.hide();
  stages.stageAudio.hide();
  stages.stdlibStage.show(entry);
  stages.inspector.renderStdlibSource(entry);
};

const createStages = (root, els, options, getActiveEntry) => {
  const { lang, copy, catalogIndex, onSelectStd, onJumpAsset, onFilterTag } = options;
  const hud = createHudState();
  const stage2d = initStage2d(root);
  const stageAudio = initStageAudio(root, copy);
  const stdlibStage = initStdlibStage(root, { lang, copy, catalogIndex, onSelectStd, onJumpAsset });
  const inspector = initInspector(root, { lang, copy, onFilterTag });
  let stage3d;
  let gameBar;
  const gameActive = () =>
    Boolean(gameBar?.isActive() || els.host3d?.hasAttribute('data-game-active'));
  const syncHud = (state) => syncHudControls(els, hud, { copy, gameActive, getActiveEntry }, state);
  gameBar = initGameBar(root, {
    lang,
    copy,
    stage3d: els.stage3d,
    getController: () => stage3d.state.controller,
    onActiveChange: () => syncHud(),
  });
  stage3d = createStage3dController(els, hud, gameBar, syncHud, getActiveEntry);
  return { hud, stage2d, stage3d, stageAudio, stdlibStage, inspector, gameActive, syncHud };
};

export const initWorkbench = (root, options) => {
  const { lang, copy, onSelectAsset, onResetFilters } = options;
  const els = queryWorkbenchElements(root);
  let activeEntry = null;
  const stages = createStages(root, els, options, () => activeEntry);
  const { hud, stage3d, stageAudio, stdlibStage, gameActive, syncHud } = stages;

  bindRailEvents(els, { onSelectAsset, onResetFilters });
  bindHudEvents(els, stage3d, hud, syncHud);
  bindMotionEvents(els, stage3d, hud, syncHud);

  return {
    populateStdlibRail: stdlibStage.populateRail,
    updateList: (visibleIds, isActiveMode, source = 'showcase') =>
      updateWorkbenchList(els, stages, visibleIds, isActiveMode, source, copy),
    showAsset: (entry) => {
      activeEntry = entry;
      if (entry) showWorkbenchAsset(els, stages, entry, lang);
    },
    showStdlib: (entry) => {
      activeEntry = null;
      if (entry) showWorkbenchStdlib(els, stages, entry);
    },
    handleShortcut: (e) =>
      handleWorkbenchShortcut(e, { activeEntry, els, hud, stage3d, stageAudio, gameActive }),
    isFlyMode: () =>
      Boolean(activeEntry && is3dDomain(activeEntry.domain)) &&
      (hud.cameraMode === 'fly' || Boolean(document.pointerLockElement) || gameActive()),
  };
};
