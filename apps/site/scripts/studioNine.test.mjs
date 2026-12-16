import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { buildUseSnippets } from '../src/studio/snippets.js';
import { initStage } from '../src/studio/stage.js';
import { clampNineSliceAxis, NINE_SLICE_PREVIEW_BOUNDS } from '../src/studio/spriteLayout.js';
import { initStage2d } from '../src/studio/stage2d.js';
import { renderAssetsPage } from '../src/templates/assets.mjs';

const stage = { dataset: {} };
const spriteImg = { style: {} };
const nineSliceStage = { hidden: true };
const nineSliceBox = { style: {} };
const elements = new Map([
  ['[data-stage-2d]', stage],
  ['[data-inspector-sprite]', spriteImg],
  ['[data-nineslice-stage]', nineSliceStage],
  ['[data-nineslice-box]', nineSliceBox],
]);
const preview = initStage2d({
  querySelector: (selector) => elements.get(selector) ?? null,
  querySelectorAll: () => [],
});
const show = (meta) => {
  const entry = { id: 'panel', domain: 'sprite', outputHref: '/media/catalog/panel.png', meta };
  preview.show(entry, 'en');
  const snippets = buildUseSnippets(entry, 'en', {}, 'https://example.test/agent.md');
  return snippets.find((snippet) => snippet.id === 'godot').code;
};
assert.match(show({ spriteFilter: 'nearest' }), /TEXTURE_FILTER_NEAREST/);
assert.equal(spriteImg.style.imageRendering, 'pixelated');
assert.match(show({ spriteFilter: 'linear' }), /TEXTURE_FILTER_LINEAR/);
assert.equal(spriteImg.style.imageRendering, 'auto');
const asymmetric = { left: 4, top: 6, right: 8, bottom: 10 };
const ninePatchPrefix = `var panel := NinePatchRect.new()
panel.texture = preload("res://assets/panel.png")
panel.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR`;
assert.equal(
  show({ spriteProfile: 'ui_9slice', nineSlice: asymmetric }),
  `${ninePatchPrefix}
panel.patch_margin_left = 4
panel.patch_margin_top = 6
panel.patch_margin_right = 8
panel.patch_margin_bottom = 10`,
);
assert.equal(nineSliceStage.hidden, false);
assert.equal(spriteImg.hidden, true);
assert.equal(nineSliceBox.style.borderImageSlice, '6 8 10 4 fill');

// Zero is an exact compiled inset, not a reason to invent a default.
assert.equal(
  show({ spriteProfile: 'ui_9slice', nineSlice: { left: 0, top: 1, right: 2, bottom: 3 } }),
  `${ninePatchPrefix}
panel.patch_margin_left = 0
panel.patch_margin_top = 1
panel.patch_margin_right = 2
panel.patch_margin_bottom = 3`,
);
assert.equal(nineSliceStage.hidden, false);
assert.equal(spriteImg.hidden, true);
assert.equal(nineSliceBox.style.borderImageSlice, '1 2 3 0 fill');

// Plain sprites and ineligible metadata never create a NinePatchRect in either consumer.
const spriteCode = `var sprite := Sprite2D.new()
sprite.texture = preload("res://assets/panel.png")
sprite.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR`;
for (const meta of [
  undefined,
  { spriteProfile: 'sprite' },
  { spriteProfile: 'sprite', nineSlice: asymmetric },
  { spriteProfile: 'ui_9slice' },
  { spriteProfile: 'ui_9slice', nineSlice: null },
  { spriteProfile: 'ui_9slice', nineSlice: [4, 6, 8, 10] },
  { spriteProfile: 'ui_9slice', nineSlice: { left: 4, top: 6, right: 8 } },
  { spriteProfile: 'ui_9slice', nineSlice: { ...asymmetric, top: 6.5 } },
  { spriteProfile: 'ui_9slice', nineSlice: { ...asymmetric, right: '8' } },
]) {
  assert.equal(show(meta), spriteCode, JSON.stringify(meta));
  assert.equal(nineSliceStage.hidden, true, JSON.stringify(meta));
  assert.equal(spriteImg.hidden, false, JSON.stringify(meta));
}

