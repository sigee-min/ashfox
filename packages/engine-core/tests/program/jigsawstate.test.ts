import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, decodeStructureNbt, parseStructureSource } from '../../src/index';
import { formatBlockState } from '../../src/project/structure/state';

const file = 'quartzgrove.ashfox';
const source = `ashfox 1
structure quartzgrove {
  size = (4b, 2b, 2b);
  palette {
    sunspire = "minecraft:palm_log[axis=x]";
    ridgepole = "minecraft:pine_log[axis=z]";
    beam = "minecraft:oak_log[axis=y]";
  }
  box { from = (0b, 0b, 0b); to = (0b, 0b, 1b); block = sunspire; }
  box { from = (1b, 0b, 0b); to = (1b, 0b, 1b); block = ridgepole; }
  box { from = (2b, 0b, 0b); to = (2b, 0b, 1b); block = beam; }
  anchor coast : std.road { at = (0b, 0b, 0b); facing = west; }
  anchor hill : std.road { at = (1b, 0b, 0b); facing = north; }
  anchor plain : std.road { at = (2b, 0b, 0b); facing = north; }
  anchor sky : std.road { at = (3b, 0b, 0b); facing = east; }
}`;
const product = compileStructureUnits(
  testStructureCatalog,
  file,
  new Map([[file, parseStructureSource(source, file)]]),
  {},
  (_, spec) => spec,
);

const checkSocket = (bytes: Uint8Array, x: number, expected: string) => {
  const { blocks, palette } = decodeStructureNbt(bytes);
  const at = (z: number) => blocks.find(({ pos }) => pos[0] === x && pos[2] === z);
  const socket = at(0);
  assert.ok(socket && 'nbt' in socket);
  assert.equal(palette[socket.state]?.Name, 'minecraft:jigsaw');
  assert.ok(socket.nbt && typeof socket.nbt === 'object' && 'final_state' in socket.nbt);
  assert.equal(socket.nbt.final_state, expected);
  if (expected === 'minecraft:air') return;
  const ordinary = at(1);
  assert.ok(ordinary);
  const { Name, Properties } = palette[ordinary.state]!;
  assert.equal(formatBlockState({ name: Name, properties: Properties ?? {} }), expected);
};

checkSocket(exportStructureNbt(product), 0, 'minecraft:jungle_log[axis=x]');
checkSocket(exportStructureNbt(product), 1, 'minecraft:spruce_log[axis=z]');
checkSocket(exportStructureNbt(product), 2, 'minecraft:oak_log[axis=y]');
checkSocket(exportStructureNbt(product), 3, 'minecraft:air');

const { grid } = product;
const states = grid.states.map((state) =>
  state.block === 'palm_log' && state.axis === 'x'
    ? { ...state, properties: { waterlogged: 'false' } }
    : state,
);
const palm = product.blocks.get('palm_log')!;
const custom = new Map(product.blocks);
custom.set(palm.id, { ...palm, value: { ...palm.value, minecraft: 'quartzgrove:amber_log' } });
checkSocket(
  exportStructureNbt({ blocks: custom, grid: { ...grid, states }, gridHooks: undefined }),
  0,
  'quartzgrove:amber_log[axis=x,waterlogged=false]',
);

// A socket just outside the grid must not wrap into the next row.
const outside = {
  ...grid.sockets[0]!,
  position: [grid.size[0], 0, 0] as const,
};
const skipped = decodeStructureNbt(
  exportStructureNbt({
    blocks: product.blocks,
    grid: { ...grid, sockets: [outside] },
    gridHooks: undefined,
  }),
);
assert.ok(skipped.blocks.every((block) => !('nbt' in block)));
