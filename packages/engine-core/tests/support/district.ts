import { loadStdLibsCached } from './stdlibs';
import { virtualLibrarySpecifierFromPath } from '../../src/project/stdlib/resolve';
import { testStructureCatalog } from './look';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from './look';
import { compileTestWorld, testWorldNaturalProps, testWorldTrees, testWorldKits } from './world';

import { VILLAGE_TREE_SPECIES } from './trees';
export const isStreetAsset = (id: string) => loadStdLibsCached().has('std/asset/street/' + id);
export const localTrees = VILLAGE_TREE_SPECIES.filter((id) => !isStreetAsset(id));
const treeImports = VILLAGE_TREE_SPECIES.map((id) =>
  isStreetAsset(id)
    ? `import "std/asset/street/${id}" as ${id};`
    : `import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

const trades = {
  lodge: 'inn',
  workshop: 'forge',
  sanctuary: 'chapel',
  store: 'shop',
  terrace: 'row_house',
  hut: 'dwelling',
  orchard: 'farmhouse',
  post: 'watchtower',
} as const;

// Compact lots with a raised threshold, glazing and a working chimney exercise street dressing.
const building = (id: string, role: string, height = 5) => `ashfox 1
structure ${id} {
  import "std/asset/furniture/fireplace" as fire;
  import "std/asset/furniture/pendant" as pendant;
  traits { tags = [${role}]; } size = (9b, 16b, 10b);
  palette {
    stone = stone_bricks;
    timber = spruce_planks;
    pane = glass_pane;
    entry = oak_door(facing = north, half = lower, hinge = left, open = false);
    slope = spruce_stairs;
    cap = spruce_slab(type = bottom);
  }
  floor ground {
    at = 0b; height = ${height}b;
    room parlor {
      from = (1b, 1b); size = (7b, 8b); kind = ${role === 'forge' ? 'forge' : 'common'};
      plinth = stone; wall = stone; floor = timber; ceiling = timber; frame = stone;
      interior {
        place oven { asset = fire; against = wall; facing = east; }
        place lamp { asset = pendant; }
      }
    }
    facade parlor.south {
      door { at = center; size = (1b, 2b); block = entry; hinge = left; frame = stone; lintel = timber; }
    }
    facade windows {
      on = [parlor.east, parlor.north];
      window { at = center; size = (3b, 2b); y_offset = 1b; glass = pane; sill = cap; lintel = timber; }
    }
  }
  roof {
    on = parlor; style = gable; axis = x; pitch = standard; overhang = 1b;
    stair = slope; trim = slope; ridge = cap; gable = stone; under_eave = true;
    chimney { room = parlor; corner = nw; offset = (0b, 0b); width = 1b; rise = 2b; block = stone; cap = true; }
  }
}`;

// Leave a full masonry storey above the door for tall shop signs below the eaves.
const standard = (path: string) =>
  loadStdLibsCached().get(virtualLibrarySpecifierFromPath(path) ?? '');
const store = building('store', 'shop', 7);
export const storefront = (path: string) => standard(path) ?? store;

const buildings = Object.entries(trades);
export const districtFiles = new Map(
  buildings.map(([id, role]) => ['structures/' + id + '.ashfox', building(id, role)]),
);
export const districtSource = (plan = 'plaza_ring', chunkSize: 32 | 64 = 64) => `ashfox 1
 world district {
 import "../structures/trees/english_oak.ashfox" as english_oak;
 ${treeImports}
 import "../structures/nature/shrub_hedge.ashfox" as shrub_hedge;
 ${buildings.map(([id]) => `import "../structures/${id}.ashfox" as ${id};`).join('\n')}
 terrain { size = 192u; chunk_size = ${chunkSize}u; seed = 21; sea_level = 0; edge = landlocked; hydrology { rivers = 0; lakes = false; } }
 region plain { landform = continent; at = (0, 0); radius = 90; elevation = 51; climate = temperate; blend = 12; ruggedness = 0.15; }
 settlement millbank {
  at = (0, 0); tier = town; radius = 52; safe_zone = 56; plan = ${plan}; center = fountain; dressing = high;
  flatten { elevation = 31; blend = 10; }
  districts = [civic_plaza, market_ward, artisan_residential, outskirts_farmland];
  buildings { ${buildings.map(([id]) => id + ' as lot_' + id + ';').join(' ')} }
 }
 road approach { from = (-67, 2); to = millbank; width = 4; surface = cobble; max_slope = 0.35; }
 scatter grove { asset = english_oak; biome = any; density = 0.6; min_spacing = 6; avoid = [settlements, roads, water]; }
 }`;
export const district = (plan = 'plaza_ring') => {
  const file = 'worlds/district.ashfox';
  const unit = parseWorldSource(districtSource(plan), file);
  const houses = {
    ...unit,
    entryImports: unit.entryImports.filter((i) =>
      districtFiles.has('structures/' + i.alias + '.ashfox'),
    ),
  };
  const { structures } = resolveWorldStructures(
    testStructureCatalog,
    houses,
    file,
    (path) => districtFiles.get(path) ?? standard(path),
  );
  return compileWithStdLook(unit, {
    structures: new Map([...testWorldKits(), ...structures]),
    naturalProps: testWorldNaturalProps(unit),
    trees: testWorldTrees(unit),
    file,
  });
};

/** Street trees, parked vehicles and commuter loops share this compact grid. */
export const transitSource = (radius = 62, chunkSize: 32 | 64 = 64) => `ashfox 1
 world transit {
   ${treeImports}
   import "../structures/offices.ashfox" as offices;
   terrain { size = 192u; chunk_size = ${chunkSize}u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
   region plain { landform = continent; at = (0, 0); radius = 150; elevation = 25; climate = temperate; blend = 0; }
   settlement station {
     at = (0, 0); radius = ${radius}; safe_zone = ${radius + 3};
     tier = metropolis; plan = grid; palette = concrete_glass; dressing = high;
     flatten { elevation = 18; blend = 10; }
     buildings { offices as depot; offices as bank; offices as clinic; }
   }
 }`;
export const transitGrid = (radius = 62) => {
  const file = 'transit.ashfox';
  const unit = parseWorldSource(transitSource(radius), file);
  return compileTestWorld(unit, { offices: [10, 16, 10] }, { offices: 'dwelling' });
};