const dispatchPointer = (target, type, pointerId, clientX = 0, clientY = 0) => {
  const event = new Event(type, { cancelable: true });
  target.dispatchEvent(Object.assign(event, { pointerId, clientX, clientY }));
};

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
  const elements = new Map([
    ['[data-studio-stage]', parentStage],
    ['[data-stage-2d]', stage],
    ['[data-nineslice-box]', box],
    ['[data-nineslice-handle]', handle],
  ]);
  const root = {
    querySelector: (selector) => elements.get(selector) ?? null,
    querySelectorAll: () => [],
  };
  const entry = {
    id: 'panel',
    domain: 'sprite',
    outputHref: '/panel.png',
    meta: { spriteProfile: 'ui_9slice', nineSlice: asymmetric },
  };
  const fixture = {
    root,
    entry,
    stage,
    parentStage,
    handle,
    eventWindow,
    dimensions: () => [box.style.width, box.style.height],
    capturedPointer: () => capturedPointer,
  };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: eventWindow });
  try {
    exercise(fixture);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  }
};

const withDragPreview = (captureSupported, exercise) =>
  withDragFixture(captureSupported, (fixture) => {
    const preview = initStage2d(fixture.root);
    preview.show(fixture.entry, 'en');
    exercise({ ...fixture, preview });
  });

const assertDragListeners = ({ eventWindow, handle }, count) => {
  for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
    assert.equal(getEventListeners(eventWindow, type).length, count, type);
  }
  assert.equal(getEventListeners(handle, 'lostpointercapture').length, count);
};

for (const captureSupported of [true, false]) {
  test(`nine-slice drag only accepts its active pointer (capture: ${captureSupported})`, () =>
    withDragPreview(captureSupported, (fixture) => {
      const { handle, eventWindow, dimensions, capturedPointer } = fixture;
      dispatchPointer(handle, 'pointerdown', 0, 10, 20);
      assertDragListeners(fixture, 1);
      assert.equal(capturedPointer(), captureSupported ? 0 : null);
      dispatchPointer(handle, 'pointerdown', 2, 50, 60);
      dispatchPointer(eventWindow, 'pointermove', 2, 100, 100);
      dispatchPointer(eventWindow, 'pointerup', 2);
      dispatchPointer(eventWindow, 'pointercancel', 2);
      dispatchPointer(handle, 'lostpointercapture', 2);
      assertDragListeners(fixture, 1);
      assert.equal(capturedPointer(), captureSupported ? 0 : null);
      assert.deepEqual(dimensions(), ['224px', '144px']);
      dispatchPointer(eventWindow, 'pointermove', 0, 20, 35);
      assert.deepEqual(dimensions(), ['244px', '174px']);
      dispatchPointer(eventWindow, 'pointermove', 0, -1000, -1000);
      assert.deepEqual(dimensions(), ['80px', '64px']);
      dispatchPointer(eventWindow, 'pointermove', 0, 1000, 1000);
      assert.deepEqual(dimensions(), ['400px', '260px']);
      dispatchPointer(eventWindow, 'pointerup', 0);
      assertDragListeners(fixture, 0);
      assert.equal(capturedPointer(), null);
    }));
}

const terminations = {
  pointerup: ({ eventWindow }) => dispatchPointer(eventWindow, 'pointerup', 1),
  pointercancel: ({ eventWindow }) => dispatchPointer(eventWindow, 'pointercancel', 1),
  lostpointercapture: ({ handle }) => {
    handle.releasePointerCapture(1);
    dispatchPointer(handle, 'lostpointercapture', 1);
  },
  hide: ({ preview, stage }) => {
    preview.hide();
    assert.equal(stage.hidden, true);
  },
  switchEntry: ({ preview, entry }) => preview.show({ ...entry, id: 'next-panel' }, 'en'),
};

