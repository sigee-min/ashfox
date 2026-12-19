import {
  clampNineSliceAxis,
  computeStage2dLayout,
  NINE_SLICE_PREVIEW_BOUNDS,
} from './spriteLayout.js';
export const readNineSliceInsets = (entry) => {
  if (entry.meta?.spriteProfile !== 'ui_9slice') return null;
  const ns = entry.meta.nineSlice;
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return null;
  const { top, right, bottom, left } = ns;
  return [top, right, bottom, left].every(Number.isInteger) ? { top, right, bottom, left } : null;
};

const setPressedGroup = (buttons, attr, active) => {
  for (const btn of buttons) btn.setAttribute('aria-pressed', String(btn.dataset[attr] === active));
};

const bindNineSliceDrag = (handle, state, onResize) => {
  let drag = null;
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    state.nsW = clampNineSliceAxis('width', drag.origW + (e.clientX - drag.startX) * 2);
    state.nsH = clampNineSliceAxis('height', drag.origH + (e.clientY - drag.startY) * 2);
    onResize();
  };
  const stop = () => {
    if (!drag) return;
    const { pointerId } = drag;
    drag = null;
    for (const [t, evt, fn] of [
      [window, 'pointermove', onMove],
      [window, 'pointerup', onEnd],
      [window, 'pointercancel', onEnd],
      [handle, 'lostpointercapture', onEnd],
    ])
      t.removeEventListener(evt, fn);
    if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
  };
  const onEnd = (e) => {
    if (drag && e.pointerId === drag.pointerId) stop();
  };
  handle?.addEventListener('pointerdown', (e) => {
    if (drag) return;
    e.preventDefault();
    handle.setPointerCapture?.(e.pointerId);
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origW: state.nsW,
      origH: state.nsH,
    };
    for (const [t, evt, fn] of [
      [window, 'pointermove', onMove],
      [window, 'pointerup', onEnd],
      [window, 'pointercancel', onEnd],
      [handle, 'lostpointercapture', onEnd],
    ])
      t.addEventListener(evt, fn);
  });
  return stop;
};

