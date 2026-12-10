export const NINE_SLICE_PREVIEW_BOUNDS = Object.freeze({
  width: Object.freeze({ min: 80, max: 400, defaultValue: 224 }),
  height: Object.freeze({ min: 64, max: 260, defaultValue: 144 }),
});

export const clampNineSliceAxis = (axis, value) => {
  const bounds = NINE_SLICE_PREVIEW_BOUNDS[axis];
  if (!Number.isFinite(value)) return bounds.defaultValue;
  return Math.max(bounds.min, Math.min(bounds.max, Math.round(value)));
};

// The compiled sprite sidecar is the only 9-slice authority; no invented margins.
export const readNineSliceInsets = (entry) => {
  if (entry.meta?.spriteProfile !== 'ui_9slice') return null;
  const ns = entry.meta.nineSlice;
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

const DEFAULT_BASE_SIZE = 32;
const TILE_REPEAT_COUNT = 3;
const TILE_REPEAT_CAP_PX = 360;

export const computeStage2dLayout = ({
  baseWidth,
  baseHeight,
  zoom,
  showTile3x3 = false,
  repeat = TILE_REPEAT_COUNT,
  maxTileGridPx = TILE_REPEAT_CAP_PX,
}) => {
  const width = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : DEFAULT_BASE_SIZE;
  const height = Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : DEFAULT_BASE_SIZE;
  const requestedZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const spriteWidth = width * requestedZoom;
  const spriteHeight = height * requestedZoom;
  const maxAxis = Math.max(width, height);
  const cappedScale = Math.floor(maxTileGridPx / (maxAxis * repeat));
  const tileScale = Math.max(1, Math.min(requestedZoom, cappedScale));
  const cellWidth = width * tileScale;
  const cellHeight = height * tileScale;
  const gridWidth = cellWidth * repeat;
  const gridHeight = cellHeight * repeat;
  const pixelSize = showTile3x3 ? tileScale : requestedZoom;

  return {
    spriteWidth,
    spriteHeight,
    tileScale,
    cellWidth,
    cellHeight,
    gridWidth,
    gridHeight,
    pixelSize,
  };
};

const applyZoomFactor = (els, state, factor) => {
  state.zoom = factor;
  const layout = computeStage2dLayout({
    baseWidth: state.activeEntry?.meta?.width,
    baseHeight: state.activeEntry?.meta?.height,
    zoom: state.zoom,
    showTile3x3: Boolean(state.activeEntry?.domain === 'tile' && state.showTile3x3),
  });
  if (els.spriteImg) {
    els.spriteImg.style.width = `${layout.spriteWidth}px`;
    els.spriteImg.style.height = `${layout.spriteHeight}px`;
  }
  if (els.tileGrid) {
    els.tileGrid.style.width = `${layout.gridWidth}px`;
    els.tileGrid.style.height = `${layout.gridHeight}px`;
    els.tileGrid.style.backgroundSize = `${layout.cellWidth}px ${layout.cellHeight}px`;
  }
  if (els.canvasWrap) els.canvasWrap.style.setProperty('--pixel-size', `${layout.pixelSize}px`);
  for (const btn of els.zoomBtns) {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset['2dZoom']) === state.zoom));
  }
};

const applyNineSlicePreview = (els, state) => {
  const { nineSliceBox, nineSliceWidth, nineSliceHeight, nineSliceSize, nineSliceInsets } = els;
  if (!nineSliceBox || !state.activeEntry) return;
  const ns = readNineSliceInsets(state.activeEntry);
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
  let drag = null;
  const stop = () => {
    if (!drag) return;
    const { pointerId } = drag;
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onEnd);
    window.removeEventListener('pointercancel', onEnd);
    handle.removeEventListener('lostpointercapture', onEnd);
    if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
  };
  const onMove = (moveEvent) => {
    if (!drag || moveEvent.pointerId !== drag.pointerId) return;
    const { startX, startY, origW, origH } = drag;
    state.nsW = clampNineSliceAxis('width', origW + (moveEvent.clientX - startX) * 2);
    state.nsH = clampNineSliceAxis('height', origH + (moveEvent.clientY - startY) * 2);
    onResize();
  };
  const onEnd = (event) => {
    if (drag && event.pointerId === drag.pointerId) stop();
  };
  handle?.addEventListener('pointerdown', (startEvent) => {
    if (drag) return;
    startEvent.preventDefault();
    handle.setPointerCapture?.(startEvent.pointerId);
    drag = {
      pointerId: startEvent.pointerId,
      startX: startEvent.clientX,
      startY: startEvent.clientY,
      origW: state.nsW,
      origH: state.nsH,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    handle.addEventListener('lostpointercapture', onEnd);
  });
  return stop;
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
    applyZoomFactor(els, state, state.zoom);
  });
  els.nineSliceWidth?.addEventListener('input', (e) => {
    state.nsW = clampNineSliceAxis('width', Number(e.target.value));
    applyNineSlicePreview(els, state);
  });
  els.nineSliceHeight?.addEventListener('input', (e) => {
    state.nsH = clampNineSliceAxis('height', Number(e.target.value));
    applyNineSlicePreview(els, state);
  });
};

const showStage2dEntry = (els, state, entry, lang) => {
  state.activeEntry = entry;
  if (!els.stage) return;
  els.stage.hidden = false;
  const isTile = entry.domain === 'tile';
  const isNineSlice = readNineSliceInsets(entry) !== null;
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
  state.showTile3x3 = isTile;
  if (els.tileToggle) {
    els.tileToggle.hidden = !isTile;
    els.tileToggle.setAttribute('aria-pressed', String(state.showTile3x3));
  }
  if (els.canvasWrap) els.canvasWrap.hidden = isNineSlice || isCrosshair;
  if (els.spriteImg) els.spriteImg.hidden = isTile || isNineSlice || isCrosshair;
  if (els.tileGrid) els.tileGrid.hidden = !isTile;
  if (els.nineSliceStage) els.nineSliceStage.hidden = !isNineSlice;
  if (els.crosshairStage) els.crosshairStage.hidden = !isCrosshair;

  if (isNineSlice) applyNineSlicePreview(els, state);
  else if (els.nineSliceInsets) els.nineSliceInsets.textContent = '';
  applyZoomFactor(els, state, state.zoom);
};

export const initStage2d = (root) => {
  const els = queryStage2dElements(root);
  const state = {
    activeEntry: null,
    zoom: 4,
    showGrid: false,
    showTile3x3: true,
    nsW: NINE_SLICE_PREVIEW_BOUNDS.width.defaultValue,
    nsH: NINE_SLICE_PREVIEW_BOUNDS.height.defaultValue,
  };

  bindStage2dEvents(els, state);
  const stopDrag = bindNineSliceDrag(els.nineSliceHandle, state, () =>
    applyNineSlicePreview(els, state),
  );
  applyBackdropPreset(els, 'checker');
  applyCrosshairTheme(els, 'hud');

  return {
    show: (entry, lang) => {
      stopDrag();
      showStage2dEntry(els, state, entry, lang);
    },
    hide: () => {
      stopDrag();
      if (els.stage) els.stage.hidden = true;
    },
  };
};
