import assert from 'node:assert/strict';
import type { AuditSubmetric } from '../../src/audit/contract';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import type { SpriteAuditInput } from '../../src/audit/sprite/contract';
import { evaluateSpriteQuality } from '../../src/audit/sprite/evaluate';
import { analyzeSpriteRaster } from '../../src/audit/sprite/stats';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import type { SpriteProfile } from '../../src/project/sprite/contract';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

const size = 64;
const baseProfiles = ['item', 'icon', 'ui_9slice', 'crosshair', 'hud_bar'] as const;

const inputFor = (rgba: Uint8Array, opaquePixels: number, canvasSize = size): SpriteAuditInput => ({
  profile: 'item',
  nineSlice: { left: 8, right: 8, top: 8, bottom: 8 },
  raster: createCanonicalTextureRaster(canvasSize, canvasSize, rgba),
  telemetry: {
    width: canvasSize,
    height: canvasSize,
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

// Smoothness and spikes determine definition independently of outline telemetry.
for (const [opaque, soft, points] of [
  [0, 0, 12],
  [0, 4, 12],
  [1, 1, 9],
  [2, 2, 6],
  [3, 0, 3],
  [4, 0, 0],
  [5, 0, 0],
  [4, 4, 6],
] as const) {
  const sprite = isolatedPixels(opaque, soft);
  for (const [outlinePixels, hasRimHighlight] of [
    [0, false],
    [0, true],
    [1, false],
    [1, true],
  ] as const) {
    const withEdges = {
      ...sprite,
      telemetry: { ...sprite.telemetry, outlinePixels, hasRimHighlight },
    };
    const expected = points;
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
// Clean silhouettes receive full credit across profiles.
assert.equal(definition(contrast, 'item'), 12);
assert.equal(definition(contrast, 'hud_bar'), 12);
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
  ['item', 37, 12],
  ['icon', 37, 12],
  ['ui_9slice', 31, 6],
  ['crosshair', 46, 6],
  ['hud_bar', 37, 6],
  ['tile', 30, 11],
  ['decal', 25, 18],
] as const) {
  assert.equal(evaluateSpriteQuality(contrast, { profile }).score, contrastScore, profile);
  assert.equal(
    evaluateSpriteQuality(isolatedPixels(4, 4), { profile }).score,
    sparseScore,
    profile,
  );
}

// Keep non-silhouette craft deductions small so the ranked report exposes the
// profile-specific deductions, even when some profile gates fail.
const withCraft = (sprite: SpriteAuditInput): SpriteAuditInput => ({
  ...sprite,
  telemetry: {
    ...sprite.telemetry,
    layerCount: 6,
    materialCount: 3,
    authoredPatternPixels: sprite.telemetry.opaquePixels,
  },
});

const rectangle = (
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  paint: (x: number, y: number) => readonly [gray: number, alpha: number],
): SpriteAuditInput => {
  const pixels = new Uint8Array(size * size * 4);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const [gray, alpha] = paint(x, y);
      pixels.set([gray, gray, gray, alpha], (y * size + x) * 4);
    }
  }
  return withCraft(inputFor(pixels, (x1 - x0) * (y1 - y0)));
};

const splitPanel = rectangle(4, 60, 8, 56, (_, y) => [y < 32 ? 80 : 255, 255]);
const weakContrast = rectangle(16, 48, 16, 48, (_, y) => [y < 32 ? 160 : 210, 255]);
const offCenter = rectangle(4, 36, 16, 48, (_, y) => [y < 32 ? 255 : 80, 255]);
const clipped = rectangle(0, 24, 16, 48, (_, y) => [255 - (y - 16) * 5, 255]);

const assertSilhouetteFixes = (
  sprite: SpriteAuditInput,
  profile: SpriteProfile,
  expected: readonly (readonly [metricId: string, lostPoints: number, fix: RegExp])[],
): void => {
  const report = evaluateSpriteQuality(sprite, { profile });
  const silhouette = report.pillars.find((pillar) => pillar.id === 'silhouette');
  assert.ok(silhouette);
  for (const [metricId, lostPoints, fix] of expected) {
    const metric: AuditSubmetric | undefined = silhouette.metrics.find((m) => m.id === metricId);
    const deduction = report.topDeductions.find((d) => d.metricId === metricId);
    assert.ok(metric);
    assert.ok(deduction, `${profile}: expected deduction for ${metric.label}`);
    assert.equal(deduction.pillar, 'silhouette');
    assert.equal(deduction.lostPoints, lostPoints);
    assert.equal(deduction.summary, `${metric.label} (${metric.detail})`);
    assert.match(deduction.fix, fix, `${profile}: ${metric.label}`);
    // Remediation stays internal to the scoring specification, not report metrics.
    assert.equal('fix' in metric, false);
  }
};

assertSilhouetteFixes(withCraft(contrast), 'ui_9slice', [
  ['sprite.coverage', 12, /panel.*fill/i],
  ['sprite.balance', 11, /stretch.*uniform/i],
]);
assertSilhouetteFixes(splitPanel, 'ui_9slice', [['sprite.balance', 11, /stretch.*uniform/i]]);

assertSilhouetteFixes(withCraft(contrast), 'crosshair', [
  ['sprite.coverage', 7.67, /reticle.*(arm|footprint)/i],
]);
assertSilhouetteFixes(offCenter, 'crosshair', [['sprite.balance', 11, /mirror.*reticle.*center/i]]);
assert.equal(definition(weakContrast, 'crosshair'), 12);
assertSilhouetteFixes(offCenter, 'hud_bar', [
  ['sprite.coverage', 7.5, /bar.*footprint/i],
  ['sprite.balance', 2.75, /frame.*fill.*contrast/i],
]);
assertSilhouetteFixes(weakContrast, 'hud_bar', [
  ['sprite.balance', 9.58, /frame.*fill.*contrast/i],
]);

assertSilhouetteFixes(withCraft(contrast), 'decal', [
  ['sprite.coverage', 12, /decal.*footprint/i],
  ['sprite.definition', 12, /soft alpha.*falloff/i],
]);
assertSilhouetteFixes(clipped, 'decal', [
  ['sprite.balance', 11, /decal.*center.*border/i],
  ['sprite.definition', 12, /soft alpha.*falloff/i],
]);

// Generic item/icon and tile guidance must still be bound to the same metrics.
for (const profile of ['item', 'icon'] as const) {
  assertSilhouetteFixes(clipped, profile, [
    ['sprite.coverage', 6.82, /Adjust sprite scale\/coverage/],
    ['sprite.balance', 8.25, /Center silhouette mass/],
  ]);
}
assertSilhouetteFixes(clipped, 'tile', [
  ['sprite.coverage', 12, /Adjust sprite scale\/coverage/],
  ['sprite.balance', 11, /Use seamless wrapping tile patterns/],
]);
assertSilhouetteFixes(
  { ...clipped, telemetry: { ...clipped.telemetry, authoredPatternPixels: 0 } },
  'tile',
  [['sprite.definition', 12, /Add structured brick\/plank\/voronoi\/blotch layers/]],
);

// A fully feathered footprint removes the alpha deduction, not just its text.
const feathered = rectangle(16, 48, 16, 48, (x, y) => [
  y < 32 ? 255 : 80,
  x < 20 || x >= 44 || y < 20 || y >= 44 ? 128 : 255,
]);
assert.equal(definition(feathered, 'decal'), 12);
assert.ok(
  !evaluateSpriteQuality(feathered, { profile: 'decal' }).topDeductions.some(
    (d) => d.metricId === 'sprite.definition',
  ),
);

// The existing inclusive half-point deduction threshold is independent of the
// guidance text. Vary one translucent texel on a 1,200-pixel decal footprint.
const alphaBoundary = (softPixels: number) =>
  rectangle(12, 52, 17, 47, (x, y) => [
    y < 32 ? 255 : 80,
    (y - 17) * 40 + x - 12 < softPixels ? 128 : 255,
  ]);
assertSilhouetteFixes(alphaBoundary(405), 'decal', [
  ['sprite.definition', 0.5, /soft alpha.*falloff/i],
]);
const belowDeduction = alphaBoundary(406);
assert.equal(definition(belowDeduction, 'decal'), 11.53);
assert.ok(
  !evaluateSpriteQuality(belowDeduction, {
    profile: 'decal',
  }).topDeductions.some((d) => d.metricId === 'sprite.definition'),
);

// Count actual byte visits through a non-owned canonical byte view, not wall
// time or a production-only instrumentation hook. The audit should copy once
// and every profile should add only its own traversals to the shared raster pass.
const countedAudit = (sprite: SpriteAuditInput, profile: SpriteProfile) => {
  let reads = 0;
  let copies = 0;
  const { rgba } = sprite.raster;
  const raster = {
    ...sprite.raster,
    rgba: {
      length: rgba.length,
      at: (index: number) => rgba.at(index),
      [Symbol.iterator]: () => rgba[Symbol.iterator](),
      copy: () => {
        copies += 1;
        return new Proxy(rgba.copy(), {
          get(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
            return Reflect.get(target, key, target);
          },
        });
      },
    },
  };
  const report = evaluateSpriteQuality({ ...sprite, raster }, { profile });
  assert.equal(copies, 1, profile);
  assert.deepEqual(report, evaluateSpriteQuality(sprite, { profile }));
  return { reads, report };
};

const fullPanel = (canvasSize: number, split: boolean): SpriteAuditInput => {
  const pixels = new Uint8Array(canvasSize * canvasSize * 4);
  const margin = canvasSize / 4;
  for (let y = 0; y < canvasSize; y += 1) {
    for (let x = 0; x < canvasSize; x += 1) {
      const border =
        x < margin || x >= canvasSize - margin || y < margin || y >= canvasSize - margin;
      const gray = split ? (x < canvasSize / 2 ? 64 : 224) : border ? 80 : 200;
      pixels.set([gray, gray, gray, 255], (y * canvasSize + x) * 4);
    }
  }
  return {
    ...inputFor(pixels, canvasSize * canvasSize, canvasSize),
    profile: 'ui_9slice',
    nineSlice: { left: margin, right: margin, top: margin, bottom: margin },
  };
};

const assertProfileVisits = (
  sprite: SpriteAuditInput,
  profile: SpriteProfile,
  expectedReads: number,
  score: number,
  balance: number,
  failed: readonly string[],
) => {
  const { reads, report } = countedAudit(sprite, profile);
  assert.equal(reads, expectedReads, `${profile}: byte visits`);
  assert.equal(report.score, score, profile);
  const seam = report.hardGates.find((g) => g.id === 'tile_seamless_wrap');
  assert.ok(seam);
  assert.equal(
    seam.message,
    profile === 'tile'
      ? balance === 0
        ? 'Wrap seam jump 0.000 <= 0.080.'
        : 'Tile wrap seam jump 0.312 exceeds 0.080.'
      : `Tile wrap seam not applicable to ${profile} profile.`,
  );
  assert.equal(report.pillars[0]?.metrics[1]?.value, balance, profile);
  assert.deepEqual(
    report.hardGates.filter((g) => !g.passed).map((g) => g.id),
    failed,
    profile,
  );
};

// Fixed score/gate values on a stretch-invariant panel and on a
// split panel that fails both the wrap and symmetry/stretch gates. The shared
// read totals exclude all three profile-specific passes. Exercise both the
// minimum and maximum supported canvas dimensions and effective overrides.
for (const [canvasSize, split, sharedReads] of [
  [64, false, 250626],
  [256, true, 4201200],
] as const) {
  const sprite = fullPanel(canvasSize, split);
  const area = canvasSize ** 2;
  // Each paired RGB distance reads 6 channels, each opaque symmetry texel
  // reads 17 bytes, and each opaque frame/fill texel reads 4 bytes.
  const wrapReads = 6 * (2 * (canvasSize - 1) ** 2 + 2 * canvasSize);
  const symmetryReads = 17 * area;
  const frameReads = 4 * area;
  // With quarter-canvas margins, the six stretch spans cover one canvas
  // area in total (center twice, corners excluded). Each texel reads 8
  // bytes in the two drift passes, plus one alpha read per center texel.
  const stretchReads = 8 * area + area / 4;
  const coverage = ['non_empty_canvas'];
  assertProfileVisits(sprite, 'item', sharedReads, 43, 0, coverage);
  assertProfileVisits(sprite, 'icon', sharedReads, 43, 0, coverage);
  assertProfileVisits(sprite, 'decal', sharedReads, 21, 4 * canvasSize - 4, [
    ...coverage,
    'decal_no_border_clip',
    'decal_soft_alpha',
  ]);
  assertProfileVisits(
    sprite,
    'tile',
    sharedReads + wrapReads,
    split ? 31 : 42,
    split ? 0.3123 : 0,
    split ? ['tile_seamless_wrap'] : [],
  );
  assertProfileVisits(
    sprite,
    'crosshair',
    sharedReads + symmetryReads,
    split ? 43 : 48,
    split ? 0.5 : 1,
    split ? [...coverage, 'crosshair_symmetry'] : coverage,
  );
  assertProfileVisits(
    sprite,
    'hud_bar',
    sharedReads + frameReads,
    split ? 44 : 41,
    split ? 0.3137 : 0.1782,
    coverage,
  );
  assertProfileVisits(
    sprite,
    'ui_9slice',
    sharedReads + frameReads + stretchReads,
    split ? 43 : 54,
    split ? 0 : 1,
    split ? ['nine_slice_margins', 'nine_slice_stretch_invariance'] : [],
  );
}

// Invalid or missing margins skip every stretch visit; a one-texel center
// needs just its fill read. No stale evidence may leak between these audits.
const stretchPanel = fullPanel(64, false);
const frameOnlyReads = 250626 + 4 * 64 ** 2;
for (const nineSlice of [
  undefined,
  { left: 32, right: 32, top: 16, bottom: 16 },
  { left: 16, right: 16, top: 32, bottom: 32 },
]) {
  const { reads, report } = countedAudit({ ...stretchPanel, nineSlice }, 'ui_9slice');
  assert.equal(reads, frameOnlyReads);
  assert.equal(report.pillars[0]?.metrics[1]?.value, 0);
  assert.deepEqual(
    report.hardGates.filter((g) => !g.passed).map((g) => g.id),
    ['nine_slice_margins', 'nine_slice_stretch_invariance'],
  );
}
const singleCenter = countedAudit(
  {
    ...stretchPanel,
    nineSlice: { left: 31, right: 32, top: 31, bottom: 32 },
  },
  'ui_9slice',
);
assert.equal(singleCenter.reads, frameOnlyReads + 1);
assert.equal(singleCenter.report.pillars[0]?.metrics[1]?.value, 1);
assert.ok(singleCenter.report.hardGates.every((g) => g.passed));

const alphaPatches = [
  { x: 8, alpha: 0.49, expected: 0 },
  { x: 20, alpha: 0.51, expected: 1 },
  { x: 32, alpha: 0.99, expected: 1 },
  { x: 44, alpha: 1.01, expected: 1 },
] as const;

for (const erase of [false, true]) {
  const shapes = alphaPatches.map(({ x, alpha }, i) => ({
    id: `patch_${i}`,
    op: 'shape',
    material: 'ink',
    shape: { kind: 'rect', at: [x, 8], size: [6, 6] },
    shade: { form: 'flat' },
    grain: { mode: 'none', amount: 0, seed: 0 },
    mirror: 'none',
    alpha: (alpha * (erase ? 2 : 1)) / 255,
  }));
  // Center the eraser's right edge on the sampled column for exactly half coverage.
  const erasers = alphaPatches.map(({ x }, i) => ({
    id: `erase_${i}`,
    op: 'erase',
    shape: { kind: 'rect', at: [x - 2, 6], size: [5.5, 10] },
    mirror: 'none',
  }));
  const build = compileSpriteDocument({
    masks: [],
    materials: [{ id: 'ink', ramp: { mode: 'auto', base: '#8c4b31', preset: 'warm' } }],
    item: {
      id: 'alpha_boundary',
      profile: 'decal',
      canvas: [size, size],
      layers: erase ? [...shapes, ...erasers] : shapes,
    },
  });
  if (!build.ok) throw new Error(JSON.stringify(build.diagnostics));
  const { raster, evidence, receipt, telemetry, png } = build.products[0]!;
  const bytes = raster.rgba.copy();
  const decoded = decodePngBytesRgba(png);
  assert.ok(decoded);
  for (const { x, expected } of alphaPatches) {
    const sample = 10 * size + x + 3;
    assert.equal(bytes[sample * 4 + 3], expected, `erase=${erase}, x=${x}`);
  }
  const stats = analyzeSpriteRaster(bytes, size, size);
  assert.deepEqual(receipt.bounds, [erase ? 12 : 20, 8, 50, 14]);
  assert.deepEqual(stats.bounds, receipt.bounds);
  assert.equal(stats.opaqueCount, erase ? 66 : 108);
  assert.equal(telemetry.opaquePixels, stats.opaqueCount);
  for (const [i, entry] of evidence.entries()) {
    const alpha = bytes[i * 4 + 3];
    assert.equal(decoded.rgba[i * 4 + 3], alpha, `erase=${erase}, PNG pixel=${i}`);
    assert.equal(entry !== null, alpha !== 0, `erase=${erase}, pixel=${i}`);
  }
}

const rich = new Uint8Array(size * size * 4);
for (let i = 0; i < size * size; i++)
  rich.set([(i % 16) * 16, ((i >> 4) % 16) * 16, (i >> 8) * 16, 255], 4 * i);
const palette = evaluateSpriteQuality(inputFor(rich, size * size))
  .pillars.flatMap((p) => p.metrics)
  .find((m) => m.id === 'sprite.paletteEconomy');
assert.ok(palette && palette.value > 140);
assert.ok(
  palette.score < palette.maxScore,
  'unconstrained rainbow color count cannot earn full palette discipline',
);
