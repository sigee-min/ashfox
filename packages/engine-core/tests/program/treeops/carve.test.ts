import { exportStructureNbt } from '../../../src/export/minecraft/nbtExport';
import { testStructureCatalog } from '../../support/look';
import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  decodeStructureNbt,
  parseStructureSource,
} from '../../../src/index';

const file = 'grove.ashfox';
const compile = (body: string) => {
  const source = `ashfox 1
  structure grove {
    size = (11b, 12b, 11b);
    seed = 7;
    palette { leaves = "minecraft:oak_leaves"; }
    ${body}
  }`;
  return compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    (_, spec) => spec,
  );
};

const crown = (droop: number) =>
  `canopy { center = (5b, 6b, 5b); radii = (4, 3, 4); block = leaves; density = 100; droop = ${droop}; }`;
const blocks = (body: string) => {
  const { palette, blocks } = decodeStructureNbt(exportStructureNbt(compile(body)));
  return new Map(blocks.map(({ pos, state }) => [pos.join(','), palette[state]!.Name]));
};
const carve = (pos: string) => `carve { from = (${pos}); to = (${pos}); }`;
const air = 'minecraft:air';
const leaves = 'minecraft:oak_leaves';
const plain = blocks(crown(0));
const weeping = blocks(crown(5));
const fringe = [...plain.keys()].find((key) => {
  const [x, y, z] = key.split(',').map(Number);
  return ((x! - 5) ** 2 + (z! - 5) ** 2) * 9 + (y! - 6) ** 2 * 16 > 144;
});
const curtain = [...weeping.keys()].find((key) => !plain.has(key));
assert.ok(fringe && curtain);
const targets = ['5,6,5', fringe, curtain];
const reserved = blocks(
  targets
    .map((key) =>
      carve(
        key
          .split(',')
          .map((n) => n + 'b')
          .join(','),
      ),
    )
    .join('\n') + crown(5),
);
for (const key of targets) {
  assert.equal(weeping.get(key), leaves);
  assert.equal(reserved.get(key), air, key);
}
assert.equal(reserved.get('5,6,6'), leaves);
assert.equal(reserved.has('0,0,0'), false);

const ordered = blocks(`
  carve { from = (6b,6b,5b); to = (4b,6b,5b); }
  set { at = (4b,6b,5b); block = "minecraft:stone"; }
  set { at = (5b,6b,5b); block = "minecraft:air"; }
  box { from = (5b,5b,5b); to = (5b,5b,5b); block = "minecraft:air"; }
  ${crown(0)}
`);
assert.equal(ordered.get('4,6,5'), 'minecraft:stone');
assert.equal(ordered.get('5,6,5'), leaves);
assert.equal(ordered.get('6,6,5'), air);
assert.equal(ordered.get('5,5,5'), leaves);

const stairs = blocks(`
  staircase {
    style = straight; at = (5b, 5b); y_from = 4b; y_to = 7b; facing = south;
    width = 1b; stair = "minecraft:oak_stairs"; landing = "minecraft:oak_planks"; headroom = 3b;
  }
  ${crown(0)}
`);
assert.equal(stairs.get('5,6,5'), air, 'stair headroom retains global protection');
assert.throws(() => compile(carve('11b,6b,5b') + crown(0)), /outside/);
