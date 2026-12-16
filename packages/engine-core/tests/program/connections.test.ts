import { asState } from '../support/blocks';
import assert from 'node:assert/strict';
import { createValleyRoofSetter } from '../../src/compiler/structure/roof/roofValley';
import { cell } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import { stateKey } from '../../src/project/structure/block';
const solveBlockConnections = (
  grid: Int32Array,
  states: string[],
  lookup: Map<string, number>,
  size: Parameters<typeof solve>[4],
) => {
  const cells = states.map(cell);
  solve(testStructureCatalog.blocks, grid, cells, lookup, size);
  for (const s of cells.slice(states.length)) states.push(stateKey(s));
};
import { solveBlockConnections as solve } from '../../src/compiler/structure/solver';

const air = 'air';
const stone = 'stone';
const fence = 'oak_fence';
const stair = 'oak_stairs';
const fixedStair = stair + '[shape=inner_left]';
const indices = (states: string[]) => new Map(states.map((state, i) => [state, i]));

for (const states of [[air], [air, stone], [air, fixedStair, stone]]) {
  const before = states.slice();
  const lookup = indices(states);
  const grid = new Proxy(new Int32Array(64 * 32 * 64).fill(states.length - 1), {
    get: (_, key) => assert.fail(`Inert palette read voxel grid property ${String(key)}`),
    set: () => assert.fail('Inert palette wrote to the voxel grid'),
  });
  solveBlockConnections(grid, states, lookup, [64, 32, 64]);
  assert.deepEqual(states, before);
  assert.deepEqual(lookup, indices(before));
}

for (const [block, expected] of [
  [stair, stair + '[facing=north,half=bottom,shape=straight]'],
  ['cobblestone_wall', 'cobblestone_wall[east=none,north=none,south=none,up=true,west=none]'],
  ['glass_pane', 'glass_pane[east=false,north=false,south=false,west=false]'],
]) {
  const states = [air, stone, block];
  const grid = Int32Array.of(2);
  solveBlockConnections(grid, states, indices(states), [1, 1, 1]);
  assert.deepEqual(states, [air, stone, block, expected]);
  assert.equal(grid[0], 3);
}

const states = [air, stone, fence];
const lookup = indices(states);
const grid = Int32Array.of(2, 2, 1, 0, 2, 2, 1);
solveBlockConnections(grid, states, lookup, [7, 1, 1]);
const expected = [
  air,
  stone,
  fence,
  fence + '[east=true,north=false,south=false,west=false]',
  fence + '[east=true,north=false,south=false,west=true]',
];
assert.deepEqual(states, expected);
assert.deepEqual(lookup, indices(expected));
assert.deepEqual(grid, Int32Array.of(3, 4, 1, 0, 3, 4, 1));

const roofMiter = (existing: string, incoming: string): string | null => {
  let miter: string | null = null;
  const valley = createValleyRoofSetter(
    {
      style: 'gable',
      axis: 'x',
      from: [0, 0, 0],
      to: [2, 1, 2],
      overhang: 0,
      pitch: 'standard',
      stair,
      ridge: stone,
      blocks: testStructureCatalog.blocks,
      access: {
        blocks: testStructureCatalog.blocks,
        canPlace: () => true,
        readVoxel: () => asState(existing),
        inBounds: () => true,
        prevRoofMaxY: () => 1,
        isInsideRoom: () => false,
        forcePut: (_x, _y, _z, state) => {
          miter = stateKey(state);
        },
      },
    },
    () => undefined,
    (state) => ({
      state: asState(state),
      assetAlias: null,
      definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
        ?.value,
    }),
    'roof.ashfox',
  );
  valley.put(1, 1, 1, asState(incoming), null);
  return miter;
};

const solvedStair = (center: string, neighbor: string, index: number): string => {
  const palette = [air, center, neighbor];
  const voxels = new Int32Array(9);
  voxels[4] = 1;
  voxels[index] = 2;
  solveBlockConnections(voxels, palette, indices(palette), [3, 1, 3]);
  return palette[voxels[4]!]!;
};

// Independent XZ indices in a 3x3 grid pin both neighbor selection and handedness.
for (const [facing, front, left, right] of [
  ['north', 7, 'west', 'east'],
  ['east', 3, 'north', 'south'],
  ['south', 1, 'east', 'west'],
  ['west', 5, 'south', 'north'],
  ['', 7, 'west', 'east'],
  ['up', 7, 'west', 'east'],
] as const) {
  const center = facing ? stair + '[facing=' + facing + ']' : stair;
  const decoded = front === 7 ? 'north' : facing;
  const prefix = stair + '[facing=' + decoded + ',half=bottom,shape=';
  for (const [direction, side] of [
    [left, 'left'],
    [right, 'right'],
  ] as const) {
    const neighbor = stair + '[facing=' + direction + ']';
    const props = facing ? 'facing=' + facing + ',' : '';
    assert.equal(roofMiter(center, neighbor), stair + '[' + props + 'shape=inner_' + side + ']');
    assert.equal(solvedStair(center, neighbor, front), prefix + 'inner_' + side + ']');
    assert.equal(solvedStair(center, neighbor, 8 - front), prefix + 'outer_' + side + ']');
  }
  const top = stair + '[facing=' + left + ',half=top]';
  assert.equal(roofMiter(center, top), null);
  assert.equal(solvedStair(center, top, front), prefix + 'straight]');
}

// Only the center stair is unsolved. Each snapshot cell also gets one traversal read.
const probeStair = (front: number, back: number, blocker?: number, covered = false) => {
  const palette = [
    air,
    stair + '[facing=north]',
    stair + '[facing=west,shape=inner_left]',
    stair + '[facing=east,shape=inner_right]',
    stair + '[facing=north,shape=inner_left]',
    'oak_slab',
  ];
  const cells = new Int32Array(18);
  cells[4] = 1;
  cells[7] = front;
  cells[1] = back;
  if (blocker !== undefined) {
    cells[blocker] = 4;
    if (covered) cells[blocker + 9] = 5;
  }
  let frontReads = 0;
  let backReads = 0;
  const snapshot = new Proxy(cells.slice(), {
    get(target, key) {
      if (key === '7') frontReads++;
      if (key === '1') backReads++;
      return Reflect.get(target, key, target);
    },
  });
  const tracked = new Proxy(cells, {
    get(target, key) {
      return key === 'slice' ? () => snapshot : Reflect.get(target, key, target);
    },
  });
  solveBlockConnections(tracked, palette, indices(palette), [3, 2, 3]);
  assert.equal(frontReads, 2, 'one traversal read and one opposite stair probe');
  return [palette[cells[4]!]!, backReads - 1];
};

const north = stair + '[facing=north,half=bottom,shape=';
assert.deepEqual(probeStair(0, 0), [north + 'straight]', 1]);
assert.deepEqual(probeStair(4, 2), [north + 'outer_left]', 1]);
assert.deepEqual(probeStair(2, 2, 3), [north + 'straight]', 0]);
assert.deepEqual(probeStair(3, 3, 5), [north + 'straight]', 0]);
assert.deepEqual(probeStair(2, 2, 3, true), [north + 'inner_left]', 0]);
