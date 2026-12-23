import { initInspector } from './inspector.js';
import { initStage2d } from './stage2d.js';
import { initStageAudio } from './stageAudio.js';
import { is2dDomain, is3dDomain } from './state.js';
import { bindStageEvents, handleStageShortcut } from './stage/events.js';
import { createHudState, syncHudControls } from './stage/hud.js';
import { createStage3dController } from './stage/stage3d.js';

const queryStageElements = (root) => {
  const q = (s) => root.querySelector(s);
  return {
    stageEl: q('[data-studio-stage]'),
    screen: q('[data-detail-stage]'),
    nav: q('[data-detail-nav]'),
    bar: q('[data-stage-bar]'),
    openBtn: q('[data-stage-open]'),
    backBtn: q('[data-studio-back]'),
    prevBtn: q('[data-studio-step="-1"]'),
    nextBtn: q('[data-studio-step="1"]'),
    positionEl: q('[data-studio-position]'),
    stage3d: q('[data-stage-3d]'),
    host3d: q('[data-inspector-3d]'),
    poster: q('[data-stage-poster]'),
    loadingEl: q('[data-stage-loading]'),
    progressBarEl: q('[data-stage-progress]'),
    errorEl: q('[data-stage-error]'),
    retryBtn: q('[data-stage-retry]'),
    bar3d: q('[data-hud-3d]'),
    viewSelect: q('[data-hud-cam]'),
    flyBtn: q('[data-hud-fly]'),
    rotateBtn: q('[data-hud-rotate]'),
    gridBtn: q('[data-hud-grid]'),
    wireframeBtn: q('[data-hud-wireframe]'),
    backdropSelect: q('[data-hud-backdrop]'),
    lodSelect: q('[data-hud-lod]'),
    fullscreenBtns: [...root.querySelectorAll('[data-hud-fullscreen]')],
    flyHint: q('[data-spectator-hud]'),
    caption: q('[data-hud-tris]'),
    motionBar: q('[data-motion-bar]'),
    playBtn: q('[data-motion-play]'),
    clipSelect: q('[data-motion-clip]'),
    speedSelect: q('[data-motion-speed]'),
    scrubInput: q('[data-motion-scrub]'),
    timeEl: q('[data-motion-time]'),
  };
};

export const initStage = (root, { copy, onOpen, onBack, onStep, onFilterTag }) => {
  const els = queryStageElements(root);
  const lang = root.dataset.locale;
  let shown = null;
  let opened = false;
  const hud = createHudState();
  const stage2d = initStage2d(root);
  const stageAudio = initStageAudio(root, copy);
  const inspector = initInspector(root, { lang, copy, onFilterTag });
  const stage3d = createStage3dController(els, hud, (state) =>
    syncHudControls(els, hud, copy, state),
  );

  bindStageEvents(els, stage3d, hud, {
    onBack,
    onStep,
    onOpen: () => onOpen(shown.id),
  });

  return {
    setPosition: (index, total) => {
      els.positionEl.textContent = index ? `${index} / ${total}` : '';
      for (const btn of [els.prevBtn, els.nextBtn]) btn.disabled = total < (index ? 2 : 1);
    },
    /** Shows one asset. Opened, it comes alive with its controls; closed, it is a picture. */
    show: (entry, open) => {
      if (entry === shown && open === opened) return;
      const is3d = is3dDomain(entry.domain);
      const changed = entry !== shown;
      shown = entry;
      opened = open;
      stage3d.stop();
      stage2d.hide();
      stageAudio.hide();
      els.stageEl.hidden = false;
      els.nav.hidden = els.bar.hidden = !open;
      els.openBtn.hidden = open;
      els.openBtn.textContent = is3d ? copy.studioOpen3d : copy.studioOpen;
      els.stage3d.hidden = els.bar3d.hidden = !is3d;
      els.motionBar.hidden = true;
      if (is3d) {
        stage3d.showPoster(entry);
        if (open) void stage3d.load(entry);
      } else if (is2dDomain(entry.domain)) stage2d.show(entry, lang);
      else stageAudio.show(entry);
      if (changed) inspector.render(entry);
      if (open) inspector.announce();
    },
    focus: () => {
      els.stageEl.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: 'instant' });
    },
    handleShortcut: (e) => opened && handleStageShortcut(e, { shown, els, stageAudio }),
    isFlyMode: () => opened && is3dDomain(shown.domain) && hud.cameraMode === 'fly',
  };
};
