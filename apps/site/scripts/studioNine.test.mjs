import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { buildUseSnippets } from '../src/studio/snippets.js';
import { initStage } from '../src/studio/stage.js';
import { clampNineSliceAxis, NINE_SLICE_PREVIEW_BOUNDS } from '../src/studio/spriteLayout.js';
import { initStage2d } from '../src/studio/stage2d.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const asymmetric = { left: 4, top: 6, right: 8, bottom: 10 };
const dispatchPointer = (target, type, pointerId, clientX = 0, clientY = 0) =>
  target.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), {
      pointerId,
      clientX,
      clientY,
    }),
  );

// 1. Sprite filter & 9-slice Godot snippet + stage2d projection (valid, zero inset, invalid fallback).
{
  const stage = { dataset: {} };
  const spriteImg = { style: {} };
  const nineSliceStage = { hidden: true };
  const nineSliceBox = { style: {} };
  const map = new Map([
    ['[data-stage-2d]', stage],
    ['[data-inspector-sprite]', spriteImg],
    ['[data-nineslice-stage]', nineSliceStage],
    ['[data-nineslice-box]', nineSliceBox],
  ]);
  const preview = initStage2d({
    querySelector: (s) => map.get(s) ?? null,
    querySelectorAll: () => [],
  });
  const show = (meta) => {
    const entry = {
      id: 'panel',
      domain: 'sprite',
      outputHref: '/media/catalog/panel.png',
      meta,
    };
    preview.show(entry, 'en');
    return buildUseSnippets(entry, 'en', {}, 'https://example.test/agent.md').find(
      (s) => s.id === 'godot',
    ).code;
  };
  assert.match(show({ spriteFilter: 'nearest' }), /TEXTURE_FILTER_NEAREST/);
  assert.equal(spriteImg.style.imageRendering, 'pixelated');
  assert.match(show({ spriteFilter: 'linear' }), /TEXTURE_FILTER_LINEAR/);
  assert.equal(spriteImg.style.imageRendering, 'auto');

  assert.match(
    show({ spriteProfile: 'ui_9slice', nineSlice: asymmetric }),
    /NinePatchRect[\s\S]*patch_margin_left = 4[\s\S]*patch_margin_bottom = 10/,
  );
  assert.ok(
    !nineSliceStage.hidden &&
      spriteImg.hidden &&
      nineSliceBox.style.borderImageSlice === '6 8 10 4 fill',
  );
  assert.match(
    show({
      spriteProfile: 'ui_9slice',
      nineSlice: { left: 0, top: 1, right: 2, bottom: 3 },
    }),
    /patch_margin_left = 0/,
  );
  assert.equal(nineSliceBox.style.borderImageSlice, '1 2 3 0 fill');

  for (const meta of [
    undefined,
    { spriteProfile: 'sprite', nineSlice: asymmetric },
    { spriteProfile: 'ui_9slice', nineSlice: { ...asymmetric, top: 6.5 } },
  ]) {
    assert.match(show(meta), /Sprite2D\.new\(\)/);
    assert.ok(nineSliceStage.hidden && !spriteImg.hidden);
  }
}

