import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { TrimCtx } from '../../src/compiler/structure/trim/context';
import { emitRoofCrowns } from '../../src/compiler/structure/trim/trimRoofCrown';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';

export type Grid = TrimCtx['ctx']['grid'];
export function trimFixture(grid: Grid, emitBox: TrimCtx['emitBox'], maxY = grid.size[1]): TrimCtx {
  return {
    ctx: {
      grid,
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY,
    },
    profile: resolveTrimProfile('rustic'),
    emitBox,
    emitStrut: () => 1,
  };
}
export function assertMixedRidges(base: Grid) {
  const states = [
    'minecraft:air',
    'minecraft:smooth_quartz_slab[type=bottom]',
    'minecraft:stone',
    'minecraft:oak_stairs[facing=south,half=bottom]',
    'minecraft:oak_stairs[facing=north,half=bottom]',
  ];
  for (const supports of [
    [1, 2],
    [2, 1],
  ]) {
    const cells = new Int32Array(24);
    cells.set([3, 3, ...supports, 4, 4], 12);
    const grid: Grid = {
      ...base,
      size: [2, 4, 3],
      states,
      voxels: publishReadonly(cells),
      rooms: [],
      interiors: [],
    };
    for (const limit of [3, 4]) {
      const beams: number[][] = [];
      const ctx = trimFixture(
        grid,
        ([x, y], _, spec) => {
          if (spec.to[0] === 16) beams.push([x, y + spec.from[1] / 16]);
          return 1;
        },
        limit,
      );
      emitRoofCrowns(ctx);
      assert.deepEqual(
        beams,
        supports.flatMap((id, x) => (id === 2 && limit === 3 ? [] : [[x, 2 + id / 2]])),
      );
    }
  }
}
