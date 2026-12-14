import { testStructureCatalog } from '../support/look';
import { readPaletteState as asState } from '../../src/project/structure/block';
import assert from 'node:assert/strict';
import {
  classifyFootprintCell,
  emitSpireRoof,
  withStairFacing,
  type VoxelPut,
} from '../../src/compiler/structure/ops/octagon';
import type { IntVec3 } from '../../src/project/structure/contract';

const stair = 'minecraft:stone_stairs';
const ridge = 'minecraft:stone';
const min: IntVec3 = [-9, 3, -7];

const render = (width: number, depth: number, height: number, pitch: 'shallow' | 'steep') => {
  const writes: Parameters<VoxelPut>[] = [];
  const max: IntVec3 = [min[0] + width - 1, min[1] + height - 1, min[2] + depth - 1];
  emitSpireRoof(
    testStructureCatalog.blocks,
    { pitch, stair, ridge },
    min,
    max,
    (...args) => writes.push(args),
    (state) => ({ state: asState(state), assetAlias: null }),
    'roof',
  );
  return writes;
};

// Exhaustive oracle for a single tier, including a steep tier cut off before its top.
const checkTier = (width: number, depth: number, steepHeight = 0) => {
  const actual = render(width, depth, steepHeight || 1, steepHeight ? 'steep' : 'shallow');
  const expected: Parameters<VoxelPut>[] = [];
  const [left, bottom, front] = min;
  const right = left + width - 1;
  const back = front + depth - 1;
  const max: IntVec3 = [right, bottom, back];
  const innerMin: IntVec3 = [left + 1, bottom, front + 1];
  const innerMax: IntVec3 = [right - 1, bottom, back - 1];
  for (let y = bottom; y < bottom + (steepHeight || 1); y++) {
    const top = !steepHeight || y > bottom;
    for (let z = front; z <= back; z++) {
      for (let x = left; x <= right; x++) {
        const role = classifyFootprintCell(x, z, min, max, 'octagon');
        if (role === 'outside') continue;
        if (
          role === 'interior' &&
          !(top && classifyFootprintCell(x, z, innerMin, innerMax, 'octagon') === 'perimeter')
        )
          continue;
        const facing =
          z === front
            ? 'south'
            : z === back
              ? 'north'
              : x === left
                ? 'east'
                : x === right
                  ? 'west'
                  : null;
        expected.push([
          x,
          y,
          z,
          top && facing ? withStairFacing(asState(stair), facing) : asState(ridge),
          null,
        ]);
      }
    }
  }
  assert.equal(actual.length, expected.length);
  assert.deepEqual(actual, expected);
};

for (const [width, depth] of [
  [9, 9],
  [16, 16],
  [12, 7],
  [7, 12],
  [1, 8],
  [8, 2],
  [3, 3],
  [4, 4],
  [0, 5],
]) {
  checkTier(width, depth);
  checkTier(width, depth, 1);
  checkTier(width, depth, 2);
}

// Count chamfer evaluations during emission only, independent of wall-clock speed.
const measure = (size: number) => {
  const floor = Math.floor;
  let evaluations = 0;
  Math.floor = (value) => {
    evaluations++;
    return floor(value);
  };
  try {
    const count = render(size, size, size, 'shallow').length;
    return { count, evaluations };
  } finally {
    Math.floor = floor;
  }
};
const small = measure(24);
const large = measure(48);
assert.deepEqual([small.count, large.count], [796, 3316]);
assert.ok(small.evaluations > 0);
assert.ok(large.evaluations <= 5 * small.evaluations, JSON.stringify({ small, large }));