const withDragFixture = (captureSupported, exercise) => {
  const eventWindow = new EventTarget();
  const handle = new EventTarget();
  let capturedPointer = null;
  if (captureSupported) {
    handle.setPointerCapture = (id) => (capturedPointer = id);
    handle.hasPointerCapture = (id) => capturedPointer === id;
    handle.releasePointerCapture = () => (capturedPointer = null);
  }
  const box = { style: {} };
  const stage = { dataset: {}, hidden: true };
  const parentStage = { hidden: true };
  const widthSlider = Object.assign(new EventTarget(), { value: '' });
  const heightSlider = Object.assign(new EventTarget(), { value: '' });
  const sizeEl = { textContent: '' };
  const insetsEl = { textContent: '' };
  const map = new Map([
    ['[data-studio-stage]', parentStage],
    ['[data-stage-2d]', stage],
    ['[data-nineslice-box]', box],
    ['[data-nineslice-handle]', handle],
    ['[data-nineslice-width]', widthSlider],
    ['[data-nineslice-height]', heightSlider],
    ['[data-nineslice-size]', sizeEl],
    ['[data-nineslice-insets]', insetsEl],
  ]);
  const root = {
    querySelector: (s) => map.get(s) ?? null,
    querySelectorAll: () => [],
  };
  const entry = {
    id: 'panel',
    domain: 'sprite',
    outputHref: '/panel.png',
    meta: { spriteProfile: 'ui_9slice', nineSlice: asymmetric },
  };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: eventWindow,
  });
  try {
    exercise({
      root,
      entry,
      stage,
      parentStage,
      handle,
      eventWindow,
      widthSlider,
      heightSlider,
      sizeEl,
      insetsEl,
      box,
      dimensions: () => [box.style.width, box.style.height],
      capturedPointer: () => capturedPointer,
    });
  } finally {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  }
};

const assertDragListeners = ({ eventWindow, handle }, count) => {
  for (const type of ['pointermove', 'pointerup', 'pointercancel'])
    assert.equal(getEventListeners(eventWindow, type).length, count, type);
  assert.equal(getEventListeners(handle, 'lostpointercapture').length, count);
};

// 2. Pointer drag isolation, termination cleanup (pointerup/cancel/lostcapture/hide/switch/stage-deactivate) & restart.
test('nine-slice drag pointer isolation, clamping, and cleanup', () => {
  for (const captureSupported of [true, false]) {
    withDragFixture(captureSupported, (f) => {
      initStage2d(f.root).show(f.entry, 'en');
      dispatchPointer(f.handle, 'pointerdown', 0, 10, 20);
      assertDragListeners(f, 1);
      dispatchPointer(f.eventWindow, 'pointermove', 2, 100, 100);
      assert.deepEqual(f.dimensions(), ['224px', '144px']);
      dispatchPointer(f.eventWindow, 'pointermove', 0, -1000, -1000);
      assert.deepEqual(f.dimensions(), ['80px', '64px']);
      dispatchPointer(f.eventWindow, 'pointermove', 0, 1000, 1000);
      assert.deepEqual(f.dimensions(), ['400px', '260px']);
      dispatchPointer(f.eventWindow, 'pointerup', 0);
      assertDragListeners(f, 0);
      assert.equal(f.capturedPointer(), null);
    });
  }
  const terminations = [
    ({ eventWindow }) => dispatchPointer(eventWindow, 'pointercancel', 1),
    ({ handle }) => {
      handle.releasePointerCapture(1);
      dispatchPointer(handle, 'lostpointercapture', 1);
    },
    ({ preview }) => preview.hide(),
    ({ preview, entry }) => preview.show({ ...entry, id: 'next' }, 'en'),
  ];
  for (const endDrag of terminations) {
    withDragFixture(true, (f) => {
      const preview = initStage2d(f.root);
      preview.show(f.entry, 'en');
      dispatchPointer(f.handle, 'pointerdown', 1, 0, 0);
      dispatchPointer(f.eventWindow, 'pointermove', 1, 10, 5);
      endDrag({ ...f, preview });
      assertDragListeners(f, 0);
      assert.equal(f.capturedPointer(), null);
      preview.show(f.entry, 'en');
      dispatchPointer(f.handle, 'pointerdown', 2, 10, 20);
      dispatchPointer(f.eventWindow, 'pointermove', 2, 12, 23);
      assert.deepEqual(f.dimensions(), ['248px', '160px']);
      dispatchPointer(f.eventWindow, 'pointerup', 2);
      assertDragListeners(f, 0);
    });
  }
  withDragFixture(true, (f) => {
    const stageApi = initStage(f.root, { lang: 'en', copy: {} });
    stageApi.setActive(true);
    stageApi.showAsset(f.entry);
    dispatchPointer(f.handle, 'pointerdown', 1, 0, 0);
    stageApi.setActive(false);
    assertDragListeners(f, 0);
    assert.ok(f.parentStage.hidden && f.stage.hidden && f.capturedPointer() === null);
  });
});

