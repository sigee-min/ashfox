import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';
import { evalShapeSdf, prepareMaskSdf } from '../../src/compiler/sprite/sdf';
import { prepareBadgeSdf } from '../../src/compiler/sprite/sdfBadge';
import { rasterizePartMaskSdf } from '../../src/compiler/sprite/shapes';
import {
  DISABLED_GRAIN,
  type BadgeVariant,
  type Point,
  type ShapeSpec,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from '../../src/project/sprite/contract';
import { readSpriteDocument } from '../../src/project/sprite/read';

const sample = (shape: ShapeSpec, x: number, y: number): number =>
  evalShapeSdf(shape, x, y, 64, 64, 'none').dist;

const near = (actual: number, expected: number): void => {
  assert.ok(Math.abs(actual - expected) < 1e-12, `expected ${expected}, got ${actual}`);
};

const concave: readonly Point[] = [
  [0, 0],
  [6, 0],
  [6, 2],
  [2, 2],
  [2, 2],
  [2, 6],
  [0, 6],
];

// A repeated vertex produces a zero-length edge, and the notch is outside in both windings.
for (const points of [concave, [...concave].reverse()]) {
  const polygon: ShapeSpec = { kind: 'polygon', points, radius: 0.25 };
  near(sample(polygon, 4, 1), -1.25);
  near(sample(polygon, 4, 4), 1.75);
  near(sample(polygon, 2, 2), -0.25);
  near(sample(polygon, -1, 3), 0.75);
}

const capsule: ShapeSpec = { kind: 'capsule', x1: 0, y1: 0, x2: 4, y2: 0, radius: 1, r2: 3 };
near(sample(capsule, -2, 0), 1);
near(sample(capsule, 2, 3), 1);
near(sample(capsule, 6, 0), -1);
// At the squared-length cutoff, the capsule collapses to the larger endpoint radius.
near(sample({ ...capsule, x2: 0 }, 0, 0), -3);
near(sample({ ...capsule, x2: 0.0001 }, 0, 0), -3);
near(sample({ ...capsule, x2: 0.00010001 }, 0, 0), -1);

const rect: ShapeSpec = { kind: 'rect', x: 0, y: 0, width: 10, height: 6, radius: 2, rotation: 90 };
near(sample(rect, 5, 8), 0);
near(sample(rect, 7, 8), Math.sqrt(5) - 2);
near(sample({ ...rect, chamfer: 3 }, 8, 8), 3 * Math.SQRT1_2);

const crossBadge = prepareBadgeSdf('cross', 20, 20, 10, 5, 90);
near(crossBadge(20, 20), -1.5);
near(crossBadge(20, 28.8), 0);
near(crossBadge(20, 29.8), 0.5);
near(prepareBadgeSdf('glyph', 0, 0, 10, 10, 0, '-', 1)(6.2, 0), 0);
const arrowBadge = prepareBadgeSdf('arrow', 0, 0, 10, 10, 0);
near(arrowBadge(0, 0), -2.6);
near(arrowBadge(-9, 0), 0);
near(arrowBadge(0, 5), 0.5);

const fixtureHashes = (variant: BadgeVariant, rotation: number) => {
  const shapes: readonly ShapeSpec[] = [
    { ...rect, x: 4, y: 5, width: 28, height: 18, chamfer: 4, rotation },
    {
      kind: 'polygon',
      points: [
        [5, 33],
        [29, 32],
        [18, 44],
        [27, 53],
        [5, 54],
      ],
      radius: 1.25,
    },
    { ...capsule, x1: 35, y1: 15, x2: 54, y2: 20, radius: 2.5, r2: 4 },
    { kind: 'badge', variant, cx: 46, cy: 38, rx: 12, ry: 9, rotation },
    { kind: 'badge', variant: 'cross', cx: 15, cy: 23, rx: 7, ry: 4, rotation },
    { kind: 'badge', variant: 'glyph', cx: 45, cy: 53, rx: 8, ry: 5, rotation, text: '?' },
  ];
  const built = compileSpriteDocument({
    masks: [],
    materials: [{ id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } }],
    item: {
      id: 'sdf_fixtures',
      canvas: [64, 64],
      profile: 'item',
      layers: shapes.map((shape, i) => ({
        id: `shape_${i}`,
        op: 'shape',
        material: 'gold',
        shade: { form: 'round', model: 'gold', light: 'top_left', contrast: 2, specular: 2 },
        shape,
      })),
    },
  });
  assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
  const { productHash, pngHash } = built.products[0]!.receipt;
  return { productHash, pngHash };
};

