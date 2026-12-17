import assert from 'node:assert/strict';
import {
  DEFAULT_CHART_PBR,
  synthesizeAtlasPbr,
  type ChartPbrGridEntry,
  type ChartPbrSettings,
} from '../../src/compiler/program/asset/texture/pbr';
import { createPaintGridFactory } from '../../src/compiler/program/asset/texture/raster';

const makeGrid = createPaintGridFactory(new Map([['white', { kind: 'color', color: '#ffffff' }]]));

const chart = (
  x: number,
  w: number,
  h: number,
  pbr: ChartPbrSettings,
  grain: 'none' | 'wood' | 'brushed' = 'none',
): ChartPbrGridEntry => {
  const grid = makeGrid(w, h);
  grid.values.fill(1);
  return {
    origin: [x, 0],
    width: w,
    height: h,
    pbr,
    grid,
    regions: [{ x: 0, y: 0, width: w, height: h, pointAt: (lx, ly) => [lx, ly, 0] }],
    regionGrainModes: [grain],
  };
};

const flat = chart(0, 4, 4, DEFAULT_CHART_PBR);
const active = chart(4, 8, 4, { ...DEFAULT_CHART_PBR, normalStrength: 1 }, 'brushed');
const readMixedNormal = () => synthesizeAtlasPbr(12, 4, [flat, active], DEFAULT_CHART_PBR)?.normal;
const normal = readMixedNormal();
assert.ok(normal);
assert.deepEqual(readMixedNormal(), normal);
// Flat chart adjacent to active chart stays exact neutral (no chart-edge leakage).
for (let y = 0; y < 4; y += 1) {
  for (let x = 0; x < 4; x += 1) {
    const o = (y * 12 + x) * 4;
    assert.deepEqual(Array.from(normal.rgba.subarray(o, o + 4)), [128, 128, 255, 255]);
  }
}

const atlasSize = 4096;
const zeroStrength = chart(
  atlasSize - 2,
  2,
  1,
  { ...DEFAULT_CHART_PBR, normalStrength: 0 },
  'wood',
);
const OriginalFloat32Array = globalThis.Float32Array;
globalThis.Float32Array = new Proxy(OriginalFloat32Array, {
  construct(target, args, newTarget) {
    assert.notEqual(args[0], atlasSize * atlasSize, 'inactive normal synthesis allocated heights');
    return Reflect.construct(target, args, newTarget);
  },
});
try {
  assert.equal(
    synthesizeAtlasPbr(atlasSize, atlasSize, [flat, zeroStrength], DEFAULT_CHART_PBR)?.normal,
    undefined,
  );
} finally {
  globalThis.Float32Array = OriginalFloat32Array;
}
