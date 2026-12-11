import assert from 'node:assert/strict';
import type { SpriteAuditInput } from '../../src/audit/sprite/contract';
import { evaluateSpriteQuality } from '../../src/audit/sprite/evaluate';
import type { SpriteProfile } from '../../src/project/sprite/contract';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

const size = 64;
const baseProfiles = ['item', 'icon', 'ui_9slice', 'crosshair', 'hud_bar'] as const;

const inputFor = (rgba: Uint8Array, opaquePixels: number): SpriteAuditInput => ({
  profile: 'item',
  nineSlice: { left: 8, right: 8, top: 8, bottom: 8 },
  raster: createCanonicalTextureRaster(size, size, rgba),
  telemetry: {
    width: size,
    height: size,
    profile: 'item',
    opaquePixels,
    layerCount: 1,
    authoredPatternPixels: 0,
    outlinePixels: 0,
    materialCount: 1,
    hasRimHighlight: false,
    clipLayerCount: 0,
    clipOverflowCount: 0,
  },
});

const isolatedPixels = (opaque: number, soft: number): SpriteAuditInput => {
  const rgba = new Uint8Array(size * size * 4);
  // Each opaque pixel contributes one spike; each translucent pixel adds a
  // smooth boundary pixel instead. Flat gray keeps the contrast floors at zero.
  for (let i = 0; i < opaque + soft; i += 1) {
    const offset = (size * 20 + 10 + i * 3) * 4;
    rgba.set([128, 128, 128, i < opaque ? 255 : 128], offset);
  }
  return inputFor(rgba, opaque + soft);
};

const definition = (sprite: SpriteAuditInput, profile: SpriteProfile) => {
  const report = evaluateSpriteQuality(sprite, { profile });
  const metric = report.pillars
    .find((pillar) => pillar.id === 'silhouette')
    ?.metrics.find((metric) => metric.id === 'sprite.definition');
  assert.ok(metric);
  return metric.score;
};

// Fixed pre-refactor point values, not a second implementation of the formula.
// Include the spike ramp endpoints, values on either side of its saturation
// boundary, and both sides (and equality) of the smoothness max.
for (const [opaque, soft, points] of [
  [0, 0, 5.4],
  [0, 4, 5.4],
  [1, 1, 4.8],
  [2, 2, 4.2],
  [3, 0, 3.6],
  [4, 0, 3],
  [5, 0, 3],
  [4, 4, 4.2],
] as const) {
  const sprite = isolatedPixels(opaque, soft);
  for (const [outlinePixels, hasRimHighlight, bonus] of [
    [0, false, 0],
    [0, true, 2.4],
    [1, false, 4.2],
    [1, true, 6.6],
  ] as const) {
    const withEdges = {
      ...sprite,
      telemetry: { ...sprite.telemetry, outlinePixels, hasRimHighlight },
    };
    const expected = Number((points + bonus).toFixed(2));
    for (const profile of baseProfiles) {
      assert.equal(
        definition(withEdges, profile),
        expected,
        `${profile}: ${opaque}/${soft}, outline=${outlinePixels}, rim=${hasRimHighlight}`,
      );
    }
  }
  if (opaque >= 3) {
    const report = evaluateSpriteQuality(sprite);
    assert.equal(report.passed, false);
    assert.equal(report.hardGates.find((gate) => gate.id === 'edge_smoothness')?.passed, false);
  }
}

const rgba = new Uint8Array(size * size * 4);
for (let y = 24; y < 40; y += 1) {
  for (let x = 24; x < 40; x += 1) {
    const gray = x < 26 || x >= 38 || y < 26 || y >= 38 ? 64 : 255;
    rgba.set([gray, gray, gray, 255], (y * size + x) * 4);
  }
}
const contrast = inputFor(rgba, 256);
// UI and crosshair still elevate the base edge score using their own evidence.
assert.equal(definition(contrast, 'item'), 5.4);
assert.equal(definition(contrast, 'hud_bar'), 5.4);
assert.equal(definition(contrast, 'ui_9slice'), 12);
assert.equal(definition(contrast, 'crosshair'), 12);

// Tile patterns and decal alpha falloff are separate metrics, not edge scores.
for (const [authoredPatternPixels, expected] of [
  [0, 0],
  [128, 5.14],
  [256, 12],
] as const) {
  assert.equal(
    definition(
      { ...contrast, telemetry: { ...contrast.telemetry, authoredPatternPixels } },
      'tile',
    ),
    expected,
  );
}
assert.equal(definition(isolatedPixels(0, 0), 'tile'), 0);
assert.equal(definition(contrast, 'decal'), 0);
assert.equal(definition(isolatedPixels(4, 4), 'decal'), 12);

// Preserve the complete rounded profile scores on both partitions as well.
for (const [profile, contrastScore, sparseScore] of [
  ['item', 44, 25],
  ['icon', 44, 25],
  ['ui_9slice', 45, 19],
  ['crosshair', 60, 19],
  ['hud_bar', 44, 19],
  ['tile', 44, 25],
  ['decal', 39, 33],
] as const) {
  assert.equal(evaluateSpriteQuality(contrast, { profile }).score, contrastScore, profile);
  assert.equal(
    evaluateSpriteQuality(isolatedPixels(4, 4), { profile }).score,
    sparseScore,
    profile,
  );
}
