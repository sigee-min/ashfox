import { shapeSource } from '../support/shapeSource';
import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { readSpriteDocument } from '../../src/project/sprite/read';
import { readShape } from '../../src/textures/shape/readShape';
import { evalShapeSdf } from '../../src/textures/shape/sdf';
import { shapeBounds } from '../../src/compiler/sprite/shapeBounds';
import {
  createSdfScratchBuffers,
  rasterizeFullCanvasSdf,
  rasterizeSdfLayer,
} from '../../src/compiler/sprite/shapes';
import { BADGE_VARIANTS, type MirrorMode, type ShapeSpec } from '../../src/textures/shape/contract';

type Badge = Extract<ShapeSpec, { kind: 'badge' }>;

const thinGlyph: Badge = {
  kind: 'badge',
  variant: 'glyph',
  text: '2',
  cx: 17.25,
  cy: 24.75,
  rx: 9,
  ry: 6,
  rotation: -32,
  stroke: 0.25,
};
const thinChevron: Badge = {
  kind: 'badge',
  variant: 'chevron',
  cx: 44.75,
  cy: 36.25,
  rx: 10,
  ry: 7,
  rotation: 45,
  stroke: 0.5,
};

const thinSprite = compileSpriteDocument({
  masks: [],
  materials: [{ id: 'ink', ramp: { mode: 'explicit', colors: ['#223344', '#557799', '#99bbdd'] } }],
  item: {
    id: 'thin_badges',
    canvas: [64, 64],
    profile: 'item',
    layers: [thinGlyph, thinChevron].map((shape, i) => ({
      id: `badge_${i}`,
      op: 'shape',
      material: 'ink',
      shade: { form: 'flat' },
      shape: shapeSource(shape),
    })),
  },
});
assert.ok(thinSprite.ok, thinSprite.ok ? '' : JSON.stringify(thinSprite.diagnostics));
assert.equal(
  thinSprite.products[0]!.receipt.pngHash,
  'sha256:da88a73928bdbf607faac87b80421c0163fa791755f9d9140d8da6b81b7d78e1',
);

const assertCoverage = (shape: Badge, mirror: MirrorMode = 'none', feather = 0): void => {
  const width = 96;
  const height = 80;
  const sample = (x: number, y: number) => evalShapeSdf(shape, x, y, width, height, mirror);
  const bounds = shapeBounds(shape, width, height, mirror, feather);
  const bounded = rasterizeSdfLayer(sample, width, height, bounds, null, 0, feather);
  const full = rasterizeSdfLayer(sample, width, height, [0, 0, width, height], null, 0, feather);
  const label = JSON.stringify({ shape, mirror, feather });
  assert.ok(
    full.coverage.some((value) => value > 0),
    label,
  );
  const [x0, y0, x1, y1] = full.bounds;
  assert.ok(bounds[0] <= x0 && bounds[1] <= y0 && bounds[2] >= x1 && bounds[3] >= y1, label);
  assert.equal(
    Buffer.compare(Buffer.from(bounded.coverage.buffer), Buffer.from(full.coverage.buffer)),
    0,
    label,
  );
};

assertCoverage(thinGlyph);
assertCoverage(thinChevron);

// Both strokes extend beyond the former fixed padding while remaining well inside the canvas.
assertCoverage({ ...thinGlyph, cx: 47.75, cy: 39.5, rx: 11, ry: 3, rotation: 26, stroke: 8 });
assertCoverage(
  { ...thinChevron, cx: 48.25, cy: 39.75, rx: 3, ry: 12, rotation: -64, stroke: 8 },
  'none',
  2,
);

// Minimum radius, maximum authored stroke, quarter turn, mirror, and canvas edges.
assertCoverage(
  { ...thinGlyph, cx: 3.25, cy: 39.5, rx: 0.5, ry: 19, rotation: 90, stroke: 96 },
  'x',
);
assertCoverage(
  { ...thinChevron, cx: 24.25, cy: 74.75, rx: 18, ry: 0.5, rotation: 0, stroke: 1.5 },
  'xy',
);
assertCoverage({ ...thinChevron, cx: -31.25, cy: 39.75, rx: 3, ry: 11, rotation: 90, stroke: 10 });

