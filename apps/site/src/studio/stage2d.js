import { entryName } from './facts.js';
import { clampNineSliceAxis, fitZoom, NINE_SLICE_PREVIEW_BOUNDS } from './spriteLayout.js';

const bindNineSliceDrag = (handle, state, onResize) => {
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    drag = {
      x: e.clientX,
      y: e.clientY,
      width: state.width,
      height: state.height,
    };
  });
  // The box is centered, so it grows by twice the distance the corner moves.
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    onResize('width', drag.width + (e.clientX - drag.x) * 2);
    onResize('height', drag.height + (e.clientY - drag.y) * 2);
  });
  handle.addEventListener('lostpointercapture', () => (drag = null));
};

export const initStage2d = (root) => {
  const q = (s) => root.querySelector(s);
  const els = {
    stage: q('[data-stage-2d]'),
    bar: q('[data-2d-bar]'),
    canvasWrap: q('[data-2d-canvas-wrap]'),
    spriteImg: q('[data-inspector-sprite]'),
    tileGrid: q('[data-inspector-tile]'),
    tileToggle: q('[data-2d-tile-toggle]'),
    gridToggle: q('[data-2d-grid]'),
    canvasControls: [...root.querySelectorAll('[data-2d-canvas-controls]')],
    zoomBtns: [...root.querySelectorAll('[data-2d-zoom]')],
    backdropSelect: q('[data-2d-backdrop]'),
    nineSliceBox: q('[data-nineslice-box]'),
    nineSliceControls: q('[data-nineslice-controls]'),
    nineSliceSize: q('[data-nineslice-size]'),
    nineSliceHandle: q('[data-nineslice-handle]'),
    width: q('[data-nineslice-width]'),
    height: q('[data-nineslice-height]'),
  };
  const box = {
    width: NINE_SLICE_PREVIEW_BOUNDS.width.defaultValue,
    height: NINE_SLICE_PREVIEW_BOUNDS.height.defaultValue,
  };
  let picture = { width: 1, height: 1 };
  let repeated = false;

  const applyZoom = (zoom) => {
    const [width, height] = [picture.width * zoom, picture.height * zoom];
    els.spriteImg.style.width = `${width}px`;
    els.tileGrid.style.backgroundSize = `${width}px ${height}px`;
    els.canvasWrap.style.setProperty('--pixel-size', `${zoom}px`);
    for (const btn of els.zoomBtns)
      btn.setAttribute('aria-pressed', String(Number(btn.dataset['2dZoom']) === zoom));
  };
  const setRepeated = (next) => {
    repeated = next;
    els.tileToggle.setAttribute('aria-pressed', String(repeated));
    els.spriteImg.hidden = repeated;
    els.tileGrid.hidden = !repeated;
    els.canvasWrap.classList.toggle('is-repeated', repeated);
    // A repeated tile covers the stage, so there is no background to choose.
    els.backdropSelect.parentElement.hidden = repeated;
    applyZoom(fitZoom(picture, els.stage, repeated));
  };
  const resizeBox = (axis, value) => {
    box[axis] = clampNineSliceAxis(axis, value);
    els[axis].value = String(box[axis]);
    els.nineSliceBox.style[axis] = `${box[axis]}px`;
    els.nineSliceSize.textContent = `${box.width} × ${box.height} px`;
  };

  els.backdropSelect.addEventListener(
    'change',
    () => (els.stage.dataset.backdrop = els.backdropSelect.value),
  );
  for (const btn of els.zoomBtns)
    btn.addEventListener('click', () => applyZoom(Number(btn.dataset['2dZoom'])));
  els.gridToggle.addEventListener('click', () => {
    const on = els.canvasWrap.classList.toggle('has-pixel-grid');
    els.gridToggle.setAttribute('aria-pressed', String(on));
  });
  els.tileToggle.addEventListener('click', () => setRepeated(!repeated));
  for (const axis of ['width', 'height'])
    els[axis].addEventListener('input', () => resizeBox(axis, Number(els[axis].value)));
  bindNineSliceDrag(els.nineSliceHandle, box, resizeBox);

  return {
    show: (entry, lang) => {
      const insets = entry.meta.spriteProfile === 'ui_9slice' ? entry.meta.nineSlice : null;
      const rendering = entry.meta.spriteFilter === 'nearest' ? 'pixelated' : 'auto';
      els.stage.hidden = els.bar.hidden = false;
      els.canvasWrap.hidden = Boolean(insets);
      for (const control of els.canvasControls) control.hidden = Boolean(insets);
      els.nineSliceBox.hidden = els.nineSliceControls.hidden = !insets;
      els.tileToggle.hidden = entry.domain !== 'tile';
      for (const el of [els.spriteImg, els.tileGrid, els.nineSliceBox])
        el.style.imageRendering = rendering;
      if (insets) {
        els.backdropSelect.parentElement.hidden = false;
        const { top, right, bottom, left } = insets;
        const { style } = els.nineSliceBox;
        style.borderImageSource = `url("${entry.outputHref}")`;
        style.borderImageSlice = `${top} ${right} ${bottom} ${left} fill`;
        style.borderImageWidth = `${top}px ${right}px ${bottom}px ${left}px`;
        resizeBox('width', box.width);
        resizeBox('height', box.height);
        return;
      }
      picture = entry.meta;
      els.spriteImg.src = entry.outputHref;
      els.spriteImg.alt = entryName(entry, lang);
      els.tileGrid.style.backgroundImage = `url("${entry.outputHref}")`;
      setRepeated(entry.domain === 'tile');
    },
    hide: () => {
      els.stage.hidden = els.bar.hidden = true;
    },
  };
};
