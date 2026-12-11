import assert from 'node:assert/strict';
import { compileSpriteDocument } from '../../src/compiler/sprite/compile';
import { evalShapeSdf } from '../../src/compiler/sprite/sdf';
import { evalBadgeSdf } from '../../src/compiler/sprite/sdfBadge';
import type { BadgeVariant, Point, ShapeSpec } from '../../src/project/sprite/contract';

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

near(evalBadgeSdf('cross', 20, 20, 20, 20, 10, 5, 90), -1.5);
near(evalBadgeSdf('cross', 20, 28.8, 20, 20, 10, 5, 90), 0);
near(evalBadgeSdf('cross', 20, 29.8, 20, 20, 10, 5, 90), 0.5);
near(evalBadgeSdf('glyph', 6.2, 0, 0, 0, 10, 10, 0, '-', 1), 0);
near(evalBadgeSdf('arrow', 0, 0, 0, 0, 10, 10, 0), -2.6);
near(evalBadgeSdf('arrow', -9, 0, 0, 0, 10, 10, 0), 0);
near(evalBadgeSdf('arrow', 0, 5, 0, 0, 10, 10, 0), 0.5);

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

const countPolygonRoots = (evaluate: () => number): number => {
  const { sqrt, hypot } = Math;
  let roots = 0;
  Math.sqrt = (value) => {
    roots += 1;
    return sqrt(value);
  };
  Math.hypot = (...values) => {
    roots += 1;
    return hypot(...values);
  };
  try {
    assert.ok(Number.isFinite(evaluate()));
    return roots;
  } finally {
    Math.sqrt = sqrt;
    Math.hypot = hypot;
  }
};

for (const variant of ['arrow', 'bolt', 'crown', 'chevron'] as const) {
  assert.equal(
    countPolygonRoots(() => evalBadgeSdf(variant, 4, 2, 1, 1, 6, 9, 41)),
    1,
    variant,
  );
}
assert.equal(
  countPolygonRoots(() => evalBadgeSdf('glyph', 4, 2, 1, 1, 6, 9, 41, '8', 1)),
  1,
);
assert.equal(
  countPolygonRoots(() => sample({ kind: 'polygon', points: concave }, 4, 4)),
  1,
);
