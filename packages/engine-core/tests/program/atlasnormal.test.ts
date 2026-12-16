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
  pbr: ChartPbrSettings,
  grain: 'none' | 'wood' = 'none',
  reversed = false,
): ChartPbrGridEntry => {
  const grid = makeGrid(2, 1);
  grid.values[reversed ? 0 : 1] = 1;
  if (pbr.normalStrength) grid.relief[reversed ? 0 : 1] = 1;
  return {
    origin: [x, 0],
    width: 2,
    height: 1,
    pbr,
    grid,
    regions: [{ x: 0, y: 0, width: 2, height: 1, pointAt: (lx, ly) => [lx, ly, 0] }],
    regionGrainModes: [grain],
  };
};

const flat = chart(0, DEFAULT_CHART_PBR);
const active = { ...DEFAULT_CHART_PBR, normalStrength: 1 };
const mixed = [flat, chart(2, active), chart(4, active, 'none', true)];
const readMixedNormal = () => synthesizeAtlasPbr(6, 1, mixed, DEFAULT_CHART_PBR)?.normal;
const normal = readMixedNormal();
assert.ok(normal);
assert.equal(normal.width, 6);
assert.equal(normal.height, 1);
assert.equal(
  Buffer.from(normal.rgba).toString('hex'),
  '8080ffff8080ffff7680ffff7680ffff8a80ffff8a80ffff',
);
assert.deepEqual(readMixedNormal(), normal);

const atlasSize = 4096;
const zeroStrength = chart(atlasSize - 2, { ...DEFAULT_CHART_PBR, normalStrength: 0 }, 'wood');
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