assert.deepEqual(fixtureHashes('arrow', 33), {
  productHash: 'sha256:c02ffa5a78da1d804d8ee7490483baacf0395b1e726a92b55d87ea6984247c52',
  pngHash: 'sha256:59ca5365d821b9ffb938741d759b7f5b16b2fd795026102b7017866a5b5d83c2',
});
assert.deepEqual(fixtureHashes('bolt', -57), {
  productHash: 'sha256:a0bc452dcc688c79f8b110b58dfde6c5498ec3df3fac45bdecc5003068708784',
  pngHash: 'sha256:6c2a5027832e68074e5583a6273d453b8a03c7834de0a4896f569da266d95ab2',
});

const countMathCalls = <T>(run: () => T) => {
  const { cos, sin, hypot, sqrt } = Math;
  let cosCount = 0;
  let sinCount = 0;
  let hypotCount = 0;
  let sqrtCount = 0;
  Math.cos = (v) => ((cosCount += 1), cos(v));
  Math.sin = (v) => ((sinCount += 1), sin(v));
  Math.hypot = (...v) => ((hypotCount += 1), hypot(...v));
  Math.sqrt = (v) => ((sqrtCount += 1), sqrt(v));
  try {
    return { result: run(), cos: cosCount, sin: sinCount, hypot: hypotCount, sqrt: sqrtCount };
  } finally {
    Math.cos = cos;
    Math.sin = sin;
    Math.hypot = hypot;
    Math.sqrt = sqrt;
  }
};

for (const variant of ['arrow', 'bolt', 'crown', 'chevron'] as const) {
  const evalBadge = prepareBadgeSdf(variant, 1, 1, 6, 9, 41);
  const counts = countMathCalls(() => evalBadge(4, 2));
  assert.ok(Number.isFinite(counts.result));
  assert.equal(counts.sqrt + counts.hypot, 1, variant);
  assert.equal(counts.cos, 0, `${variant} must not recompute rotation cos per sample`);
  assert.equal(counts.sin, 0, `${variant} must not recompute rotation sin per sample`);
}
{
  const evalGlyph = prepareBadgeSdf('glyph', 1, 1, 6, 9, 41, '8', 1);
  const counts = countMathCalls(() => evalGlyph(4, 2));
  assert.ok(Number.isFinite(counts.result));
  assert.equal(counts.sqrt + counts.hypot, 1);
  assert.equal(counts.cos, 0);
  assert.equal(counts.sin, 0);
}
{
  const counts = countMathCalls(() => sample({ kind: 'polygon', points: concave }, 4, 4));
  assert.ok(Number.isFinite(counts.result));
  assert.equal(counts.sqrt + counts.hypot, 1);
}

