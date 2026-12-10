import assert from 'node:assert/strict';
import { buildUseSnippets } from '../src/studio/snippets.js';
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
