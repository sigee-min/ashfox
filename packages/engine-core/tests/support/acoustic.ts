import { testStructureCatalog } from './look';
import { boulevardProbe } from './highrise';
import { compileWithStdLook } from './look';
import { PLAYABLE_WORLD } from './sealworlds';
import { compileTestWorld, VILLAGE_TREE_IMPORTS, testWorldTrees, testWorldKits } from './world';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';

const annex = (id: string, role: string, wall: string) => `ashfox 1
structure ${id} {
 traits { tags = [${role}]; } size = (14b,8b,10b);
 palette {
 timber = "minecraft:spruce_planks";
 stone = "minecraft:stone_bricks";
 entry = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
 pane = "minecraft:glass_pane";
 }
 floor ground {
 y = 0b; height = 5b;
 room reception {
 from = (1b,1b); size = (7b,8b); kind = common;
 plinth = stone; wall = ${wall}; floor = timber; ceiling = timber; frame = stone;
 }
 room closet {
 from = (8b,2b); size = (5b,6b); kind = common;
 plinth = stone; wall = timber; floor = timber; ceiling = timber; frame = stone;
 }
 facade reception.south {
 door { at = center; width = 1b; height = 2b; block = entry; hinge = left; frame = stone; lintel = timber; }
 }
 facade reception.east {
 door { at = center; width = 1b; height = 2b; block = entry; hinge = left; frame = stone; lintel = timber; }
 }
 facade closet.east {
 window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = pane; sill = stone; lintel = timber; }
 }
 }
}`;

export const linkedRooms = () => {
  const file = 'worlds/chambers.ashfox';
  const files = new Map([
    ['structures/hostel.ashfox', annex('hostel', 'inn', 'timber')],
    ['structures/bell.ashfox', annex('bell', 'chapel', 'stone')],
    ['structures/shopfloor.ashfox', annex('shopfloor', 'forge', 'stone')],
  ]);
  const unit = parseWorldSource(
    `ashfox 1
 world chambers {
 ${VILLAGE_TREE_IMPORTS}
 import "../structures/hostel.ashfox" as hostel;
 import "../structures/bell.ashfox" as bell;
 import "../structures/shopfloor.ashfox" as shopfloor;
 terrain { size = 128u; chunk_size = 64u; seed = 21; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
 region plain { landform = continent; at = (0, 0); radius = 80; elevation = 32; climate = temperate; blend = 8; }
 settlement court {
 at = (0,0); radius = 42; center = none; infill = false; dressing = low;
 flatten { elevation = 24; blend = 8; }
 buildings {
 hostel as guest { offset = (-23,0,0); facing = south; }
 bell as shrine { offset = (0,0,0); facing = south; }
 shopfloor as smith { offset = (23,0,0); facing = south; }
 }
 }
 scatter flowers { asset = blossom_maple; biome = any; density = 0.9; min_spacing = 5; avoid = [settlements, water]; }
 poi jet { asset = village_fountain; at = (0.5,24.5); }
 }`,
    file,
  );
  const imports = unit.entryImports.filter((i) => files.has('structures/' + i.alias + '.ashfox'));
  const { structures } = resolveWorldStructures(
    testStructureCatalog,
    { ...unit, entryImports: imports },
    file,
    (path) => files.get(path),
  );
  return compileWithStdLook(unit, {
    file,
    structures: new Map([...testWorldKits(), ...structures]),
    trees: testWorldTrees(unit),
  });
};

export const streamProbe = () =>
  compileTestWorld(parseWorldSource(PLAYABLE_WORLD, 'stream.ashfox'));
export const trafficProbe = () => {
  const { unit, options } = boulevardProbe();
  return compileWithStdLook(unit, options);
};