// Curve-heavy + rotated + reused-mask exact output hash invariance oracle (issue #1200).
const pts = (...coords: number[]): Point[] => {
  const out: Point[] = [];
  for (let i = 0; i < coords.length; i += 2) out.push([coords[i]!, coords[i + 1]!]);
  return out;
};
const roundShade = (model: 'gold' | 'metal', specular = 1) => ({
  form: 'round',
  model,
  light: 'top_left',
  contrast: 2,
  specular,
});
const bevelShade = (x1: number, y1: number, x2: number, y2: number, specular: number) => ({
  form: 'bevel',
  model: 'blade',
  light: 'top_left',
  contrast: 2,
  specular,
  axis: [
    [x1, y1],
    [x2, y2],
  ],
});
const blade = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  base_width: number,
  tip_width: number,
  belly: number,
  curve: number,
): ShapeSpec => ({ kind: 'blade', x1, y1, x2, y2, base_width, tip_width, belly, curve });
const bezier = (points: readonly Point[], thickness: number, end_thickness: number): ShapeSpec => ({
  kind: 'bezier',
  points,
  thickness,
  end_thickness,
});
const arc = (
  cx: number,
  cy: number,
  radius: number,
  thickness: number,
  start_deg: number,
  end_deg: number,
  cap: 'round' | 'flat',
): ShapeSpec => ({ kind: 'arc', cx, cy, radius, thickness, start_deg, end_deg, cap });
const shapeLayer = (id: string, material: string, shade: object, shape: ShapeSpec) => ({
  id,
  op: 'shape',
  material,
  shade,
  shape,
});
const partLayer = (
  id: string,
  at: Point,
  scale: number,
  mirror: 'none' | 'x' | 'xy',
  material: 'gold' | 'steel',
) => ({
  id,
  op: 'part',
  mask: 'crest_blade',
  at,
  scale,
  mirror,
  material,
  shade: roundShade(material === 'gold' ? 'gold' : 'metal'),
});

const curveBuilt = compileSpriteDocument(
  {
    masks: [
      {
        id: 'crest_blade',
        width: 24,
        height: 24,
        mirror: 'none',
        shapes: [
          { mode: 'add', shape: blade(3, 21, 20, 3, 6, 1.5, 2.2, 3.5) },
          { mode: 'add', shape: bezier(pts(2, 18, 9, 4, 15, 20, 22, 6), 3.2, 1.2) },
          { mode: 'add', shape: { kind: 'ellipse', cx: 12, cy: 12, rx: 5, ry: 3, rotation: 37 } },
          {
            mode: 'subtract',
            shape: { kind: 'rect', x: 9, y: 9, width: 6, height: 4, radius: 0.8, rotation: -24 },
          },
        ],
      },
    ],
    materials: [
      { id: 'steel', ramp: { mode: 'auto', base: '#7b93a8', preset: 'metal' } },
      { id: 'gold', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } },
    ],
    item: {
      id: 'curve_mask_oracle',
      canvas: [64, 64],
      profile: 'item',
      layers: [
        shapeLayer(
          'curved_blade',
          'steel',
          bevelShade(10, 54, 52, 10, 2),
          blade(10, 54, 52, 10, 11, 2, 3, 6),
        ),
        shapeLayer(
          'straight_blade',
          'steel',
          bevelShade(8, 14, 26, 34, 1),
          blade(8, 14, 26, 34, 5, 1, 0, -3),
        ),
        shapeLayer(
          'quad_bezier',
          'gold',
          roundShade('gold', 2),
          bezier(pts(8, 48, 24, 18, 56, 46), 4.5, 1.5),
        ),
        shapeLayer(
          'cubic_bezier',
          'gold',
          roundShade('gold'),
          bezier(pts(6, 30, 20, 6, 42, 58, 58, 22), 3.5, 1.5),
        ),
        shapeLayer('arc_round', 'gold', roundShade('gold'), arc(32, 32, 18, 3, -35, 110, 'round')),
        shapeLayer(
          'arc_flat',
          'steel',
          roundShade('metal'),
          arc(32, 32, 13, 2.5, 140, 285, 'flat'),
        ),
        shapeLayer('star_rot', 'gold', roundShade('gold', 2), {
          kind: 'star',
          cx: 48,
          cy: 48,
          outer_r: 9,
          inner_r: 4,
          points: 5,
          rotation: 29,
          roundness: 0.5,
        }),
        partLayer('part_a', [4, 4], 0.9, 'none', 'gold'),
        partLayer('part_b', [34, 6], 0.85, 'x', 'steel'),
        partLayer('part_c', [18, 36], 0.75, 'xy', 'gold'),
      ],
    },
  },
  'oracle.ashfox',
);
assert.ok(curveBuilt.ok, curveBuilt.ok ? '' : JSON.stringify(curveBuilt.diagnostics));
assert.deepEqual(
  {
    productHash: curveBuilt.products[0]!.receipt.productHash,
    pngHash: curveBuilt.products[0]!.receipt.pngHash,
  },
  {
    productHash: 'sha256:2efdfc372cd87e0faf540b08daec9c85f7a1a78c02df6b5d1b9e9bc8f0ec72d4',
    pngHash: 'sha256:1d4a45486580b2810091a950a803f694d6daa5d0baee87b5dfb641c99eca148b',
  },
);

