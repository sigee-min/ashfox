// The compiled sprite sidecar is the only 9-slice authority; no invented margins.
const normalizeNineSlice = (ns) => {
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return null;
  const { top, right, bottom, left } = ns;
  return [top, right, bottom, left].every(Number.isInteger) ? { top, right, bottom, left } : null;
};

const queryStage2dElements = (root) => ({
  stage: root.querySelector('[data-stage-2d]'),
  canvasWrap: root.querySelector('[data-2d-canvas-wrap]'),
  spriteImg: root.querySelector('[data-inspector-sprite]'),
  tileGrid: root.querySelector('[data-inspector-tile]'),
  tileToggle: root.querySelector('[data-2d-tile-toggle]'),
  gridToggle: root.querySelector('[data-2d-grid]'),
  nineSliceStage: root.querySelector('[data-nineslice-stage]'),
  nineSliceBox: root.querySelector('[data-nineslice-box]'),
  nineSliceWidth: root.querySelector('[data-nineslice-width]'),
  nineSliceHeight: root.querySelector('[data-nineslice-height]'),
  nineSliceSize: root.querySelector('[data-nineslice-size]'),
  nineSliceInsets: root.querySelector('[data-nineslice-insets]'),
  nineSliceHandle: root.querySelector('[data-nineslice-handle]'),
  crosshairStage: root.querySelector('[data-crosshair-stage]'),
  crosshairPreview: root.querySelector('[data-crosshair-preview]'),
  crosshairImg: root.querySelector('[data-crosshair-img]'),
  backdropBtns: [...root.querySelectorAll('[data-2d-backdrop]')],
  zoomBtns: [...root.querySelectorAll('[data-2d-zoom]')],
  crosshairBtns: [...root.querySelectorAll('[data-crosshair-bg]')],
});

const applyBackdropPreset = (els, preset) => {
  if (els.stage) els.stage.dataset.backdrop = preset;
  for (const btn of els.backdropBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset['2dBackdrop'] === preset));
  }
};

const applyZoomFactor = (els, state, factor) => {
  state.zoom = factor;
  const baseW = state.activeEntry?.meta?.width || 32;
  const baseH = state.activeEntry?.meta?.height || 32;
  const pxW = baseW * state.zoom;
  const pxH = baseH * state.zoom;
  if (els.spriteImg) {
    els.spriteImg.style.width = `${pxW}px`;
    els.spriteImg.style.height = `${pxH}px`;
  }
  if (els.tileGrid) {
    els.tileGrid.style.width = `${Math.min(360, pxW * 3)}px`;
    els.tileGrid.style.height = `${Math.min(360, pxH * 3)}px`;
    const cell = Math.floor(Math.min(360, pxW * 3) / 3);
    els.tileGrid.style.backgroundSize = `${cell}px ${cell}px`;
  }
  if (els.canvasWrap) els.canvasWrap.style.setProperty('--pixel-size', `${state.zoom}px`);
  for (const btn of els.zoomBtns) {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset['2dZoom']) === state.zoom));
  }
};

const applyNineSlicePreview = (els, state) => {
  const { nineSliceBox, nineSliceWidth, nineSliceHeight, nineSliceSize, nineSliceInsets } = els;
  if (!nineSliceBox || !state.activeEntry) return;
  const ns = normalizeNineSlice(state.activeEntry.meta?.nineSlice);
  if (!ns) return;
  nineSliceBox.style.width = `${state.nsW}px`;
  nineSliceBox.style.height = `${state.nsH}px`;
  nineSliceBox.style.borderStyle = 'solid';
  nineSliceBox.style.borderColor = 'transparent';
  nineSliceBox.style.borderImageSource = `url("${state.activeEntry.outputHref}")`;
  nineSliceBox.style.borderImageSlice = `${ns.top} ${ns.right} ${ns.bottom} ${ns.left} fill`;
  nineSliceBox.style.borderImageWidth = `${ns.top * 2}px ${ns.right * 2}px ${ns.bottom * 2}px ${ns.left * 2}px`;
  nineSliceBox.style.borderImageRepeat = 'stretch';
  if (nineSliceWidth) nineSliceWidth.value = String(state.nsW);
  if (nineSliceHeight) nineSliceHeight.value = String(state.nsH);
  if (nineSliceSize) nineSliceSize.textContent = `${state.nsW} × ${state.nsH}px`;
  if (nineSliceInsets) {
    nineSliceInsets.textContent = `${ns.top}px / ${ns.right}px / ${ns.bottom}px / ${ns.left}px`;
  }
};

