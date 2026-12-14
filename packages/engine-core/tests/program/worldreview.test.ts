import { fullLandUse } from '../../src/compiler/world/landUseView';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileStructureUnits, parseStructureSource } from '../../src';
import { buildWorldLandUseMask } from '../../src/compiler/world/landUse';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';
import { createVillageWalk } from '../../src/compiler/world/village/walkGrid';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

const worldPath = 'review_fixture.ashfox';
const structurePath = 'hall.ashfox';
const structure = compileStructureUnits(
  testStructureCatalog,
  structurePath,
  new Map([
    [
      structurePath,
      parseStructureSource(
        `ashfox 1
structure hall {
  size = (9b, 6b, 9b);
  palette { oak = "minecraft:oak_planks"; }
  floor ground {
    y = 0b; height = 4b;
    room main {
      from = (1b, 1b); size = (7b, 7b); kind = living;
      floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = scifi; }
        architecture { molding = strip_light; strip_light_color = "#0077ff"; }
      }
    }
  }
}`,
        structurePath,
      ),
    ],
  ]),
  {},
  (_, path) => path,
);
const world = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world review_fixture {
  import "./hall.ashfox" as hall;
  terrain {
    size = 128.5u; chunk_size = 64.25u; sea_level = 0; seed = 21;
    hydrology { rivers = 0; lakes = false; }
  }
  region land { landform = continent; at = (0, 0); radius = 59; elevation = 46; climate = temperate; }
  settlement center {
    at = (0, 0); radius = 30; center = none; dressing = low; infill = false;
    buildings { hall as house { facing = south; } }
  }
}`,
    worldPath,
  ),
  {
    file: worldPath,
    structures: new Map([
      [
        'hall',
        { id: 'hall', emissiveAliases: {}, grid: structure.grid, size: structure.grid.size },
      ],
    ]),
  },
);
const settlement = world.settlements[0]!;
const placement = settlement.placements[0]!;
const lot = settlement.village?.parcels?.find((parcel) => parcel.occupiedBy === placement.alias);
assert.ok(lot);
const columnWidth = 64.25 / 64;
assert.deepEqual(
  [placement.position[0], placement.position[2]],
  [-11.5 * columnWidth, 0.5 * columnWidth],
  'the lot-approved site is on the LOD0 column lattice',
);

const strip = structure.playableMeta.lights.find((light) => light.color === '#0077ff');
assert.ok(strip, 'authored strip color reaches playable lights');
assert.ok(
  world.worldState.interiorLights?.some((light) => light.color === strip.color),
  'world lighting retains the authored strip color',
);

const bareEdgeSettlement = {
  name: 'terrain_edge',
  at: [-94, 0] as const,
  radius: 5,
  safeZone: 6,
  padElevation: 20,
  placements: [],
};
const edgeWorld = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world edge_world {
  terrain { size = 195u; chunk_size = 65u; sea_level = 0; seed = 21; }
  region land { landform = continent; at = (-72, 0); radius = 60; elevation = 46; climate = temperate; }
}`,
    'edge_world.ashfox',
  ),
);
const walk = createVillageWalk(edgeWorld, bareEdgeSettlement);
const edge = walk.cellAt(-94, 0);
assert.ok(edge >= 0 && Number.isInteger(edge));
const [x, y, z] = walk.pointOf(edge);
assert.ok(Number.isFinite(y));
assert.equal(walk.cellAt(x, z), edge);
const neighbor = walk.cellAt(-93, 0);
assert.equal(neighbor, edge + 1);

const add = WorldSpatialBins.prototype.add;
const watch = mock.method(
  WorldSpatialBins.prototype,
  'add',
  function (this: WorldSpatialBins<unknown>, bounds: WorldXzBounds, value: unknown) {
    const half = world.heightfield.size / 2;
    assert.ok(bounds.minX >= -half && bounds.minZ >= -half);
    assert.ok(bounds.maxX <= half && bounds.maxZ <= half);
    add.call(this, bounds, value);
  },
);
try {
  const mask = buildWorldLandUseMask({
    ...world.heightfield,
    settlements: [{ ...settlement, safeZone: 1_000_000 }],
  });
  assert.ok(watch.mock.callCount() > 0, 'settlement geometry was indexed');
  assert.equal(mask.cells.length, world.heightfield.gridSize ** 2);
  assert.equal(
    fullLandUse(mask).sample(placement.position[0], placement.position[2]),
    'building_footprint',
  );
} finally {
  watch.mock.restore();
}
