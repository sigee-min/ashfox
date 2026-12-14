import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import type { WorldCompiledParcel } from '../../src/compiler/world/contract';
import { auditSkylineHierarchy } from '../../src/compiler/world/village/audit';
import { keepsSkyline, standingSkyline } from '../../src/compiler/world/village/skyline';
import { placementHeight, placementRoofY } from '../../src/compiler/world/village/towerStack';
import { buildTowerProxyMesh } from '../../src/export/targets/gltf/world/worldTowerProxy';
import { parseWorldSource } from '../../src/project/world';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { compileWithStdLook } from '../support/look';
import {
  testWorldStructures,
  testWorldTrees,
  testWorldNaturalProps,
  VILLAGE_TREE_IMPORTS,
} from '../support/world';

const sizes = {
  basalt_base: [8, 4, 8],
  copper_repeat: [8, 3, 8],
  quartz_cap: [8, 5, 8],
  print_house: [8, 14, 8],
} as const;
const source = `ashfox 1
world mesa {
  ${VILLAGE_TREE_IMPORTS}
  ${Object.keys(sizes)
    .map((id) => `import "../structures/${id}.ashfox" as ${id};`)
    .join('\n')}
  terrain { size = 256u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region ridge { landform = continent; at = (0, 0); radius = 120; elevation = 24; climate = temperate; blend = 12; }
  settlement summit {
    at = (0, 0); radius = 68; plan = grid; palette = concrete_glass;
    flatten { blend = 12; elevation = 24; }
    buildings {
      tower high { podium = basalt_base; shaft = copper_repeat; floors = 4; crown = quartz_cap; }
      tower low { podium = basalt_base; shaft = copper_repeat; floors = 1; crown = quartz_cap; }
      print_house as press;
    }
  }
}`;
// Two basement rows occupy grid space below the frame and never lift the shaft.
const voxels = new Int32Array(8 * 6 * 8).fill(1);
const grid: StructureGrid = {
  id: 'basalt_base',
  trim: testStructureCatalog.trim,
  dataVersion: 1,
  density: 1,
  seed: 1,
  size: [8, 6, 8],
  originY: -2,
  states: ['minecraft:air', 'minecraft:stone'].map(cell),
  voxels: publishReadonly(voxels),
  customTags: Array.from({ length: voxels.length }, () => null),
  customPlacements: [],
  floors: [],
  rooms: [],
  openings: [],
  sockets: [],
  hasRoofTrim: false,
  roofCount: 0,
  dormerCount: 0,
  chimneyCount: 0,
  semanticStats: {
    roomCount: 0,
    facadeCount: 0,
    stairCount: 0,
    weatheringCount: 0,
    rawSetCount: 0,
  },
};
const unit = parseWorldSource(source, 'mesa.ashfox');
const catalog = new Map(testWorldStructures(unit, sizes));
catalog.set(grid.id, { ...catalog.get(grid.id)!, emissiveAliases: {}, grid });
const product = compileWithStdLook(unit, {
  file: 'mesa.ashfox',
  structures: catalog,
  trees: testWorldTrees(unit),
  naturalProps: testWorldNaturalProps(unit),
});
const structures = product.structures!;
const settlement = product.settlements[0]!;
const placements = ['high', 'low', 'press'].map((alias) =>
  settlement.placements.find((p) => p.alias === alias)!,
);
const high = placements[0]!;
assert.deepEqual(
  placements.map((p) => placementHeight(p, structures)),
  [21, 12, 14],
);
assert.deepEqual(
  placements.map((p) => placementRoofY(p, structures)),
  [45, 36, 38],
);
assert.equal(product.worldState.life!.flocks[0]!.center[1], 51, 'six metres above the crown');
assert.equal(placementHeight({ structure: grid.id }, structures), 4);
const lifted = {
  ...high,
  position: [0, 27, 0] as const,
  facingDeg: 90 as const,
};
assert.equal(placementRoofY(lifted, structures), 48);
const mesh = buildTowerProxyMesh({
  ...product,
  settlements: [{ ...settlement, placements: [lifted, placements[1]!] }],
})!;
assert.equal(mesh.towers, 2);
assert.equal(Math.max(...mesh.positions.filter((_, i) => i % 3 === 1)), 48);

const village = settlement.village!;
const parcelsFor = (roles: readonly WorldCompiledParcel['districtRole'][]) =>
  placements.map((p, i) => {
    const lot = village.parcels?.find((l) => l.id === p.parcelId);
    assert.ok(lot, p.alias);
    return { ...lot, districtRole: roles[i]! };
  });
const audit = (parcels: readonly WorldCompiledParcel[]) =>
  auditSkylineHierarchy({
    ...product,
    settlements: [{ ...settlement, placements, village: { ...village, parcels } }],
  });
const rising = parcelsFor(['civic_plaza', 'outskirts_farmland', 'market_ward']);
const skyline = standingSkyline(placements, rising, structures);
assert.deepEqual(
  skyline.map((b) => b.heightM),
  [21, 12, 14],
);
assert.ok(keepsSkyline(skyline.slice(0, 2), skyline[2]!));
assert.ok(audit(rising).passed);
const inverted = parcelsFor(['market_ward', 'outskirts_farmland', 'civic_plaza']);
const reversed = standingSkyline(placements, inverted, structures);
assert.equal(keepsSkyline(reversed.slice(1), reversed[0]!), false);
assert.deepEqual(audit(inverted).issues, ['summit:core(14.0m)<ward(21.0m)']);
assert.throws(() => placementHeight(high, {}), /quartz_cap/);
assert.throws(
  () => placementHeight({ ...high, stack: { ...high.stack!, levels: [] } }, structures),
  /Empty placement stack/,
);