// Rotation trig runs O(1) per shape placement regardless of canvas size (64x64 vs 128x128).
const trigShapes: readonly ShapeSpec[] = [
  { kind: 'rect', x: 8, y: 8, width: 24, height: 14, radius: 2, rotation: 31 },
  { kind: 'ellipse', cx: 36, cy: 20, rx: 14, ry: 8, rotation: -42 },
  arc(30, 36, 14, 3, 15, 145, 'round'),
  arc(30, 36, 9, 2, 185, 320, 'flat'),
  { kind: 'badge', variant: 'hex', cx: 48, cy: 48, rx: 9, ry: 9, rotation: 19 },
  blade(6, 56, 52, 12, 6, 1, 0, 5),
  bezier(pts(8, 44, 22, 10, 42, 54, 56, 20), 3, 1.5),
  { kind: 'rect', x: 2, y: 2, width: 12, height: 12, rotation: 0 },
];
const measurePaintTrig = (size: 64 | 128) => {
  const doc = readSpriteDocument(
    {
      masks: [],
      materials: [
        { id: 'steel', ramp: { mode: 'explicit', colors: ['#222222', '#777777', '#dddddd'] } },
      ],
      item: {
        id: `trig_${size}`,
        canvas: [size, size],
        profile: 'item',
        layers: trigShapes.map((shape, i) =>
          shapeLayer(`s_${i}`, 'steel', { form: 'flat' }, shape),
        ),
      },
    },
    `trig_${size}.ashfox`,
  );
  const ramps = buildMaterialRamps(doc.materials);
  return countMathCalls(() => paintSpriteStages(doc, ramps));
};
// 1 rect + 1 ellipse + 2 per arc (midDeg + halfSpan) * 2 arcs + 1 badge = 7 cos / 7 sin.
const trig64 = measurePaintTrig(64);
const trig128 = measurePaintTrig(128);
assert.equal(trig64.cos, 7);
assert.equal(trig64.sin, 7);
assert.equal(trig128.cos, 7);
assert.equal(trig128.sin, 7);

// Blade and Bezier control geometry setup runs O(1) across 1,000 SDF evaluations.
let bladeCurveReads = 0;
const frozenBlade = blade(4, 58, 58, 6, 8, 1.5, 0, 7);
Object.defineProperty(frozenBlade, 'curve', {
  enumerable: true,
  get: () => ((bladeCurveReads += 1), 7),
});
Object.freeze(frozenBlade);
const bladeCounts = countMathCalls(() => {
  let sum = 0;
  for (let i = 0; i < 1000; i += 1) {
    sum += evalShapeSdf(frozenBlade, (i % 64) + 0.5, Math.floor(i / 64) + 0.5, 64, 64, 'xy').dist;
  }
  return sum;
});
assert.ok(Number.isFinite(bladeCounts.result));
assert.equal(bladeCurveReads, 1);
assert.equal(bladeCounts.hypot, 1);