const applyCrosshairTheme = (els, bg) => {
  if (els.crosshairPreview) els.crosshairPreview.dataset.crosshairTheme = bg;
  for (const btn of els.crosshairBtns) {
    btn.setAttribute('aria-pressed', String(btn.dataset.crosshairBg === bg));
  }
};

const bindNineSliceDrag = (handle, state, onResize) => {
  if (!handle) return;
  handle.addEventListener('pointerdown', (startEvent) => {
    startEvent.preventDefault();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const origW = state.nsW;
    const origH = state.nsH;
    const onMove = (moveEvent) => {
      state.nsW = Math.max(80, Math.min(400, Math.round(origW + (moveEvent.clientX - startX) * 2)));
      state.nsH = Math.max(64, Math.min(260, Math.round(origH + (moveEvent.clientY - startY) * 2)));
      onResize();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
};

const bindStage2dEvents = (els, state) => {
  for (const btn of els.backdropBtns) {
    btn.addEventListener('click', () => applyBackdropPreset(els, btn.dataset['2dBackdrop']));
  }
  for (const btn of els.zoomBtns) {
    btn.addEventListener('click', () => applyZoomFactor(els, state, Number(btn.dataset['2dZoom'])));
  }
  for (const btn of els.crosshairBtns) {
    btn.addEventListener('click', () => applyCrosshairTheme(els, btn.dataset.crosshairBg));
  }
  els.gridToggle?.addEventListener('click', () => {
    state.showGrid = !state.showGrid;
    els.gridToggle.setAttribute('aria-pressed', String(state.showGrid));
    els.canvasWrap?.classList.toggle('has-pixel-grid', state.showGrid);
  });
  els.tileToggle?.addEventListener('click', () => {
    state.showTile3x3 = !state.showTile3x3;
    els.tileToggle.setAttribute('aria-pressed', String(state.showTile3x3));
    if (els.spriteImg) els.spriteImg.hidden = state.showTile3x3;
    if (els.tileGrid) els.tileGrid.hidden = !state.showTile3x3;
  });
  els.nineSliceWidth?.addEventListener('input', (e) => {
    state.nsW = Number(e.target.value);
    applyNineSlicePreview(els, state);
  });
  els.nineSliceHeight?.addEventListener('input', (e) => {
    state.nsH = Number(e.target.value);
    applyNineSlicePreview(els, state);
  });
  bindNineSliceDrag(els.nineSliceHandle, state, () => applyNineSlicePreview(els, state));
};

const showStage2dEntry = (els, state, entry, lang) => {
  state.activeEntry = entry;
  if (!els.stage) return;
  els.stage.hidden = false;
  const isTile = entry.domain === 'tile';
  const isNineSlice =
    entry.meta?.spriteProfile === 'ui_9slice' && normalizeNineSlice(entry.meta?.nineSlice) !== null;
  const isCrosshair = entry.meta?.spriteProfile === 'crosshair';
  const label = entry.name?.[lang] || entry.name?.en || entry.id;

  if (els.spriteImg) {
    els.spriteImg.src = entry.outputHref;
    els.spriteImg.alt = label;
  }
  if (els.tileGrid) els.tileGrid.style.backgroundImage = `url("${entry.outputHref}")`;
  if (els.crosshairImg) {
    els.crosshairImg.src = entry.outputHref;
    els.crosshairImg.alt = label;
  }
  if (els.tileToggle) {
    els.tileToggle.hidden = !isTile;
    state.showTile3x3 = isTile;
    els.tileToggle.setAttribute('aria-pressed', String(state.showTile3x3));
  }
  if (els.canvasWrap) els.canvasWrap.hidden = isNineSlice || isCrosshair;
  if (els.spriteImg) els.spriteImg.hidden = isTile || isNineSlice || isCrosshair;
  if (els.tileGrid) els.tileGrid.hidden = !isTile;
  if (els.nineSliceStage) els.nineSliceStage.hidden = !isNineSlice;
  if (els.crosshairStage) els.crosshairStage.hidden = !isCrosshair;

  if (isNineSlice) applyNineSlicePreview(els, state);
  applyZoomFactor(els, state, state.zoom);
};

export const initStage2d = (root) => {
  const els = queryStage2dElements(root);
  const state = {
    activeEntry: null,
    zoom: 4,
    showGrid: false,
    showTile3x3: true,
    nsW: 224,
    nsH: 144,
  };

  bindStage2dEvents(els, state);
  applyBackdropPreset(els, 'checker');
  applyCrosshairTheme(els, 'hud');

  return {
    show: (entry, lang) => showStage2dEntry(els, state, entry, lang),
    hide: () => {
      if (els.stage) els.stage.hidden = true;
    },
  };
};
