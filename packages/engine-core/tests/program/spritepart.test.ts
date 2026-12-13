import assert from 'node:assert/strict';
import { rasterizePartMaskSdf } from '../../src/compiler/sprite/partMask';
import { rasterizeSdfLayer } from '../../src/compiler/sprite/shapes';
import type { MirrorMode, SpriteMask } from '../../src/textures/shape/contract';
import { prepareMaskSdf } from '../../src/textures/shape/sdf';

const mask: SpriteMask = {
  id: 'notched',
  width: 8,
  height: 6,
  mirror: 'none',
  shapes: [
    {
      mode: 'add',
      shape: { kind: 'rect', x: -12, y: -12, width: 32, height: 30 },
    },
    {
      mode: 'subtract',
      shape: { kind: 'ellipse', cx: 1, cy: 0, rx: 1, ry: 1 },
    },
  ],
};

// The oversized plate covers the entire local canvas. Compute its cropped distance
// directly in output pixels, with one circular notch per reflected corner.
const reference = (left: number, top: number, scale: number, mirror: MirrorMode) => {
  const right = left + 8 * scale;
  const bottom = top + 6 * scale;
  return (x: number, y: number) => {
    const dx = Math.max(left - x, 0, x - right);
    const dy = Math.max(top - y, 0, y - bottom);
    const box = dx || dy ? Math.hypot(dx, dy) : -Math.min(x - left, right - x, y - top, bottom - y);
    const u = mirror.includes('x') ? Math.min(x - left, right - x) : x - left;
    const v = mirror.includes('y') ? Math.min(y - top, bottom - y) : y - top;
    return { dist: Math.max(box, scale - Math.hypot(u - scale, v)) };
  };
};

const checkPlacement = (
  x: number,
  y: number,
  scale: number,
  mirror: MirrorMode,
  feather: number,
) => {
  const w = 96,
    h = 80;
  const sample = reference(x, y, scale, mirror);
  const expected = rasterizeSdfLayer(
    sample,
    w,
    h,
    [0, 0, w, h],
    null,
    0,
    feather,
    false,
    undefined,
    false,
    false,
    scale,
  );
  const actual = rasterizePartMaskSdf(
    mask,
    w,
    h,
    x,
    y,
    scale,
    mirror,
    null,
    0,
    feather,
    undefined,
    true,
    true,
  );
  assert.deepEqual(actual.bounds, expected.bounds);
  for (const key of ['coverage', 'gradX', 'gradY', 'sdf'] as const) {
    for (let i = 0; i < w * h; i += 1) {
      assert.ok(
        Math.abs(actual[key][i]! - expected[key][i]!) < 1e-5,
        `${key} at ${i}, scale ${scale}, mirror ${mirror}`,
      );
    }
  }
};

for (const scale of [0.5, 1, 2, 8]) {
  const sample = prepareMaskSdf(mask, 12, 10, scale, 'none');
  assert.equal(sample(12 - scale, 10 + 3 * scale).dist / scale, 1);
  assert.equal(sample(12, 10 + 3 * scale).dist, 0);
  assert.equal(sample(12 + scale, 10).dist / scale, 1);
  assert.equal(sample(12 + 4 * scale, 10 + 3 * scale).dist / scale, -3);
  checkPlacement(12.25, 10.75, scale, 'none', 0);
  checkPlacement(-0.25, 8.5, scale, 'x', 0);
  checkPlacement(16, 12, scale, 'y', 0.75);
  checkPlacement(12, 10, scale, 'xy', 0);
}

// A completely missed canvas still supplies positive distances for expanding clips.
checkPlacement(100, 85, 1, 'none', 0);

// Ordinary clips retain nearby probe distances without evaluating the entire canvas.
const retained = rasterizePartMaskSdf(mask, 64, 64, 24, 24, 2, 'none', null, 0, 0, undefined, true);
assert.equal(retained.sdf[30 * 64 + 19], 4.5);
assert.equal(retained.sdf[30 * 64 + 15], 1e4);
assert.equal(retained.coverage[30 * 64 + 23], 0);