let bezierPointsReads = 0;
const frozenPts: readonly Point[] = Object.freeze(
  pts(4, 48, 20, 8, 44, 56, 60, 14).map((pt) => Object.freeze(pt)),
);
const frozenBezier = bezier(frozenPts, 4, 1.5);
Object.defineProperty(frozenBezier, 'points', {
  enumerable: true,
  get: () => ((bezierPointsReads += 1), frozenPts),
});
Object.freeze(frozenBezier);
assert.ok(Number.isFinite(evalShapeSdf(frozenBezier, 12.5, 24.5, 64, 64, 'none').dist));
const bezierReadsAfterFirst = bezierPointsReads;
assert.ok(bezierReadsAfterFirst > 0);
for (let i = 0; i < 1000; i += 1) {
  assert.ok(
    Number.isFinite(
      evalShapeSdf(frozenBezier, (i % 64) + 0.5, Math.floor(i / 64) + 0.5, 64, 64, 'none').dist,
    ),
  );
}
assert.equal(bezierPointsReads, bezierReadsAfterFirst);

// Reused masks prepare once per placement (and share frozen shape descriptors across placements).
const maskRect: ShapeSpec = { kind: 'rect', x: 4, y: 4, width: 16, height: 10, rotation: 27 };
const maskEllipse: ShapeSpec = { kind: 'ellipse', cx: 12, cy: 12, rx: 7, ry: 4, rotation: -18 };
const unfrozenMask: SpriteMask = {
  id: 'unfrozen_mask',
  width: 24,
  height: 24,
  mirror: 'none',
  shapes: [
    { mode: 'add', shape: { ...maskRect } },
    { mode: 'add', shape: { ...maskEllipse } },
  ],
};
const unfrozenMaskCounts = countMathCalls(() =>
  rasterizePartMaskSdf(unfrozenMask, 64, 64, 16, 16, 1, 'none'),
);
assert.equal(unfrozenMaskCounts.cos, 2);
assert.equal(unfrozenMaskCounts.sin, 2);

const frozenMask: SpriteMask = Object.freeze({
  id: 'frozen_mask',
  width: 24,
  height: 24,
  mirror: 'none',
  shapes: Object.freeze([
    Object.freeze({ mode: 'add' as const, shape: Object.freeze({ ...maskRect }) }),
    Object.freeze({ mode: 'add' as const, shape: Object.freeze({ ...maskEllipse }) }),
  ]),
});
const frozenMaskCounts = countMathCalls(() => {
  rasterizePartMaskSdf(frozenMask, 64, 64, 4, 4, 1, 'none');
  rasterizePartMaskSdf(frozenMask, 64, 64, 24, 12, 0.9, 'x');
  rasterizePartMaskSdf(frozenMask, 64, 64, 10, 32, 0.8, 'xy');
});
assert.equal(frozenMaskCounts.cos, 2);
assert.equal(frozenMaskCounts.sin, 2);

// Unfrozen shapes remain safe against caller mutation, and degenerate curves remain finite.
const mutableBlade = {
  kind: 'blade' as const,
  x1: 10,
  y1: 30,
  x2: 50,
  y2: 30,
  base_width: 6,
  tip_width: 6,
  belly: 0,
  curve: 0,
};
const straightDist = sample(mutableBlade, 30, 30);
mutableBlade.curve = 12;
assert.notEqual(straightDist, sample(mutableBlade, 30, 30));
near(sample(blade(12, 12, 12, 12, 4, 4, 0, 5), 15, 16), 3);
near(sample(bezier(pts(12, 12, 12, 12, 12, 12), 4, 4), 15, 16), 3);

// Clip insets: negative insets expand smoothly without sentinel truncation, alongside positive,
// mirrored, chained, and part-mask clip targets.
const clipMaterials: SpriteDocument['materials'] = [
  { id: 'base', ramp: { mode: 'auto', base: '#304050', preset: 'cool' } },
  { id: 'cover', ramp: { mode: 'auto', base: '#d8a642', preset: 'warm' } },
];
const clipRamps = buildMaterialRamps(clipMaterials);
const flatShade = { form: 'flat' as const };
const noGrain = DISABLED_GRAIN;
const fullCanvasRect: ShapeSpec = { kind: 'rect', x: 0, y: 0, width: 64, height: 64 };