for (const [termination, endDrag] of Object.entries(terminations)) {
  test(`nine-slice drag cleans up on ${termination} and can restart`, () =>
    withDragPreview(true, (fixture) => {
      const { handle, eventWindow, dimensions, preview, entry, capturedPointer } = fixture;
      dispatchPointer(handle, 'pointerdown', 1, 0, 0);
      dispatchPointer(eventWindow, 'pointermove', 1, 10, 5);
      assert.deepEqual(dimensions(), ['244px', '154px']);
      assertDragListeners(fixture, 1);
      endDrag(fixture);
      assertDragListeners(fixture, 0);
      assert.equal(capturedPointer(), null);
      dispatchPointer(eventWindow, 'pointermove', 1, 100, 100);
      dispatchPointer(eventWindow, 'pointermove', 2, 100, 100);
      assert.deepEqual(dimensions(), ['244px', '154px']);
      preview.show(entry, 'en');
      dispatchPointer(handle, 'pointerdown', 2, 10, 20);
      assertDragListeners(fixture, 1);
      assert.equal(capturedPointer(), 2);
      dispatchPointer(eventWindow, 'pointermove', 1, 100, 100);
      dispatchPointer(eventWindow, 'pointermove', 2, 12, 23);
      assert.deepEqual(dimensions(), ['248px', '160px']);
      dispatchPointer(eventWindow, 'pointerup', 2);
      assertDragListeners(fixture, 0);
      assert.equal(capturedPointer(), null);
    }));
}

test('nine-slice drag cleans up when the studio stage deactivates', () =>
  withDragFixture(true, (fixture) => {
    const { root, entry, stage, parentStage, handle, eventWindow, dimensions, capturedPointer } =
      fixture;
    const stageApi = initStage(root, { lang: 'en', copy: {} });
    stageApi.setActive(true);
    stageApi.showAsset(entry);
    assert.equal(parentStage.hidden, false);
    assert.equal(stage.hidden, false);

    dispatchPointer(handle, 'pointerdown', 1, 0, 0);
    dispatchPointer(eventWindow, 'pointermove', 1, 10, 5);
    assert.deepEqual(dimensions(), ['244px', '154px']);
    assertDragListeners(fixture, 1);
    assert.equal(capturedPointer(), 1);

    stageApi.setActive(false);
    assert.equal(parentStage.hidden, true);
    assertDragListeners(fixture, 0);
    assert.equal(capturedPointer(), null);
    assert.equal(stage.hidden, true);
    dispatchPointer(eventWindow, 'pointermove', 1, 100, 100);
    assert.deepEqual(dimensions(), ['244px', '154px']);

    stageApi.setActive(true);
    stageApi.showAsset(entry);
    assert.equal(stage.hidden, false);
    dispatchPointer(handle, 'pointerdown', 2, 0, 0);
    dispatchPointer(eventWindow, 'pointermove', 2, 2, 3);
    assert.deepEqual(dimensions(), ['248px', '160px']);
    dispatchPointer(eventWindow, 'pointerup', 2);
    assertDragListeners(fixture, 0);
    assert.equal(capturedPointer(), null);
  }));

test('assets template shares 9-slice bounds and omits synthetic inset labels', () => {
  const html = renderAssetsPage({
    assets: {
      css: '/style.css',
      js: '/site.js',
      viewerJs: '/viewer.js',
      studioJs: '/studio.js',
      social: { landing: '/social.png' },
    },
    catalog: [],
    config: { siteOrigin: 'https://ashfox.io' },
  });
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  const widthInput = html.match(/<input\b[^>]*data-nineslice-width[^>]*>/u)?.[0] ?? '';
  const heightInput = html.match(/<input\b[^>]*data-nineslice-height[^>]*>/u)?.[0] ?? '';
  assert.match(widthInput, new RegExp(`\\bmin="${width.min}"`, 'u'));
  assert.match(widthInput, new RegExp(`\\bmax="${width.max}"`, 'u'));
  assert.match(widthInput, new RegExp(`\\bvalue="${width.defaultValue}"`, 'u'));
  assert.match(heightInput, new RegExp(`\\bmin="${height.min}"`, 'u'));
  assert.match(heightInput, new RegExp(`\\bmax="${height.max}"`, 'u'));
  assert.match(heightInput, new RegExp(`\\bvalue="${height.defaultValue}"`, 'u'));

  const sizeLabel = html.match(/data-nineslice-size>([^<]*)</u)?.[1];
  assert.equal(sizeLabel, `${width.defaultValue} × ${height.defaultValue}px`);

  const insetLabel = html.match(/<strong data-nineslice-insets>([^<]*)<\/strong>/u)?.[1];
  assert.equal(insetLabel, '');
  assert.doesNotMatch(html, /data-nineslice-insets>[^<]*6px/u);
  assert.match(html, /data-2d-canvas-controls hidden>\s*<button[^>]*data-2d-zoom="1"/u);
  assert.match(html, /data-2d-canvas-controls hidden>\s*<button[^>]*data-2d-grid/u);
});

