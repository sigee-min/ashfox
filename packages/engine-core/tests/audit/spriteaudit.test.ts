import assert from 'node:assert/strict';
import {
  compileSpriteDocument,
  evaluateSpriteQuality,
  formatSpriteGateFailure,
  parseSpriteSource,
  SPRITE_PROFILES,
  spriteInspectSheetPng,
} from '../../src/index';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { beginClipLayer, createTelemetryDraft } from '../../src/compiler/sprite/contract';
import { paintSpriteStages } from '../../src/compiler/sprite/canvas';
import { buildMaterialRamps } from '../../src/compiler/sprite/pixel';
import {
  DISABLED_GRAIN,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from '../../src/project/sprite/contract';

const compileFromSource = (source: string) => {
  const unit = parseSpriteSource(source, 'test.ashfox');
  const res = compileSpriteDocument(
    { masks: unit.masks, materials: unit.materials, item: unit.item! },
    'test.ashfox',
  );
  if (!res.ok) throw new Error(JSON.stringify(res.diagnostics));
  return res.products[0]!;
};

// 1. High-craft 128x128 item with glass shader & clip_to passes >= 85 and produces 512x512 inspect sheet.
const craftedItem = compileFromSource(`ashfox 1
sprite potion {
  export resource glass : material { ramp { mode = auto; base = #5ea9dc; preset = gem; } }
  export resource liquid : material { ramp { mode = auto; base = #d9466b; preset = vivid; } }
  export resource cork : material { ramp { mode = auto; base = #9b6b43; preset = wood; } }
  profile = item;
  canvas = (128px, 128px);
  capsule stopper {
    from = (64px, 16px); to = (64px, 28px); radius = 9px; r2 = 7px;
    material = cork;
    shade { form = cylinder; light = top_left; contrast = 2; }
  }
  rect neck {
    at = (51px, 26px); size = (26px, 22px); radius = 4px;
    material = glass;
    shade { form = cylinder; model = glass; light = top_left; contrast = 2; specular = 2; axis = [(64px, 26px), (64px, 48px)]; }
  }
  ellipse body {
    at = (64px, 80px); rx = 38px; ry = 34px;
    material = glass;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
  }
  rect elixir {
    at = (20px, 74px); size = (88px, 48px);
    material = liquid;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 1; }
    grain soft { amount = 1; seed = 5; }
    clip_to = body;
    inset = 5.5px;
  }
  arc glint {
    at = (64px, 80px); radius = 28px; thickness = 3.5px; start_deg = 200; end_deg = 250; cap = round;
    material = glass;
    shade { form = flat; }
    clip_to = body;
    inset = 4px;
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`);
const itemAudit = evaluateSpriteQuality(craftedItem);
assert.equal(itemAudit.passed, true, formatSpriteGateFailure('potion', itemAudit));
assert.ok(itemAudit.score >= 85, `expected >= 85, got ${itemAudit.score}`);
assert.ok(itemAudit.hardGates.some((g) => g.id === 'edge_smoothness' && g.passed));
assert.ok(itemAudit.hardGates.some((g) => g.id === 'tonal_contrast_headroom' && g.passed));
assert.ok(itemAudit.hardGates.some((g) => g.id === 'clip_containment' && g.passed));
const itemSheet = Buffer.from(spriteInspectSheetPng(craftedItem, itemAudit));
assert.equal(itemSheet.readUInt32BE(16), 512);
assert.equal(itemSheet.readUInt32BE(20), 512);

// 2. Seamless 64x64 stone tile passes >= 85 and produces 512x512 tile inspect sheet.
const craftedTile = compileFromSource(`ashfox 1
sprite stone_tile {
  export resource stone : material { ramp { mode = auto; base = #727982; preset = stone; } }
  export resource mortar : material { ramp { mode = auto; base = #50565f; preset = stone; } }
  export resource moss : material { ramp { mode = auto; base = #5c8a47; preset = organic; } }
  profile = tile;
  canvas = (64px, 64px);
  fill blocks {
    material = stone;
    pattern brick { size = (32px, 16px); mortar = 2px; stagger = 16px; seed = 42; mortar_material = mortar; }
    grain clustered { amount = 1; seed = 19; }
  }
  pattern lichen {
    material = stone;
    pattern blotch { scale = 8px; density = 0.25; seed = 88; to_material = moss; }
    clip = canvas;
  }
}`);
const tileAudit = evaluateSpriteQuality(craftedTile);
assert.equal(tileAudit.passed, true, formatSpriteGateFailure('stone_tile', tileAudit));
assert.ok(tileAudit.score >= 85, `expected tile >= 85, got ${tileAudit.score}`);
const tileSheet = Buffer.from(spriteInspectSheetPng(craftedTile, tileAudit));
assert.equal(tileSheet.readUInt32BE(16), 512);

// Four alpha bands with identical RGB: compare actual PNG pixels across checker
// colors, the bare panel, and the thumbnail's overlap with the main preview.
const alphaBytes = Uint8Array.from([128, 0, 255, 64].flatMap((a) => [200, 100, 50, a]));
const alphaRaster = createCanonicalTextureRaster(4, 1, alphaBytes);
const [itemPixels, tilePixels] = [itemAudit, tileAudit].map((audit) =>
  decodePngBytesRgba(spriteInspectSheetPng({ profile: audit.profile, raster: alphaRaster }, audit)),
);
assert.ok(itemPixels && tilePixels);
for (const [decoded, x, y, rgba] of [
  [itemPixels, 32, 40, [148, 75, 44, 255]],
  [itemPixels, 36, 40, [148, 76, 47, 255]],
  [itemPixels, 80, 40, [24, 28, 36, 255]],
  [itemPixels, 84, 40, [30, 35, 44, 255]],
  [itemPixels, 128, 40, [200, 100, 50, 255]],
  [itemPixels, 132, 40, [200, 100, 50, 255]],
  [itemPixels, 10, 244, [147, 74, 42, 255]],
  [itemPixels, 22, 244, [20, 24, 32, 255]],
  [itemPixels, 34, 244, [200, 100, 50, 255]],
  [itemPixels, 46, 210, [163, 83, 48, 255]],
  [itemPixels, 288, 40, [221, 213, 198, 255]],
  [itemPixels, 336, 40, [20, 24, 32, 255]],
  [itemPixels, 32, 296, [173, 173, 173, 255]],
  [itemPixels, 80, 296, [20, 24, 32, 255]],
  [itemPixels, 176, 296, [173, 173, 173, 255]],
  [tilePixels, 32, 40, [147, 74, 42, 255]],
  [tilePixels, 288, 40, [147, 74, 42, 255]],
  [tilePixels, 304, 40, [20, 24, 32, 255]],
  [tilePixels, 320, 40, [200, 100, 50, 255]],
  [tilePixels, 416, 168, [147, 74, 42, 255]],
] as const) {
  const i = (y * decoded.width + x) * 4;
  assert.deepEqual([...decoded.rgba.subarray(i, i + 4)], rgba, `sheet pixel at ${x},${y}`);
}

// 3. Flat low-contrast square fails hard gates & quality threshold.
const badSprite = compileFromSource(`ashfox 1
sprite bad_box {
  export resource pitch : material { ramp { mode = explicit; colors = [#050505, #080808, #0c0c0c]; } }
  profile = item;
  canvas = (64px, 64px);
  rect box {
    at = (16px, 16px); size = (32px, 32px);
    material = pitch;
    shade { form = flat; }
  }
}`);
const badAudit = evaluateSpriteQuality(badSprite);
assert.equal(badAudit.passed, false);
assert.equal(badSprite.raster.rgba.at((32 * 64 + 32) * 4), 8);
assert.ok(badAudit.hardGates.some((g) => g.id === 'tonal_contrast_headroom' && !g.passed));
assert.match(formatSpriteGateFailure('bad_box', badAudit), /failed quality gate/);

// 4. ui_9slice profile with ui_9slice model passes stretch invariance gate; diagonal bevel fails stretch invariance.
const uiPanel = compileFromSource(`ashfox 1
sprite ui_panel {
  export resource slate : material { ramp { mode = auto; base = #3d4d63; preset = cool; } }
  export resource bezel : material { ramp { mode = auto; base = #667c99; preset = metal; } }
  export resource accent : material { ramp { mode = auto; base = #4ed3e8; preset = emissive; } }
  profile = ui_9slice;
  canvas = (128px, 128px);
  slice = (24px, 24px, 24px, 24px);
  rect outer {
    at = (4px, 4px); size = (120px, 120px); radius = 8px;
    material = bezel;
    shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; specular = 1; bevel_width = 10px; axis = [(4px, 4px), (124px, 124px)]; }
  }
  rect inner {
    at = (16px, 16px); size = (96px, 96px); radius = 4px;
    material = slate;
    shade { form = flat; }
  }
  circle rivets { at = (12px, 12px); radius = 4px; material = accent; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; } mirror = xy; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`);
assert.deepEqual(uiPanel.nineSlice, {
  left: 24,
  right: 24,
  top: 24,
  bottom: 24,
});
const uiAudit = evaluateSpriteQuality(uiPanel);
assert.equal(uiAudit.passed, true, formatSpriteGateFailure('ui_panel', uiAudit));
assert.ok(uiAudit.score >= 85, `expected ui_9slice >= 85, got ${uiAudit.score}`);
assert.ok(uiAudit.hardGates.some((g) => g.id === 'nine_slice_stretch_invariance' && g.passed));

const skewedUiPanel = compileFromSource(`ashfox 1
sprite skewed_panel {
  export resource bezel : material { ramp { mode = auto; base = #667c99; preset = metal; } }
  profile = ui_9slice;
  canvas = (128px, 128px);
  slice = (24px, 24px, 24px, 24px);
  rect outer {
    at = (4px, 4px); size = (120px, 120px);
    material = bezel;
    shade { form = bevel; light = top_left; contrast = 3; axis = [(4px, 64px), (124px, 64px)]; }
    pattern gradient { axis = x; dither = true; }
  }
}`);
const skewedUiAudit = evaluateSpriteQuality(skewedUiPanel);
assert.equal(skewedUiAudit.passed, false);
assert.ok(
  skewedUiAudit.hardGates.some((g) => g.id === 'nine_slice_stretch_invariance' && !g.passed),
);

// Isolate stretch evidence from the other scoring pillars. Unequal margins give
// the center different horizontal and vertical lengths even on a square canvas.
type PanelPixel = readonly [number, number, number, number];
type PanelPaint = (x: number, y: number) => PanelPixel;
const panelSize = 64;
const panelSlice = { left: 12, right: 20, top: 10, bottom: 14 };
const panelCenterRight = panelSize - panelSlice.right;
const panelCenterBottom = panelSize - panelSlice.bottom;
const basePixel: PanelPixel = [128, 128, 128, 255];
const inCenterX = (x: number) => x >= panelSlice.left && x < panelCenterRight;
const inCenterY = (y: number) => y >= panelSlice.top && y < panelCenterBottom;
const centerPaint =
  (paint: PanelPaint): PanelPaint =>
  (x, y) =>
    inCenterX(x) && inCenterY(y) ? paint(x - panelSlice.left, y - panelSlice.top) : basePixel;

const stretchEvidence = (paint: PanelPaint, nineSlice = panelSlice) => {
  const rgba = new Uint8Array(panelSize * panelSize * 4);
  for (let y = 0; y < panelSize; y += 1) {
    for (let x = 0; x < panelSize; x += 1) {
      rgba.set(paint(x, y), (y * panelSize + x) * 4);
    }
  }
  const audit = evaluateSpriteQuality({
    ...uiPanel,
    nineSlice,
    raster: createCanonicalTextureRaster(panelSize, panelSize, rgba),
  });
  const stretch = audit.hardGates.find((gate) => gate.id === 'nine_slice_stretch_invariance');
  const margins = audit.hardGates.find((gate) => gate.id === 'nine_slice_margins');
  const balance = audit.pillars
    .flatMap((pillar) => pillar.metrics)
    .find((m) => m.id === 'sprite.balance');
  assert.ok(stretch && margins && balance);
  return { stretch, margins, balance };
};

const assertOrientationInvariant = (paint: PanelPaint) => {
  const evidence = stretchEvidence(paint);
  const { left, right, top, bottom } = panelSlice;
  assert.deepEqual(
    stretchEvidence((x, y) => paint(y, x), {
      left: top,
      right: bottom,
      top: left,
      bottom: right,
    }),
    evidence,
    'transposed panel',
  );
  assert.deepEqual(
    stretchEvidence((x, y) => paint(y, panelSize - 1 - x), {
      left: bottom,
      right: top,
      top: left,
      bottom: right,
    }),
    evidence,
    'quarter-turned panel',
  );
  return evidence;
};

const opaqueCenter = assertOrientationInvariant(() => basePixel);
assert.equal(opaqueCenter.stretch.passed, true);
assert.equal(opaqueCenter.balance.value, 1);
assert.match(opaqueCenter.stretch.message, /maxDelta=0\.000/);
assert.deepEqual(
  assertOrientationInvariant(centerPaint(() => [128, 128, 128, 128])),
  opaqueCenter,
  'a uniformly translucent center is stretch-invariant too',
);

// Both gradients span the same normalized 160-byte range, with an 80-byte
// maximum deviation from the mean. Alpha drift must not be diluted by RGB.
const gradient = (x: number) => 64 + Math.round((160 * x) / 31);
const rgbGradient = assertOrientationInvariant(
  centerPaint((x) => [gradient(x), gradient(x), gradient(x), 255]),
);
const alphaGradient = assertOrientationInvariant(centerPaint((x) => [128, 128, 128, gradient(x)]));
for (const evidence of [rgbGradient, alphaGradient]) {
  assert.equal(evidence.stretch.passed, false);
  assert.equal(evidence.margins.passed, false);
  assert.equal(evidence.balance.value, 0);
  assert.match(evidence.stretch.message, /maxDelta=0\.314/);
}

// RGB drift is weighted by the alpha that actually contributes to appearance.
const faintGradient = assertOrientationInvariant(
  centerPaint((x) => [gradient(x), gradient(x), gradient(x), 32]),
);
assert.equal(faintGradient.stretch.passed, true);
assert.match(faintGradient.stretch.message, /maxDelta=0\.039/);
assert.ok(faintGradient.balance.value < 1);

// The alpha gate retains the 0.08 normalized drift tolerance: 20/255 passes,
// 21/255 fails, even though every center pixel has nonzero alpha.
for (const [upper, passed, uniformity] of [
  [190, true, 0.5131],
  [192, false, 0.4804],
] as const) {
  const evidence = assertOrientationInvariant(
    centerPaint((x) => [128, 128, 128, x < 16 ? 150 : upper]),
  );
  assert.equal(evidence.stretch.passed, passed);
  assert.equal(evidence.balance.value, uniformity);
}
const exactLimit = assertOrientationInvariant(
  centerPaint((_, y) => [128, 128, 128, y < 24 ? 120 : 154]),
);
assert.equal(exactLimit.stretch.passed, true, '20.4/255 is exactly the inclusive drift limit');
assert.equal(exactLimit.balance.value, 0.5);

// One transparent center column leaves 31/32 of the center filled, but still
// breaks continuity. Hidden RGB in those transparent pixels is irrelevant.
const centerGap = assertOrientationInvariant(
  centerPaint((x) => (x === 0 ? [0, 0, 0, 0] : basePixel)),
);
assert.equal(centerGap.stretch.passed, false);
assert.match(centerGap.stretch.message, /maxDelta=0\.969/);
assert.deepEqual(
  assertOrientationInvariant(centerPaint((x) => (x === 0 ? [255, 30, 90, 0] : basePixel))),
  centerGap,
);
const emptyCenter = assertOrientationInvariant(centerPaint(() => [0, 0, 0, 0]));
assert.equal(emptyCenter.stretch.passed, false);
assert.equal(emptyCenter.margins.passed, false);
assert.equal(emptyCenter.balance.value, 0);
assert.match(emptyCenter.stretch.message, /center fill below 80% \(maxDelta=0\.000\)/);

// Edge strips may vary across their non-stretched dimension, including
// wholly transparent rows/columns; corners aren't stretched in either axis.
const edgeBands: PanelPaint = (x, y) => {
  if (inCenterX(x) && inCenterY(y)) return basePixel;
  if (inCenterX(x)) return y % 2 === 0 ? [x * 3, 0, 255, 0] : [64, 96, 128, 160];
  if (inCenterY(y)) return x % 2 === 0 ? [0, y * 3, 255, 0] : [128, 96, 64, 220];
  return [x * 3, y * 3, 255, 255];
};
assert.deepEqual(assertOrientationInvariant(edgeBands), opaqueCenter);

// Alpha gaps along the stretch direction of each edge are not corners.
for (const [gapX, gapY] of [
  [panelSlice.left, 0],
  [panelSlice.left, panelCenterBottom],
  [0, panelSlice.top],
  [panelCenterRight, panelSlice.top],
] as const) {
  const evidence = stretchEvidence((x, y) =>
    x === gapX && y === gapY ? [128, 128, 128, 0] : basePixel,
  );
  assert.equal(evidence.stretch.passed, false);
  assert.equal(evidence.balance.value, 0);
}

// Degenerate-but-valid margins may have no edges or a single center texel.
assert.deepEqual(
  stretchEvidence(() => basePixel, { left: 0, right: 0, top: 0, bottom: 0 }),
  opaqueCenter,
);
assert.deepEqual(
  stretchEvidence((x, y) => [x * 3, y * 3, 128, 255], {
    left: 31,
    right: 32,
    top: 20,
    bottom: 43,
  }),
  opaqueCenter,
);

// 5. crosshair profile with symmetric high-contrast reticle vs asymmetric failure.
const crosshairGood = compileFromSource(`ashfox 1
sprite reticle {
  export resource core : material { ramp { mode = auto; base = #e8eef5; preset = cool; } }
  export resource glow : material { ramp { mode = auto; base = #5ee8f5; preset = emissive; } }
  export resource rim : material { ramp { mode = auto; base = #3b424d; preset = metal; } }
  profile = crosshair;
  canvas = (128px, 128px);
  arc bracket_arc { at = (64px, 64px); radius = 42px; thickness = 6px; start_deg = 205; end_deg = 245; cap = round; material = rim; shade { form = bevel; model = metal; light = top_left; contrast = 2; axis = [(24px, 24px), (104px, 104px)]; } mirror = xy; }
  capsule top_arm { from = (64px, 16px); to = (64px, 44px); radius = 3.5px; material = glow; shade { form = bevel; model = metal; light = top_left; contrast = 2; } mirror = y; }
  capsule left_arm { from = (16px, 64px); to = (44px, 64px); radius = 3.5px; material = core; shade { form = bevel; model = metal; light = top_left; contrast = 2; } mirror = x; }
  circle dot { at = (64px, 64px); radius = 4.5px; material = core; shade { form = facet; model = gem; light = top_left; contrast = 2; specular = 2; } }
  outline edge { mode = dark; strength = 2; inner_rim = true; }
}`);
const crosshairAudit = evaluateSpriteQuality(crosshairGood);
assert.equal(crosshairAudit.passed, true, formatSpriteGateFailure('reticle', crosshairAudit));
assert.ok(crosshairAudit.score >= 85, `expected crosshair >= 85, got ${crosshairAudit.score}`);

const crosshairBad = compileFromSource(`ashfox 1
sprite skewed_reticle {
  export resource core : material { ramp { mode = auto; base = #e8eef5; preset = cool; } }
  profile = crosshair;
  canvas = (128px, 128px);
  rect off_arm { at = (12px, 12px); size = (32px, 16px); material = core; shade { form = flat; } }
}`);
const crosshairBadAudit = evaluateSpriteQuality(crosshairBad);
assert.equal(crosshairBadAudit.passed, false);
assert.ok(crosshairBadAudit.hardGates.some((g) => g.id === 'crosshair_symmetry' && !g.passed));

// 6. hud_bar profile with frame + fill separation.
const hudBarGood = compileFromSource(`ashfox 1
sprite hp_bar {
  export resource frame : material { ramp { mode = auto; base = #596575; preset = metal; } }
  export resource fill_ruby : material { ramp { mode = auto; base = #d94158; preset = vivid; } }
  export resource trim : material { ramp { mode = auto; base = #e8b642; preset = warm; } }
  profile = hud_bar;
  canvas = (128px, 128px);
  rect outer { at = (8px, 36px); size = (112px, 56px); chamfer = 8px; material = frame; shade { form = bevel; model = metal; light = top_left; contrast = 2; axis = [(8px, 36px), (120px, 92px)]; } }
  rect inner { at = (18px, 46px); size = (92px, 36px); radius = 4px; material = fill_ruby; shade { form = round; model = glass; light = top; contrast = 2; specular = 2; } clip_to = outer; inset = 8px; }
  rect pip_a { at = (62px, 46px); size = (4px, 36px); material = trim; shade { form = bevel; model = gold; light = top_left; contrast = 2; axis = [(62px, 46px), (66px, 82px)]; } clip_to = inner; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`);
const hudAudit = evaluateSpriteQuality(hudBarGood);
assert.equal(hudAudit.passed, true, formatSpriteGateFailure('hp_bar', hudAudit));
assert.ok(hudAudit.score >= 85, `expected hud_bar >= 85, got ${hudAudit.score}`);

// 7. decal profile with 8-bit soft alpha and zero border clipping.
const decalGood = compileFromSource(`ashfox 1
sprite scorch_decal {
  export resource soot : material { ramp { mode = auto; base = #59504d; preset = stone; } }
  export resource ember : material { ramp { mode = auto; base = #d4652f; preset = warm; } }
  export resource ash : material { ramp { mode = auto; base = #8a7f7a; preset = warm; } }
  profile = decal;
  canvas = (128px, 128px);
  ellipse base_scorch {
    at = (64px, 64px); rx = 46px; ry = 42px;
    material = soot;
    shade { form = round; light = top_left; contrast = 2; }
    pattern blotch { scale = 14px; density = 0.35; seed = 17; to_material = ash; }
    feather = 14px;
    alpha = 0.92;
  }
  ellipse hot_core {
    at = (64px, 64px); rx = 20px; ry = 17px;
    material = ember;
    shade { form = round; light = top_left; contrast = 2; specular = 1; }
    feather = 7px;
  }
}`);
const decalAudit = evaluateSpriteQuality(decalGood);
assert.equal(decalAudit.passed, true, formatSpriteGateFailure('scorch_decal', decalAudit));
assert.ok(decalAudit.score >= 85, `expected decal >= 85, got ${decalAudit.score}`);

const decalClipped = compileFromSource(`ashfox 1
sprite clipped_decal {
  export resource soot : material { ramp { mode = auto; base = #59504d; preset = stone; } }
  profile = decal;
  canvas = (64px, 64px);
  rect full { at = (0px, 0px); size = (64px, 64px); material = soot; shade { form = flat; } }
}`);
const decalClipAudit = evaluateSpriteQuality(decalClipped);
assert.equal(decalClipAudit.passed, false);
assert.ok(decalClipAudit.hardGates.some((g) => g.id === 'decal_no_border_clip' && !g.passed));
assert.ok(decalClipAudit.hardGates.some((g) => g.id === 'decal_soft_alpha' && !g.passed));

// 8. Keep raster, telemetry and nine-slice evidence fixed while varying authored
// and effective profiles independently. Provenance is the only report difference
// between an authored context and an explicit override to the same profile.
for (const sprite of [craftedItem, craftedTile, uiPanel]) {
  for (const profile of SPRITE_PROFILES) {
    const matching = { ...sprite, profile };
    const authored = evaluateSpriteQuality(matching);
    const explicit = evaluateSpriteQuality(matching, { profile });
    assert.equal(authored.profileSource, 'authored');
    assert.equal(explicit.profile, profile);
    assert.deepEqual(explicit, { ...authored, profileSource: 'override' });
    for (const authoredProfile of SPRITE_PROFILES) {
      const overridden = evaluateSpriteQuality(
        { ...sprite, profile: authoredProfile },
        { profile },
      );
      assert.deepEqual(overridden, explicit, `${sprite.id}: ${authoredProfile} -> ${profile}`);
    }
  }
}

// Profile-specific gates must still fail on incompatible evidence even when
// the authored profile passes.
const itemAsTile = evaluateSpriteQuality(craftedItem, { profile: 'tile' });
assert.equal(itemAsTile.passed, false);
assert.ok(itemAsTile.hardGates.some((g) => g.id === 'non_empty_canvas' && !g.passed));
const tileAsItem = evaluateSpriteQuality(craftedTile, { profile: 'item' });
assert.equal(tileAsItem.passed, false);
assert.ok(tileAsItem.hardGates.some((g) => g.id === 'non_empty_canvas' && !g.passed));
const itemAsPanel = evaluateSpriteQuality(craftedItem, {
  profile: 'ui_9slice',
});
assert.ok(itemAsPanel.hardGates.some((g) => g.id === 'nine_slice_margins' && !g.passed));

// 9. The complete PNG (panel geometry, content, labels and score) matches the
// reported profile in both directions, including the report-only raster input.
for (const [sprite, profile] of [
  [craftedItem, 'tile'],
  [craftedTile, 'item'],
] as const) {
  const matching = { ...sprite, profile };
  const report = evaluateSpriteQuality(sprite, { profile });
  const expected = Buffer.from(spriteInspectSheetPng(matching));
  const actual = Buffer.from(spriteInspectSheetPng(sprite, report));
  const rasterInput = { profile: sprite.profile, raster: sprite.raster };
  assert.equal(Buffer.compare(actual, expected), 0, `${sprite.id}: ${profile} layout`);
  assert.equal(
    Buffer.compare(Buffer.from(spriteInspectSheetPng(rasterInput, report)), expected),
    0,
  );
  assert.notEqual(Buffer.compare(Buffer.from(spriteInspectSheetPng(sprite)), expected), 0);
}

// 10. Subdued/monochrome icons pass without brightness/hue penalties; bright flat controls
// and many-colored flat sprites cannot secure full craft marks.
const subduedMono = compileFromSource(`ashfox 1
sprite mono_iron {
  export resource iron : material { ramp { mode = explicit; colors = [#0c0e12, #22262c, #3c414a]; } }
  profile = icon; canvas = (64px, 64px);
  ellipse body { at = (32px, 32px); rx = 22px; ry = 22px; material = iron; shade { form = round; light = top_left; contrast = 2; } }
  ellipse boss { at = (32px, 32px); rx = 9px; ry = 9px; material = iron; shade { form = round; model = emboss; bevel_width = 3px; light = top_left; contrast = 2; } }
}`);
const monoAudit = evaluateSpriteQuality(subduedMono);
assert.equal(monoAudit.passed, true, formatSpriteGateFailure('mono_iron', monoAudit));
assert.ok(
  monoAudit.score >= 85,
  `subdued monochrome icon should not be punished, got ${monoAudit.score}`,
);
const flatControl = compileFromSource(`ashfox 1
sprite flat_ctrl {
  export resource a : material { ramp { mode = auto; base = #f2e8dc; preset = warm; } }
  export resource b : material { ramp { mode = auto; base = #e06040; preset = vivid; } }
  export resource c : material { ramp { mode = auto; base = #30b8c8; preset = cool; } }
  profile = ui_9slice; canvas = (128px, 128px); slice = (32px, 32px, 32px, 32px);
  rect r0 { at = (4px, 4px); size = (120px, 120px); radius = 10px; material = a; shade { form = flat; } }
  rect r1 { at = (12px, 12px); size = (104px, 104px); radius = 8px; material = b; shade { form = flat; } }
  rect r2 { at = (22px, 22px); size = (84px, 84px); radius = 6px; material = c; shade { form = flat; } }
}`);
const flatSurf = evaluateSpriteQuality(flatControl).pillars.find((p) => p.id === 'surface')!;
assert.ok(
  flatSurf.score < flatSurf.maxScore * 0.5,
  `flat layered control must not earn full craft, got ${flatSurf.score}`,
);
const rainbowFlat = compileFromSource(`ashfox 1
sprite rainbow_flat {
  export resource c1 : material { ramp { mode = auto; base = #ff4040; preset = vivid; } }
  export resource c2 : material { ramp { mode = auto; base = #ffee30; preset = vivid; } }
  export resource c3 : material { ramp { mode = auto; base = #40dd60; preset = vivid; } }
  export resource c4 : material { ramp { mode = auto; base = #30b0ff; preset = vivid; } }
  profile = icon; canvas = (128px, 128px);
  rect b1 { at = (16px, 16px); size = (96px, 24px); material = c1; shade { form = flat; } }
  rect b2 { at = (16px, 40px); size = (96px, 24px); material = c2; shade { form = flat; } }
  rect b3 { at = (16px, 64px); size = (96px, 24px); material = c3; shade { form = flat; } }
  rect b4 { at = (16px, 88px); size = (96px, 24px); material = c4; shade { form = flat; } }
}`);
const rainbowAudit = evaluateSpriteQuality(rainbowFlat);
assert.equal(rainbowAudit.passed, false);
assert.ok(rainbowAudit.pillars.find((p) => p.id === 'surface')!.score < 5);

// Clip containment gate across shape/part/pattern/erase consumers and overflow recorder boundary.
const testSpriteClipContainment = (): void => {
  const materials: SpriteDocument['materials'] = [
    { id: 'base', ramp: { mode: 'auto', base: '#304050', preset: 'cool' } },
  ];
  const ramps = buildMaterialRamps(materials);
  const shape = { kind: 'rect', x: 0, y: 0, width: 64, height: 64 } as const;
  const mask: SpriteMask = {
    id: 'square',
    width: 64,
    height: 64,
    mirror: 'none',
    shapes: [{ mode: 'add', shape }],
  };
  const paint = {
    material: 'base',
    shade: { form: 'flat' },
    grain: DISABLED_GRAIN,
    mirror: 'none',
  } as const;
  const target: SpriteLayer = {
    ...paint,
    id: 'target',
    op: 'shape',
    clip: 'canvas',
    shape: { kind: 'rect', x: 16, y: 16, width: 32, height: 32 },
  };
  const clip = { clip_to: target.id, inset: 2 };
  const consumers: readonly SpriteLayer[] = [
    { ...paint, ...clip, id: 'rect', op: 'shape', shape },
    { ...paint, ...clip, id: 'part', op: 'part', mask: mask.id, at: [0, 0] },
    {
      ...clip,
      id: 'pattern',
      op: 'pattern',
      material: 'base',
      pattern: { kind: 'solid' },
    },
    { ...clip, id: 'erase', op: 'erase', shape, mirror: 'none' },
  ];
  const render = (layers: readonly SpriteLayer[]) =>
    paintSpriteStages(
      {
        materials,
        masks: [mask],
        item: {
          id: 'clipping',
          canvas: [64, 64],
          profile: 'item',
          layers: [target, ...layers],
        },
      },
      ramps,
    ).final;
  assert.equal(render([]).telemetry.clipLayerCount, 0);
  for (const layer of consumers) {
    const { telemetry, evidence } = render([layer]);
    assert.equal(telemetry.clipLayerCount, 1, layer.op);
    assert.equal(telemetry.clipOverflowCount, 0, layer.op);
    assert.equal(evidence[32 * 64 + 16]?.layer, target.id, layer.op);
    assert.equal(
      evidence[32 * 64 + 32]?.layer,
      layer.op === 'erase' ? undefined : layer.id,
      layer.op,
    );
  }
  const empty = render([
    {
      ...paint,
      ...clip,
      id: 'outside',
      op: 'shape',
      shape: { ...shape, width: 8 },
    },
  ]);
  assert.equal(empty.telemetry.clipLayerCount, 1);
  assert.equal(empty.telemetry.clipOverflowCount, 0);
  const { raster, telemetry } = render(consumers);
  const gate = (stats: typeof telemetry) =>
    evaluateSpriteQuality({
      profile: 'item',
      raster,
      telemetry: stats,
    }).hardGates.find((g) => g.id === 'clip_containment');
  assert.equal(telemetry.clipLayerCount, 4);
  assert.equal(gate(telemetry)?.passed, true);
  assert.match(gate(telemetry)!.message, /4 clipped, 0 overflow/);
  const draft = createTelemetryDraft();
  const record = beginClipLayer(draft, new Float32Array([0.5, 1]), 1);
  assert.ok(record);
  record(0, 1);
  record(1, 0.05);
  assert.equal(draft.clipOverflowCount, 0);
  record(1, 0.06);
  assert.equal(draft.clipOverflowCount, 1);
  assert.equal(gate({ ...telemetry, clipOverflowCount: draft.clipOverflowCount })?.passed, false);
};
testSpriteClipContainment();

console.log(
  `sprite audit v3 ok: item=${itemAudit.score} tile=${tileAudit.score} ui=${uiAudit.score} crosshair=${crosshairAudit.score} hud=${hudAudit.score} decal=${decalAudit.score} bad=${badAudit.score}`,
);