// 3. Shared bounds in template, clampNineSliceAxis, slider/drag parity, and 2D toolbar mode resets.
test('nine-slice template bounds, slider clamping, and 2D toolbar mode transitions', () => {
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  const html = renderAssetsPage({
    assets: {
      css: '/s.css',
      js: '/s.js',
      viewerJs: '/v.js',
      studioJs: '/st.js',
      social: { landing: '/og.png' },
    },
    catalog: [],
    config: { siteOrigin: 'https://ashfox.io' },
  });
  assert.match(
    html,
    new RegExp(
      `min="${width.min}"[^>]*max="${width.max}"[^>]*value="${width.defaultValue}"[^>]*data-nineslice-width`,
    ),
  );
  assert.equal(
    html.match(/data-nineslice-size>([^<]*)</u)?.[1],
    `${width.defaultValue} × ${height.defaultValue}px`,
  );
  assert.equal(html.match(/<strong data-nineslice-insets>([^<]*)<\/strong>/u)?.[1], '');

  assert.equal(clampNineSliceAxis('width', width.min - 50), width.min);
  assert.equal(clampNineSliceAxis('width', width.max + 50), width.max);
  assert.equal(clampNineSliceAxis('width', Number.NaN), width.defaultValue);
  assert.equal(clampNineSliceAxis('height', Number.POSITIVE_INFINITY), height.defaultValue);

  withDragFixture(true, (f) => {
    initStage2d(f.root).show(f.entry, 'en');
    assert.equal(f.insetsEl.textContent, '6px / 8px / 10px / 4px');
    const set = (el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input'));
    };
    set(f.widthSlider, width.min - 10);
    set(f.heightSlider, height.max + 10);
    assert.deepEqual(f.dimensions(), [`${width.min}px`, `${height.max}px`]);
    set(f.widthSlider, 'bad');
    assert.equal(f.box.style.width, `${width.defaultValue}px`);
  });

  const mkEl = (dataset = {}) => {
    const attrs = new Map(),
      classes = new Set(),
      style = {};
    return Object.assign(new EventTarget(), {
      dataset,
      hidden: false,
      style: Object.assign(style, { setProperty: (k, v) => (style[k] = v) }),
      classList: {
        toggle: (n, on) => (on ? classes.add(n) : classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k),
    });
  };
  const els = Object.fromEntries(
    [
      'stage-2d',
      '2d-canvas-wrap',
      'inspector-sprite',
      'inspector-tile',
      '2d-tile-toggle',
      '2d-grid',
      'nineslice-stage',
      'crosshair-stage',
    ].map((k) => [k, mkEl()]),
  );
  const groups = [mkEl()];
  const zoom = [1, 4].map((z) => mkEl({ '2dZoom': String(z) }));
  const preview = initStage2d({
    querySelector: (s) => els[s.slice(6, -1)] ?? null,
    querySelectorAll: (s) =>
      ({ '[data-2d-canvas-controls]': groups, '[data-2d-zoom]': zoom })[s] ?? [],
  });
  for (const mode of [
    { id: 'sprite', domain: 'sprite', meta: {} },
    { id: 'tile', domain: 'tile', meta: {} },
    {
      id: 'nine-slice',
      domain: 'sprite',
      meta: { spriteProfile: 'ui_9slice', nineSlice: asymmetric },
    },
    { id: 'crosshair', domain: 'sprite', meta: { spriteProfile: 'crosshair' } },
  ]) {
    preview.show(
      {
        ...mode,
        outputHref: '/a.png',
        meta: { width: 8, height: 12, ...mode.meta },
      },
      'en',
    );
    const isCanvas = mode.id === 'sprite' || mode.id === 'tile';
    assert.equal(els['2d-canvas-wrap'].hidden, !isCanvas, mode.id);
    assert.equal(els['nineslice-stage'].hidden, mode.id !== 'nine-slice', mode.id);
    assert.equal(els['crosshair-stage'].hidden, mode.id !== 'crosshair', mode.id);
  }
});
