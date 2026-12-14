import { testStructureCatalog } from '../support/look';
import { cell } from './blocks';
import { indexTrimCandidates } from '../../src/compiler/structure/trim/trimCandidates';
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
    profile: resolveTrimProfile(testStructureCatalog.trim, 'rustic'),
    emitBox,
    emitStrut: () => 1,
  };
}
export function assertMixedRidges(base: Grid) {
  for (const full of [
    'minecraft:stone',
    'minecraft:smooth_quartz_slab',
    'minecraft:smooth_quartz_slab[type=double]',
  ]) {
    assertRidgePair(base, full);
  }
}

function assertRidgePair(base: Grid, full: string) {
  const states = [
    'minecraft:air',
    'minecraft:smooth_quartz_slab[type=bottom]',
    full,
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
      states: states.map(cell),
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
      emitRoofCrowns(ctx, indexTrimCandidates(ctx.ctx).stairs);
      assert.deepEqual(
        beams,
        supports.flatMap((id, x) => (id === 2 && limit === 3 ? [] : [[x, id === 1 ? 2.5 : 3]])),
      );
    }
  }
}

export function assertCrownCandidates(base: Grid) {
  const cells = new Int32Array(36);
  const states = [
    'minecraft:air',
    'minecraft:stone',
    'minecraft:oak_stairs[facing=east]',
    'minecraft:oak_stairs[facing=west]',
  ];
  const grid: Grid = {
    ...base,
    size: [3, 4, 3],
    customTags: Array(36).fill(null),
    states: states.map(cell),
    rooms: [],
    interiors: [],
    voxels: publishReadonly(cells.slice()),
  };
  const empty = trimFixture(grid, () => 1);
  const voxels = new Proxy(grid.voxels, {
    get() {
      throw Error('unexpected crown probe');
    },
  });
  assert.equal(
    emitRoofCrowns(
      { ...empty, ctx: { ...empty.ctx, grid: { ...grid, voxels } } },
      indexTrimCandidates(empty.ctx).stairs,
    ),
    0,
  );
  cells.set([2, 1, 3, 2, 1, 3, 2, 1, 3], 18);
  const ridge = trimFixture({ ...grid, voxels: publishReadonly(cells.slice()) }, () => 1);
  assert.equal(emitRoofCrowns(ridge, indexTrimCandidates(ridge.ctx).stairs), 3);
  cells.fill(0);
  cells[13] = cells[22] = 1;
  const room = {
    ...base.rooms[0]!,
    from: [0, 0, 0] as const,
    to: [2, 2, 2] as const,
    enclosed: true,
  };
  const pos: number[][] = [];
  const cap = trimFixture(
    { ...grid, rooms: [room, room], voxels: publishReadonly(cells) },
    (p) => pos.push([...p]) && 1,
  );
  emitRoofCrowns(
    { ...cap, profile: resolveTrimProfile(testStructureCatalog.trim, 'modern') },
    new Map(),
  );
  assert.deepEqual(pos, [
    [1, 3, 1],
    [1, 3, 1],
  ]);
}
