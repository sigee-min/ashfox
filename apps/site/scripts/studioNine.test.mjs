import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { buildUseSnippets } from '../src/studio/snippets.js';
import { initStage } from '../src/studio/stage.js';
import { initStage2d } from '../src/studio/stage2d.js';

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
  return buildUseSnippets(entry, 'en', {}).find((snippet) => snippet.id === 'godot').code;
};

const asymmetric = { left: 4, top: 6, right: 8, bottom: 10 };
const ninePatchPrefix = `var panel := NinePatchRect.new()
panel.texture = preload("res://assets/panel.png")
panel.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST`;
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
sprite.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST`;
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