const renderClipLayers = (layers: readonly SpriteLayer[], masks: readonly SpriteMask[] = []) =>
  paintSpriteStages(
    {
      masks,
      materials: clipMaterials,
      item: { id: 'clip_inset_test', canvas: [64, 64], profile: 'item', layers },
    },
    clipRamps,
  ).final;

const assertAlphaMatchesAnalytical = (
  label: string,
  rgba: Uint8Array,
  width: number,
  height: number,
  evalDist: (px: number, py: number) => number,
): void => {
  let opaqueInside = 0;
  let clearOutside = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = rgba[(y * width + x) * 4 + 3]!;
      const dist = evalDist(x + 0.5, y + 0.5);
      if (dist <= -1.25) {
        assert.equal(alpha, 255, `${label}: expected opaque at (${x},${y}), dist=${dist}`);
        opaqueInside += 1;
      } else if (dist >= 1.75) {
        assert.equal(alpha, 0, `${label}: expected transparent at (${x},${y}), dist=${dist}`);
        clearOutside += 1;
      }
    }
  }
  assert.ok(opaqueInside > 0, `${label}: expected non-empty interior`);
  assert.ok(clearOutside > 0, `${label}: expected non-empty exterior`);
};

// 1. Negative inset on circular and eccentric ellipses expands smoothly and symmetrically.
{
  const target: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 6, ry: 6 };
  const result = renderClipLayers([
    {
      id: 'target',
      op: 'shape',
      shape: target,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'target',
      inset: -16,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assertAlphaMatchesAnalytical(
    'negative-inset-circle',
    rgba,
    64,
    64,
    (px, py) => evalShapeSdf(target, px, py, 64, 64, 'none').dist - 16,
  );
  // Check 4-way quadrant symmetry across the full expanded contour.
  for (let y = 0; y < 32; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      const a00 = rgba[(y * 64 + x) * 4 + 3]!;
      const a10 = rgba[(y * 64 + (63 - x)) * 4 + 3]!;
      const a01 = rgba[((63 - y) * 64 + x) * 4 + 3]!;
      const a11 = rgba[((63 - y) * 64 + (63 - x)) * 4 + 3]!;
      assert.equal(a00, a10, `horizontal symmetry mismatch at (${x},${y})`);
      assert.equal(a00, a01, `vertical symmetry mismatch at (${x},${y})`);
      assert.equal(a00, a11, `diagonal symmetry mismatch at (${x},${y})`);
    }
  }
}

{
  // Eccentric ellipse where approximate SDF underestimates Euclidean distance beyond rx + |inset|.
  const eccentric: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 14, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'eccentric',
      op: 'shape',
      shape: eccentric,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'eccentric',
      inset: -12,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'negative-inset-eccentric',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(eccentric, px, py, 64, 64, 'none').dist - 12,
  );
}

{
  // Large negative inset reaching all four canvas bounds without truncation.
  const tiny: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 4, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'tiny',
      op: 'shape',
      shape: tiny,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
    },
    {
      id: 'full_expand',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'tiny',
      inset: -44,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assert.equal(rgba[(0 * 64 + 0) * 4 + 3], 255);
  assert.equal(rgba[(0 * 64 + 63) * 4 + 3], 255);
  assert.equal(rgba[(63 * 64 + 0) * 4 + 3], 255);
  assert.equal(rgba[(63 * 64 + 63) * 4 + 3], 255);
}

