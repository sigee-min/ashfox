import assert from 'node:assert/strict';
import { solveBlockConnections } from '../../src/compiler/structure/solver';

const air = 'minecraft:air';
const stone = 'minecraft:stone';
const fence = 'minecraft:oak_fence';
const stair = 'minecraft:oak_stairs';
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
  [
    'minecraft:cobblestone_wall',
    'minecraft:cobblestone_wall[east=none,north=none,south=none,up=true,west=none]',
  ],
  ['minecraft:glass_pane', 'minecraft:glass_pane[east=false,north=false,south=false,west=false]'],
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