export const initStage2d = (root) => {
  const q = (s) => root.querySelector(s);
  const qa = (s) => [...root.querySelectorAll(s)];
  const els = {
    stage: q('[data-stage-2d]'),
    canvasWrap: q('[data-2d-canvas-wrap]'),
    spriteImg: q('[data-inspector-sprite]'),
    tileGrid: q('[data-inspector-tile]'),
    tileToggle: q('[data-2d-tile-toggle]'),
    gridToggle: q('[data-2d-grid]'),
    canvasControls: qa('[data-2d-canvas-controls]'),
    nineSliceStage: q('[data-nineslice-stage]'),
    nineSliceBox: q('[data-nineslice-box]'),
    nineSliceWidth: q('[data-nineslice-width]'),
    nineSliceHeight: q('[data-nineslice-height]'),
    nineSliceSize: q('[data-nineslice-size]'),
    nineSliceInsets: q('[data-nineslice-insets]'),
    nineSliceHandle: q('[data-nineslice-handle]'),
    crosshairStage: q('[data-crosshair-stage]'),
    crosshairPreview: q('[data-crosshair-preview]'),
    crosshairImg: q('[data-crosshair-img]'),
    backdropBtns: qa('[data-2d-backdrop]'),
    zoomBtns: qa('[data-2d-zoom]'),
    crosshairBtns: qa('[data-crosshair-bg]'),
  };
  const state = {
    activeEntry: null,
    mode: null,
    zoom: 4,
    showGrid: false,
    showTile3x3: false,
    nsW: NINE_SLICE_PREVIEW_BOUNDS.width.defaultValue,
    nsH: NINE_SLICE_PREVIEW_BOUNDS.height.defaultValue,
  };
  const layoutAt = (zoom) =>
    computeStage2dLayout({
      baseWidth: state.activeEntry?.meta?.width,
      baseHeight: state.activeEntry?.meta?.height,
      zoom,
      showTile3x3: state.showTile3x3,
    });
  const applyZoom = (factor) => {
    if (!state.mode?.canvas) return;
    state.zoom = factor;
    const l = layoutAt(factor);
    if (els.spriteImg) {
      els.spriteImg.style.width = `${l.spriteWidth}px`;
      els.spriteImg.style.height = `${l.spriteHeight}px`;
    }
    if (els.tileGrid) {
      els.tileGrid.style.width = `${l.gridWidth}px`;
      els.tileGrid.style.height = `${l.gridHeight}px`;
      els.tileGrid.style.backgroundSize = `${l.cellWidth}px ${l.cellHeight}px`;
    }
    els.canvasWrap?.style.setProperty('--pixel-size', `${l.pixelSize}px`);
    for (const btn of els.zoomBtns) {
      const z = Number(btn.dataset['2dZoom']);
      // Repeated tiles may cap multiple zoom presets to the same visible scale.
      btn.disabled = z !== factor && layoutAt(z).pixelSize === l.pixelSize;
      btn.setAttribute('aria-pressed', String(z === factor));
    }
  };
  const applyNineSlice = () => {
    const ns = state.activeEntry && readNineSliceInsets(state.activeEntry);
    if (!els.nineSliceBox || !ns) return;
    const s = els.nineSliceBox.style;
    s.width = `${state.nsW}px`;
    s.height = `${state.nsH}px`;
    s.borderStyle = 'solid';
    s.borderColor = 'transparent';
    s.borderImageSource = `url("${state.activeEntry.outputHref}")`;
    s.borderImageSlice = `${ns.top} ${ns.right} ${ns.bottom} ${ns.left} fill`;
    s.borderImageWidth = `${ns.top * 2}px ${ns.right * 2}px ${ns.bottom * 2}px ${ns.left * 2}px`;
    s.borderImageRepeat = 'stretch';
    if (els.nineSliceWidth) els.nineSliceWidth.value = String(state.nsW);
    if (els.nineSliceHeight) els.nineSliceHeight.value = String(state.nsH);
    if (els.nineSliceSize) els.nineSliceSize.textContent = `${state.nsW} × ${state.nsH}px`;
    if (els.nineSliceInsets)
      els.nineSliceInsets.textContent = `${ns.top}px / ${ns.right}px / ${ns.bottom}px / ${ns.left}px`;
  };
  const syncCanvas = () => {
    els.tileToggle?.setAttribute('aria-pressed', String(state.showTile3x3));
    if (els.spriteImg) els.spriteImg.hidden = !state.mode.canvas || state.showTile3x3;
    if (els.tileGrid) els.tileGrid.hidden = !state.showTile3x3;
  };
  const setBackdrop = (preset) => {
    if (els.stage) els.stage.dataset.backdrop = preset;
    setPressedGroup(els.backdropBtns, '2dBackdrop', preset);
  };
  const setCrosshairBg = (bg) => {
    if (els.crosshairPreview) els.crosshairPreview.dataset.crosshairTheme = bg;
    setPressedGroup(els.crosshairBtns, 'crosshairBg', bg);
  };

  for (const btn of els.backdropBtns)
    btn.addEventListener('click', () => setBackdrop(btn.dataset['2dBackdrop']));
  for (const btn of els.zoomBtns)
    btn.addEventListener('click', () => !btn.disabled && applyZoom(Number(btn.dataset['2dZoom'])));
  for (const btn of els.crosshairBtns)
    btn.addEventListener('click', () => setCrosshairBg(btn.dataset.crosshairBg));
  els.gridToggle?.addEventListener('click', () => {
    if (!state.mode?.canvas) return;
    state.showGrid = !state.showGrid;
    els.gridToggle.setAttribute('aria-pressed', String(state.showGrid));
    els.canvasWrap?.classList.toggle('has-pixel-grid', state.showGrid);
  });
  els.tileToggle?.addEventListener('click', () => {
    if (!state.mode?.tile) return;
    state.showTile3x3 = !state.showTile3x3;
    syncCanvas();
    applyZoom(state.zoom);
  });
  for (const [el, axis] of [
    [els.nineSliceWidth, 'width'],
    [els.nineSliceHeight, 'height'],
  ]) {
    el?.addEventListener('input', (e) => {
      state[axis === 'width' ? 'nsW' : 'nsH'] = clampNineSliceAxis(axis, Number(e.target.value));
      applyNineSlice();
    });
  }

  const stopDrag = bindNineSliceDrag(els.nineSliceHandle, state, applyNineSlice);
  setBackdrop('checker');
  setCrosshairBg('hud');

  return {
    show: (entry, lang) => {
      stopDrag();
      state.activeEntry = entry;
      if (!els.stage) return;
      els.stage.hidden = false;
      const mode = readNineSliceInsets(entry)
        ? { canvas: false, tile: false, nineSlice: true, crosshair: false }
        : entry.meta?.spriteProfile === 'crosshair'
          ? { canvas: false, tile: false, nineSlice: false, crosshair: true }
          : { canvas: true, tile: entry.domain === 'tile', nineSlice: false, crosshair: false };
      state.mode = mode;
      state.showTile3x3 = mode.tile;
      for (const group of els.canvasControls) group.hidden = !mode.canvas;
      if (els.tileToggle) els.tileToggle.hidden = !mode.tile;
      if (els.canvasWrap) els.canvasWrap.hidden = !mode.canvas;
      if (els.nineSliceStage) els.nineSliceStage.hidden = !mode.nineSlice;
      if (els.crosshairStage) els.crosshairStage.hidden = !mode.crosshair;
      syncCanvas();
      const label = entry.name?.[lang] || entry.name?.en || entry.id;
      const rendering = entry.meta?.spriteFilter === 'nearest' ? 'pixelated' : 'auto';
      for (const el of [els.spriteImg, els.tileGrid, els.nineSliceBox, els.crosshairImg])
        if (el) el.style.imageRendering = rendering;
      for (const img of [els.spriteImg, els.crosshairImg]) {
        if (img) {
          img.src = entry.outputHref;
          img.alt = label;
        }
      }
      if (els.tileGrid) els.tileGrid.style.backgroundImage = `url("${entry.outputHref}")`;
      if (mode.nineSlice) applyNineSlice();
      else if (els.nineSliceInsets) els.nineSliceInsets.textContent = '';
      applyZoom(state.zoom);
    },
    hide: () => {
      stopDrag();
      state.mode = null;
      if (els.stage) els.stage.hidden = true;
    },
  };
};
