import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { compileStructureUnits, parseStructureSource } from '../../src/index';

const source = `ashfox 1
structure stacked_doors {
  size = (12b, 10b, 7b);
  origin_y = -2b;
  palette {
    stone = "minecraft:stone_bricks";
    door_lower = "minecraft:oak_door[facing=west,half=lower,hinge=left,open=false]";
    door_upper = "minecraft:oak_door[facing=west,half=upper,hinge=left,open=false]";
  }
  floor ground {
    y = 0b; height = 4b;
    room entry { from = (1b, 1b); size = (5b, 5b); kind = living; floor = stone; wall = stone; ceiling = stone; }
    room kitchen { from = (6b, 1b); size = (5b, 5b); kind = kitchen; floor = stone; wall = stone; ceiling = stone; }
    facade entry.east { door { at = center; width = 1b; height = 2b; } }
  }
  floor upper {
    y = 5b; height = 4b;
    room landing { from = (1b, 1b); size = (5b, 5b); kind = living; floor = stone; wall = stone; ceiling = stone; }
    room bedroom { from = (6b, 1b); size = (5b, 5b); kind = bedroom; floor = stone; wall = stone; ceiling = stone; }
    facade landing.east { door { at = center; width = 1b; height = 2b; } }
  }
  set { at = (5b, 3b, 3b); block = door_lower; }
  set { at = (5b, 4b, 3b); block = door_upper; }
}
`;

const path = 'stacked.ashfox';
const built = compileStructureUnits(
  testStructureCatalog,
  path,
  new Map([[path, parseStructureSource(source, path)]]),
  {},
  (owner, spec) => posix.normalize(posix.join(posix.dirname(owner), spec)),
);

assert.deepEqual(
  built.playableMeta.interactables.map(({ kind, position, connectsZones }) => ({
    kind,
    position,
    connectsZones,
  })),
  [
    { kind: 'door', position: [-0.5, 1, 0], connectsZones: ['entry', 'kitchen'] },
    { kind: 'door', position: [-0.5, 3, 0], connectsZones: undefined },
    { kind: 'door', position: [-0.5, 6, 0], connectsZones: ['landing', 'bedroom'] },
  ],
);