test('clampNineSliceAxis enforces shared bounds and defaults', () => {
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  assert.equal(clampNineSliceAxis('width', width.min - 50), width.min);
  assert.equal(clampNineSliceAxis('width', width.max + 50), width.max);
  assert.equal(clampNineSliceAxis('width', 180.6), 181);
  assert.equal(clampNineSliceAxis('width', Number.NaN), width.defaultValue);
  assert.equal(clampNineSliceAxis('height', height.min - 50), height.min);
  assert.equal(clampNineSliceAxis('height', height.max + 50), height.max);
  assert.equal(clampNineSliceAxis('height', 120.4), 120);
  assert.equal(clampNineSliceAxis('height', Number.POSITIVE_INFINITY), height.defaultValue);
});

const createSliderFixture = () => {
  const eventWindow = new EventTarget();
  const handle = new EventTarget();
  const widthSlider = Object.assign(new EventTarget(), { value: '' });
  const heightSlider = Object.assign(new EventTarget(), { value: '' });
  const sizeEl = { textContent: '' };
  const insetsEl = { textContent: '' };
  const box = { style: {} };
  const stageEl = { dataset: {}, hidden: true };
  const map = new Map([
    ['[data-stage-2d]', stageEl],
    ['[data-nineslice-box]', box],
    ['[data-nineslice-handle]', handle],
    ['[data-nineslice-width]', widthSlider],
    ['[data-nineslice-height]', heightSlider],
    ['[data-nineslice-size]', sizeEl],
    ['[data-nineslice-insets]', insetsEl],
  ]);
  return {
    eventWindow,
    handle,
    widthSlider,
    heightSlider,
    sizeEl,
    insetsEl,
    box,
    root: { querySelector: (selector) => map.get(selector) ?? null, querySelectorAll: () => [] },
    snapshot: () => [box.style.width, box.style.height, widthSlider.value, heightSlider.value],
  };
};

const dispatchSliderInput = (slider, value) => {
  slider.value = String(value);
  slider.dispatchEvent(new Event('input'));
};

test('nine-slice slider inputs and pointer drags clamp identically', () => {
  const f = createSliderFixture();
  const { width, height } = NINE_SLICE_PREVIEW_BOUNDS;
  const entry = {
    id: 'panel',
    domain: 'sprite',
    outputHref: '/panel.png',
    meta: { spriteProfile: 'ui_9slice', nineSlice: asymmetric },
  };
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: f.eventWindow });
  try {
    const stage2d = initStage2d(f.root);
    stage2d.show(entry, 'en');
    assert.deepEqual(f.snapshot(), [
      `${width.defaultValue}px`,
      `${height.defaultValue}px`,
      String(width.defaultValue),
      String(height.defaultValue),
    ]);
    assert.equal(f.insetsEl.textContent, '6px / 8px / 10px / 4px');

    dispatchSliderInput(f.widthSlider, width.min - 100);
    dispatchSliderInput(f.heightSlider, height.min - 100);
    const sliderMin = f.snapshot();
    assert.deepEqual(sliderMin, [
      `${width.min}px`,
      `${height.min}px`,
      String(width.min),
      String(height.min),
    ]);
    assert.equal(f.sizeEl.textContent, `${width.min} × ${height.min}px`);

    dispatchSliderInput(f.widthSlider, width.max + 200);
    dispatchSliderInput(f.heightSlider, height.max + 200);
    const sliderMax = f.snapshot();
    assert.deepEqual(sliderMax, [
      `${width.max}px`,
      `${height.max}px`,
      String(width.max),
      String(height.max),
    ]);

    dispatchSliderInput(f.widthSlider, 'not-a-number');
    dispatchSliderInput(f.heightSlider, 'not-a-number');
    assert.equal(f.box.style.width, `${width.defaultValue}px`);
    assert.equal(f.box.style.height, `${height.defaultValue}px`);

    dispatchPointer(f.handle, 'pointerdown', 1, 0, 0);
    dispatchPointer(f.eventWindow, 'pointermove', 1, -1000, -1000);
    assert.deepEqual(f.snapshot(), sliderMin);
    dispatchPointer(f.eventWindow, 'pointermove', 1, 1000, 1000);
    assert.deepEqual(f.snapshot(), sliderMax);
    dispatchPointer(f.eventWindow, 'pointerup', 1);

    stage2d.show({ id: 'plain', domain: 'sprite', outputHref: '/plain.png', meta: {} }, 'en');
    assert.equal(f.insetsEl.textContent, '');
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
  }
});