// At this aspect ratio the subpixel coverage halo spans several horizontal pixels.
assertCoverage({ ...thinGlyph, text: '-', cx: 48.125, cy: 40.125, rx: 22, ry: 0.5, rotation: 0 });

// Compare the retained badge clip field with a full-canvas field at the subpixel boundary.
const clipBadge: Badge = { ...thinGlyph, text: '-', cx: 48.125, cy: 40.125, rotation: 0 };
const clipSample = (x: number, y: number) => evalShapeSdf(clipBadge, x, y, 96, 80, 'none');
const clipBounds = shapeBounds(clipBadge, 96, 80, 'none');
const canvasBounds = [0, 0, 96, 80] as const;
const clipCoverage = (bounds: typeof clipBounds): Buffer => {
  const { sdf } = rasterizeSdfLayer(clipSample, 96, 80, bounds);
  const painted = rasterizeSdfLayer(() => ({ dist: -2 }), 96, 80, canvasBounds, sdf);
  return Buffer.from(painted.coverage.buffer);
};
assert.equal(Buffer.compare(clipCoverage(clipBounds), clipCoverage(canvasBounds)), 0);

// Zero-inset patterns must preserve the tip of a thin retained glyph.
const patternClipBadge: Badge = {
  kind: 'badge',
  variant: 'glyph',
  text: '-',
  cx: 40,
  cy: 40.5,
  rx: 20,
  ry: 1,
  rotation: 0,
  stroke: 0.25,
};
const patternClipSample = (x: number, y: number) =>
  evalShapeSdf(patternClipBadge, x, y, 96, 80, 'none');
const patternClipBounds = shapeBounds(patternClipBadge, 96, 80, 'none');
const patternClipCoverage = (bounds: typeof patternClipBounds): Float32Array => {
  const { sdf } = rasterizeSdfLayer(patternClipSample, 96, 80, bounds);
  const region = rasterizeFullCanvasSdf(96, 80, sdf, 0, createSdfScratchBuffers(96, 80), false);
  return region.coverage.slice();
};
const boundedPatternCov = patternClipCoverage(patternClipBounds);
const fullPatternCov = patternClipCoverage(canvasBounds);
assert.ok(fullPatternCov[40 * 96 + 55]! > 0);
assert.equal(fullPatternCov[40 * 96 + 61], 0);
assert.equal(
  Buffer.compare(Buffer.from(boundedPatternCov.buffer), Buffer.from(fullPatternCov.buffer)),
  0,
);

const compilePatternClipSprite = (withPattern: boolean) => {
  const res = compileSpriteDocument({
    masks: [],
    materials: [
      { id: 'bg', ramp: { mode: 'explicit', colors: ['#101010', '#202020', '#303030'] } },
      { id: 'ink', ramp: { mode: 'explicit', colors: ['#223344', '#557799', '#99bbdd'] } },
      { id: 'glow', ramp: { mode: 'explicit', colors: ['#cccccc', '#e6e6e6', '#ffffff'] } },
    ],
    item: {
      id: 'pattern_clip_badge',
      canvas: [64, 64],
      profile: 'item',
      layers: [
        {
          id: 'bg',
          op: 'shape',
          material: 'bg',
          shade: { form: 'flat' },
          shape: { kind: 'rect', at: [0, 0], size: [64, 64] },
        },
        {
          id: 'dash',
          op: 'shape',
          material: 'ink',
          shade: { form: 'flat' },
          shape: shapeSource(patternClipBadge),
        },
        ...(withPattern
          ? [
              {
                id: 'dash_pat',
                op: 'pattern' as const,
                material: 'glow',
                pattern: { kind: 'blotch' as const, scale: 8, density: 1, seed: 1 },
                clip: 'canvas' as const,
                clip_to: 'dash',
                inset: 0,
                alpha: 1,
              },
            ]
          : []),
      ],
    },
  });
  assert.ok(res.ok, res.ok ? '' : JSON.stringify(res.diagnostics));
  return res.products[0]!.raster.rgba.copy();
};
const withoutPattern = compilePatternClipSprite(false);
const withPattern = compilePatternClipSprite(true);
const tipOffset = (40 * 64 + 55) * 4;
assert.ok(withPattern[tipOffset]! > withoutPattern[tipOffset]!);

