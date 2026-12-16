import { asState } from '../support/blocks';
import { literal as toLiteral } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { emitRoof } from '../../src/compiler/structure/roof/roof';

const emit = (axis: 'x' | 'z', last: number, hit: number | null) => {
  const probes: number[] = [];
  const blocks = new Map<string, string>();
  const uv = (x: number, z: number) => (axis === 'x' ? ([x, z] as const) : ([z, x] as const));
  let probing = true;
  emitRoof(
    {
      style: 'gable',
      axis,
      from: [0, 2, 0],
      to: axis === 'x' ? [4, 6, last] : [last, 6, 4],
      overhang: 1,
      pitch: 'standard',
      underEave: true,
      stair: 'minecraft:stone_brick_stairs',
      trim: 'minecraft:oak_stairs',
      ridge: 'minecraft:stone_brick_slab',
      gable: 'minecraft:bricks',
      blocks: testStructureCatalog.blocks,
      access: {
        blocks: testStructureCatalog.blocks,
        canPlace: () => true,
        inBounds: () => true,
        isInsideRoom: () => false,
        readVoxel: () => null,
        forcePut: () => {},
        prevRoofMaxY: (x, z) => {
          const [u, v] = uv(x, z);
          // The first slope column ends the centerline probes and starts valley work.
          if (v === -1) probing = false;
          if (probing) probes.push(u);
          return u === hit && v === Math.ceil(last / 2) ? 2 : -Infinity;
        },
      },
    },
    new Map(),
    (x, y, z, state) => {
      const [u, v] = uv(x, z);
      blocks.set(`${u},${y},${v}`, toLiteral(state));
    },
    () => {},
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    'ember:kiln',
  );
  return { blocks, probes };
};

const checkEnds = (axis: 'x' | 'z', last: number, hit: number | null, expected: number[]) => {
  const { blocks, probes } = emit(axis, last, hit);
  for (const [end, wall] of [
    [-1, 0],
    [5, 4],
  ] as const) {
    const joined = end === hit;
    const edge = blocks.get(`${end},2,-1`);
    assert.equal(
      edge?.split('[')[0],
      joined ? 'minecraft:stone_brick_stairs' : 'minecraft:oak_stairs',
    );
    assert.equal(blocks.get(`${wall},2,1`), 'minecraft:bricks');
    assert.equal(blocks.get(`${end},2,0`)?.includes('half=top') ?? false, !joined);
  }
  assert.deepEqual(probes, expected);
};

checkEnds('x', 2, null, [-1, -2, 5, 6]);
checkEnds('x', 2, -1, [-1, 5, 6]);
checkEnds('z', 3, 5, [-1, -2, -1, -2, 5, 6, 5]);