const makeToolbarElement = (dataset = {}) => {
  const attributes = new Map();
  const classes = new Set();
  const style = {};
  return Object.assign(new EventTarget(), {
    dataset,
    hidden: false,
    style: Object.assign(style, { setProperty: (key, value) => (style[key] = value) }),
    classList: {
      toggle: (name, enabled) => (enabled ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: (name) => attributes.get(name),
  });
};

const createToolbarFixture = () => {
  const selectors = [
    'stage-2d',
    '2d-canvas-wrap',
    'inspector-sprite',
    'inspector-tile',
    '2d-tile-toggle',
    '2d-grid',
    'nineslice-stage',
    'crosshair-stage',
  ];
  const elements = Object.fromEntries(selectors.map((key) => [key, makeToolbarElement()]));
  const groups = [makeToolbarElement(), makeToolbarElement()];
  const zoom = [1, 4, 8].map((factor) => makeToolbarElement({ '2dZoom': String(factor) }));
  const root = {
    querySelector: (selector) => elements[selector.slice(6, -1)] ?? null,
    querySelectorAll: (selector) =>
      ({
        '[data-2d-canvas-controls]': groups,
        '[data-2d-zoom]': zoom,
      })[selector] ?? [],
  };
  return { elements, groups, zoom, preview: initStage2d(root) };
};

const toolbarModes = [
  { id: 'sprite', domain: 'sprite', meta: {} },
  { id: 'tile', domain: 'tile', meta: {} },
  {
    id: 'nine-slice',
    domain: 'sprite',
    meta: { spriteProfile: 'ui_9slice', nineSlice: asymmetric },
  },
  { id: 'crosshair', domain: 'sprite', meta: { spriteProfile: 'crosshair' } },
];

const assertToolbarMode = ({ elements, groups, zoom }, id) => {
  const canvas = id === 'sprite' || id === 'tile';
  const canvasWrap = elements['2d-canvas-wrap'];
  const gridToggle = elements['2d-grid'];
  for (const group of groups) assert.equal(group.hidden, !canvas, id);
  assert.equal(canvasWrap.hidden, !canvas, id);
  assert.equal(elements['2d-tile-toggle'].hidden, id !== 'tile', id);
  assert.equal(elements['nineslice-stage'].hidden, id !== 'nine-slice', id);
  assert.equal(elements['crosshair-stage'].hidden, id !== 'crosshair', id);
  assert.equal(elements['inspector-tile'].hidden, id !== 'tile', id);
  assert.equal(elements['inspector-sprite'].hidden, id !== 'sprite', id);
  const snapshot = () => ({
    width: elements[id === 'tile' ? 'inspector-tile' : 'inspector-sprite'].style.width,
    grid: canvasWrap.classList.contains('has-pixel-grid'),
    gridPressed: gridToggle.getAttribute('aria-pressed'),
    zoomPressed: zoom.map((button) => button.getAttribute('aria-pressed')),
  });
  const before = snapshot();
  const nextZoom = zoom[before.zoomPressed[0] === 'true' ? 1 : 0];
  nextZoom.dispatchEvent(new Event('click'));
  gridToggle.dispatchEvent(new Event('click'));
  const after = snapshot();
  if (canvas) {
    assert.notEqual(after.width, before.width, id);
    assert.notEqual(after.grid, before.grid, id);
    assert.notEqual(after.gridPressed, before.gridPressed, id);
  } else {
    assert.deepEqual(after, before, id);
  }
};

test('2D toolbar capabilities reset across every ordered pair of preview modes', () => {
  const fixture = createToolbarFixture();
  const show = (entry) =>
    fixture.preview.show(
      {
        ...entry,
        outputHref: '/asset.png',
        meta: { width: 8, height: 12, ...entry.meta },
      },
      'en',
    );
  for (const from of toolbarModes) {
    for (const to of toolbarModes) {
      show(from);
      assertToolbarMode(fixture, from.id);
      show(to);
      assertToolbarMode(fixture, to.id);
    }
  }
  show({ id: 'fallback', domain: 'sprite', meta: { spriteProfile: 'ui_9slice' } });
  assertToolbarMode(fixture, 'sprite');
});