// 2. Positive inset shrinks the clipped consumer cleanly against analytical distance.
{
  const target: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 20, ry: 20 };
  const result = renderClipLayers([
    {
      id: 'target',
      op: 'shape',
      shape: target,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'shrunk',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'target',
      inset: 6,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'positive-inset-circle',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(target, px, py, 64, 64, 'none').dist + 6,
  );
}

// 3. Mirrored clip target expands both mirrored lobes symmetrically.
{
  const lobe: ShapeSpec = { kind: 'ellipse', cx: 16, cy: 32, rx: 4, ry: 4 };
  const result = renderClipLayers([
    {
      id: 'mirrored',
      op: 'shape',
      shape: lobe,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'x',
      clip: 'canvas',
    },
    {
      id: 'expanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'mirrored',
      inset: -10,
    },
  ]);
  assert.equal(result.telemetry.clipOverflowCount, 0);
  const rgba = result.raster.rgba.copy();
  assertAlphaMatchesAnalytical(
    'mirrored-negative-inset',
    rgba,
    64,
    64,
    (px, py) => evalShapeSdf(lobe, px, py, 64, 64, 'x').dist - 10,
  );
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 32; x += 1) {
      assert.equal(rgba[(y * 64 + x) * 4 + 3], rgba[(y * 64 + (63 - x)) * 4 + 3]);
    }
  }
}

// 4. Chained clips propagate outward domain expansion through negative and mixed-sign chains.
{
  const seed: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 4, ry: 4 };
  const negChain = renderClipLayers([
    {
      id: 'seed',
      op: 'shape',
      shape: seed,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'mid',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'seed',
      inset: -6,
      alpha: 0,
    },
    {
      id: 'outer',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'mid',
      inset: -8,
    },
  ]);
  assert.equal(negChain.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'chained-negative-inset',
    negChain.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(seed, px, py, 64, 64, 'none').dist - 14,
  );

  const mixedSeed: ShapeSpec = { kind: 'ellipse', cx: 32, cy: 32, rx: 8, ry: 8 };
  const mixedChain = renderClipLayers([
    {
      id: 'seed',
      op: 'shape',
      shape: mixedSeed,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      alpha: 0,
    },
    {
      id: 'shrunk',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'base',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'seed',
      inset: 4,
      alpha: 0,
    },
    {
      id: 'reexpanded',
      op: 'shape',
      shape: fullCanvasRect,
      material: 'cover',
      shade: flatShade,
      grain: noGrain,
      mirror: 'none',
      clip: 'canvas',
      clip_to: 'shrunk',
      inset: -14,
    },
  ]);
  assert.equal(mixedChain.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'chained-mixed-inset',
    mixedChain.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalShapeSdf(mixedSeed, px, py, 64, 64, 'none').dist - 10,
  );
}

// 5. Part mask clip target expands beyond its mask placement box on negative inset.
{
  const partMask: SpriteMask = {
    id: 'orb_mask',
    width: 16,
    height: 16,
    mirror: 'none',
    shapes: [{ mode: 'add', shape: { kind: 'ellipse', cx: 8, cy: 8, rx: 5, ry: 5 } }],
  };
  const evalMask = prepareMaskSdf(partMask, 24, 24, 1, 'none');
  const result = renderClipLayers(
    [
      {
        id: 'part_target',
        op: 'part',
        mask: 'orb_mask',
        material: 'base',
        at: [24, 24],
        shade: flatShade,
        grain: noGrain,
        mirror: 'none',
      },
      {
        id: 'expanded',
        op: 'shape',
        shape: fullCanvasRect,
        material: 'cover',
        shade: flatShade,
        grain: noGrain,
        mirror: 'none',
        clip: 'canvas',
        clip_to: 'part_target',
        inset: -12,
      },
    ],
    [partMask],
  );
  assert.equal(result.telemetry.clipOverflowCount, 0);
  assertAlphaMatchesAnalytical(
    'part-mask-negative-inset',
    result.raster.rgba.copy(),
    64,
    64,
    (px, py) => evalMask(px, py).dist - 12,
  );
}