// Default stroke and the coverage halo must also scale with the axes.
for (const variant of BADGE_VARIANTS) {
  const badge: Badge = {
    kind: 'badge',
    variant,
    ...(variant === 'glyph' ? { text: '+' } : {}),
    cx: 47.125,
    cy: 39.375,
    rx: 28,
    ry: 0.5,
    rotation: 13,
  };
  assertCoverage(badge);
  const read = (value: Badge) => readShape('badge.ashfox', shapeSource(value), 96, 80, '/shape');
  assert.deepEqual(read(badge), badge);
  const stroked = { ...badge, stroke: 2 };
  if (variant === 'glyph' || variant === 'chevron') {
    assert.deepEqual(read(stroked), stroked);
  } else {
    assert.throws(
      () => read(stroked),
      {
        name: 'SpriteInputError',
        message: /^\/shape\/stroke: expected omit stroke/,
      },
      variant,
    );
  }
}

const material = 'lichen';
const solid = { kind: 'solid' };
const shade = { form: 'flat' };
const canvasRect = { kind: 'rect', at: [0, 0], size: [64, 64] };
const fill = { id: 'paper', op: 'fill', material, pattern: solid };
const curved = {
  id: 'dew',
  op: 'shape',
  material,
  shade,
  shape: { kind: 'ellipse', at: [12.25, 10.75], rx: 18, ry: 14 },
};

const renderAlpha = (layers: readonly unknown[]) => {
  const doc = readSpriteDocument({
    masks: [],
    materials: [{ id: material, ramp: { mode: 'auto', base: '#507541', preset: 'cool' } }],
    item: { id: 'lichen_window', canvas: [64, 64], profile: 'item', layers },
  });
  const { raster } = paintSpriteStages(doc, buildMaterialRamps(doc.materials)).final;
  return raster.rgba.copy().filter((_, i) => i % 4 === 3);
};

const compareClips = (target: typeof fill | typeof curved, inset: number) => {
  const mask = { ...target, alpha: 0 };
  const clip = { id: 'window', clip_to: target.id, inset };
  const shape = renderAlpha([mask, { ...clip, op: 'shape', material, shade, shape: canvasRect }]);
  const pattern = renderAlpha([mask, { ...clip, op: 'pattern', material, pattern: solid }]);
  const erased = renderAlpha([
    { ...fill, id: 'backing' },
    mask,
    { ...clip, op: 'erase', shape: canvasRect },
  ]);
  assert.deepEqual(pattern, shape, target.id + ' inset ' + inset);
  assert.deepEqual(
    erased,
    shape.map((alpha) => 255 - alpha),
  );
  return shape;
};

for (const inset of [-0.375, 0, 0.3125]) {
  const alpha = compareClips(curved, inset);
  assert.ok(alpha.some((byte) => byte > 0 && byte < 255));
}
const border = compareClips(fill, 0.625);
assert.ok(border[0]! > 0 && border[0]! < 255);
assert.equal(border[0], border[4095]);
assert.ok(compareClips(curved, 32).every((byte) => byte === 0));

// A constant field cancels the inset exactly at every subpixel, including the lone corner.
const scratch = createSdfScratchBuffers(1, 1);
const field = Float32Array.of(-0.375);
const clipped = rasterizeFullCanvasSdf(1, 1, field, 0.375, scratch, true);
assert.equal(clipped.coverage[0], 0.5);
assert.equal(clipped.sdf[0], 0);
assert.equal(rasterizeFullCanvasSdf(1, 1, null, 0, scratch, false).coverage[0], 1);
assert.equal(clipped.sdf[0], 0);
assert.throws(() => rasterizeFullCanvasSdf(2, 1, field, 0, scratch, false), RangeError);
