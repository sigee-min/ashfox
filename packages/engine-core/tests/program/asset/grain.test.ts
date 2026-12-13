import assert from 'node:assert/strict';
import { applyGrainModes } from '../../../src/compiler/program/asset/texture/grain';
import {
  createPaintGridFactory,
  type PaintTone,
  type TextureRegion,
} from '../../../src/compiler/program/asset/texture/raster';

const position = { line: 1, column: 1, offset: 0 };
const region: TextureRegion = {
  x: 0,
  y: 0,
  width: 5,
  height: 5,
  pointAt: (x, y) => [x * 3, y * 3, 0],
};
const makeGrid = createPaintGridFactory(
  new Map([
    [
      'stone',
      {
        kind: 'ramp',
        shadow: '#000000',
        base: '#888888',
        light: '#ffffff',
        tones: ['#000000', '#444444', '#888888', '#cccccc', '#ffffff'],
      },
    ],
  ]),
);

const sample = (first: PaintTone, area: TextureRegion, empty = false) => {
  const grid = makeGrid(5, 5);
  grid.tones.fill(2);
  grid.tones[2] = first;
  grid.fixed[0] = 1;
  grid.fixed[14] = 1;
  grid.fixed[17] = 1;
  if (!empty) {
    grid.values.fill(grid.roleIds.get('stone')!);
    grid.values[1] = 0;
  }
  const ok = applyGrainModes(
    grid,
    [area],
    () => 'clustered',
    23,
    'stone',
    'grain',
    { start: position, end: position },
    () => assert.fail('unexpected grain diagnostic'),
  );
  assert.ok(ok);
  return grid.tones;
};

// Neutral anchors stay within tones 1–3, including unrelaxed face boundaries.
// The first two cells are fixed and accent respectively. Only the third chooses relaxation.
assert.deepEqual(sample(2, region, true), new Uint8Array(25).fill(2));
assert.deepEqual(
  sample(2, region),
  Uint8Array.from([2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 3, 2, 2, 2, 3, 2, 3]),
);
assert.deepEqual(
  sample(2, { ...region, direction: 'north' }),
  Uint8Array.from([2, 2, 3, 1, 1, 2, 1, 2, 2, 3, 1, 2, 1, 2, 2, 3, 2, 2, 3, 2, 1, 3, 3, 2, 3]),
);
// Zero is a valid anchor even when later cells are neutral.
assert.deepEqual(
  sample(0, region),
  Uint8Array.from([2, 2, 2, 1, 1, 2, 1, 1, 1, 3, 1, 1, 1, 2, 2, 3, 3, 2, 3, 2, 1, 3, 3, 2, 3]),
);

const rejected = makeGrid(5, 5);
rejected.tones.fill(3);
const codes: string[] = [];
assert.equal(
  applyGrainModes(
    rejected,
    [{ ...region, width: Number.MAX_SAFE_INTEGER }],
    () => 'clustered',
    23,
    'stone',
    'grain',
    { start: position, end: position },
    (_path, _span, code) => codes.push(code),
  ),
  false,
);
assert.deepEqual(codes, ['asset.texture-budget']);
assert.deepEqual(rejected.tones, new Uint8Array(25).fill(3));
