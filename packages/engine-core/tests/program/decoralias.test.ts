import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { parseStructureSource } from '../../src/index';
import { parseBlockState } from '../../src/project/structure/state';

const owner = 'atelier.ashfox';
const build = (style: 'hip' | 'spire', custom: boolean, steps = 'tread') => {
  const material = (name: string, state: string) =>
    custom ? `asset(${name}, "${state}")` : `"${state}"`;
  const source = `ashfox 1 structure atelier {
    ${
      custom
        ? `import "./iris.ashfox" as irisFold;
    import "./amber.ashfox" as amberRise;
    import "./frost.ashfox" as frostEdge;
    import "./pearl.ashfox" as pearlCap;`
        : ''
    }
    size = (15b, 24b, 15b);
    palette {
      stone = "minecraft:stone_bricks";
      leaf = ${material('irisFold', 'minecraft:oak_trapdoor[half=top,open=false]')};
      tread = ${material('amberRise', 'minecraft:oak_stairs[half=top]')};
      tile = ${material('frostEdge', 'minecraft:spruce_stairs')};
      cap = ${material('pearlCap', 'minecraft:spruce_slab[type=bottom]')};
    }
    floor base {
      y = 0b; height = 5b;
      room hall { from = (3b, 3b); size = (9b, 9b); kind = tower; floor = stone; wall = stone; ceiling = stone; }
      facade hall.north {
        window { at = center; width = 1b; height = 2b; y_offset = 1b; shutter = leaf; }
      }
      facade hall.south {
        door { at = center; width = 1b; height = 2b; porch { depth = 2b; floor = stone; steps = ${steps}; } }
      }
    }
    roof { on = hall; style = ${style}; axis = x; overhang = 0b; pitch = standard; stair = tile; ridge = cap; gable = stone; }
  }`;
  return evaluateStructure(
    testStructureCatalog,
    owner,
    new Map([[owner, parseStructureSource(source, owner)]]),
    (_, path) => path,
  ).grid;
};

for (const style of ['hip', 'spire'] as const) {
  const grid = build(style, true);
  const plain = build(style, false);
  assert.deepEqual(plain.customPlacements, []);
  const aliases = new Map([
    ['minecraft:oak_trapdoor', 'irisFold'],
    ['minecraft:oak_stairs', 'amberRise'],
    ['minecraft:spruce_stairs', 'frostEdge'],
    ['minecraft:spruce_slab', 'pearlCap'],
  ]);
  const expected = [];
  const [width, , depth] = grid.size;
  for (let index = 0; index < plain.voxels.length; index += 1) {
    const id = plain.voxels[index]!;
    if (id < 0) continue;
    const fallbackState = literal(plain.states[id]!);
    const { name, properties } = parseBlockState(fallbackState);
    const alias = aliases.get(name);
    if (!alias) continue;
    const assetAlias = `${owner}#${alias}`;
    assert.equal(grid.customTags[index], assetAlias, fallbackState);
    expected.push({
      x: index % width,
      y: Math.floor(index / (width * depth)),
      z: Math.floor(index / width) % depth,
      assetAlias,
      fallbackState,
      facing: properties.facing ?? 'north',
    });
  }
  assert.deepEqual(grid.customPlacements, expected);
  const matching = (alias: string) =>
    grid.customPlacements
      .filter((p) => p.assetAlias === `${owner}#${alias}`)
      .map((p) => parseBlockState(p.fallbackState).properties);
  assert.equal(matching('irisFold').length, 4);
  for (const leaf of matching('irisFold'))
    assert.deepEqual(leaf, { facing: 'north', half: 'top', open: 'true' });
  assert.equal(matching('amberRise').length, 1);
  assert.equal(matching('amberRise')[0]!.facing, 'north');
  assert.equal(matching('amberRise')[0]!.half, 'bottom');
  const tiles = matching('frostEdge');
  assert.deepEqual(
    new Set(tiles.map((tile) => tile.facing)),
    new Set(['north', 'south', 'east', 'west']),
  );
  assert.ok(tiles.some((tile) => tile.half === 'bottom'));
  if (style === 'hip') assert.ok(tiles.some((tile) => tile.half === 'top'));
  assert.ok(matching('pearlCap').length > 0);
}
assert.throws(() => build('hip', true, 'missingTread'), /missingTread/);
