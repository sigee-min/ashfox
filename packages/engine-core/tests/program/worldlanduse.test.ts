import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  WorldCompiledLane,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldLandUse,
  WorldVillageExclusionMask,
} from '../../src/compiler/world/contract';
import type { WorldCompiledFortification } from '../../src/compiler/world/contractCivil';
import {
  buildWorldLandUseMask,
  landUseAt,
  hitsSettlementFootprint,
} from '../../src/compiler/world/landUse';

const placement = (x: number, z: number): WorldCompiledPlacement => ({
  settlement: 'town',
  structure: 'house',
  alias: `house_${x}_${z}`,
  position: [x, 10, z],
  facingDeg: 90,
  footprint: [5.5, 1.5],
  doorThreshold: [x + 3, z],
  padElevation: 10,
  maxClearanceDelta: 0,
});

const tower = (x: number, z: number): WorldCompiledFortification['towers'][number] => ({
  id: `tower_${x}_${z}`,
  pos: [x, z],
  baseY: 10,
  topY: 14,
  radius: 1.7,
  kind: 'corner',
});

const lanes: WorldCompiledLane[] = [
  {
    id: 'diagonal',
    width: 1,
    points: [
      [-109, 10, -79],
      [-59, 10, -29],
    ],
  },
  {
    id: 'crossing',
    width: 1,
    points: [
      [-49, 10, 0],
      [19, 12, 0],
    ],
  },
  {
    id: 'point',
    width: 1,
    points: [
      [-60, 10, 28],
      [-60, 11, 28],
    ],
  },
  { id: 'singleton', width: 1, points: [[-60, 10, 40]] },
];
const placements = [placement(-32, 0)];
const towers = [tower(-16, 0)];
const exclusionMasks: WorldVillageExclusionMask[] = [
  { kind: 'parcel', center: [-32, -24], halfSize: [5, 1], rotationDeg: 45 },
  { kind: 'garden', center: [-50, -20], halfSize: [2.5, 0.5], rotationDeg: 90 },
];
for (let z = 24; z <= 108; z += 14) {
  lanes.push({
    id: `street_${z}`,
    width: 2,
    points: Array.from({ length: 89 }, (_, i) => [24 + i, 10, z - 5]),
  });
  for (let x = 24; x <= 108; x += 14) {
    placements.push(placement(x, z));
    towers.push(tower(x + 5, z + 5));
    exclusionMasks.push({
      kind: 'garden',
      center: [x - 5, z + 5],
      halfSize: [2, 1],
      rotationDeg: 45,
    });
  }
}

const town: WorldCompiledSettlement = {
  name: 'town',
  at: [0, 0],
  radius: 12,
  safeZone: 16,
  padElevation: 10,
  placements,
  village: {
    plan: 'grid',
    center: 'none',
    dressing: 'low',
    plazaCenter: [0, 0],
    plazaRadius: 3.6,
    plazaElevation: 10,
    lanes,
    plinths: [],
    props: [],
    exclusionMasks,
    fortification: { perimeter: [], towers, gatehouses: [], wallSegments: [] },
  },
};
const nearby: WorldCompiledSettlement = {
  name: 'nearby',
  at: [0, 0],
  radius: 8,
  safeZone: 10,
  padElevation: 10,
  placements: [{ ...placement(0, 0), settlement: 'nearby' }],
};

const size = 256;
const gridSize = size + 1;
const field = () => new Float32Array(gridSize ** 2);
const cellAt = (x: number, z: number) => (z + size / 2) * gridSize + x + size / 2;
const heights = field().fill(10);
const waterLevel = field();
const riverMask = field();
const roadMask = field();
waterLevel[cellAt(0, 0)] = 12;
waterLevel[cellAt(4, 0)] = 12;
riverMask[cellAt(8, 0)] = 0.23;
roadMask[cellAt(0, 15)] = 0.25;
roadMask[cellAt(0, 17)] = 0.25;
const inputs = {
  size,
  gridSize,
  cellSize: 1,
  heights,
  waterLevel,
  riverMask,
  roadMask,
  seaLevel: 0,
  settlements: [town, nearby],
};

const cases: readonly (readonly [number, number, WorldLandUse])[] = [
  [0, 0, 'building_footprint'], // Building over water, plaza, and lane.
  [4, 0, 'water'], // Water over plaza and lane.
  [8, 0, 'water'], // River mask over lane.
  [5, 0, 'village_plaza'], // Plaza edge over lane.
  [6, 0, 'village_road'],
  [0, 15, 'village_road'],
  [0, 16, 'village_yard'], // Safe-zone edge.
  [0, 17, 'wild'], // A road mask alone does not zone a cell.
  [-32, 3, 'building_footprint'], // Exact edge of a rotated, padded footprint.
  [-32, 4, 'village_yard'],
  [-29, 1, 'village_road'], // Door threshold and lane overlap.
  [-29, 2, 'village_yard'], // Beyond both.
  [28, 25, 'village_road'], // Door approach outside the lane.
  [-16, 2, 'building_footprint'], // Exact tower edge.
  [-16, 3, 'wild'],
  [-29, -27, 'village_yard'], // Rotated exclusion mask.
  [-29, -24, 'wild'],
  [-49, -23, 'village_yard'], // Exact exclusion-mask corner.
  [-48, -23, 'wild'],
  [-84, -54, 'village_road'], // Interior of a long diagonal segment.
  [-84, -52, 'wild'],
  [-60, 29, 'village_road'], // Degenerate two-point segment.
  [-60, 40, 'wild'], // A singleton polyline has no segment.
];
const expectedCodes: Readonly<Record<WorldLandUse, number>> = {
  wild: 0,
  village_yard: 1,
  village_plaza: 2,
  village_road: 3,
  building_footprint: 4,
  water: 5,
};
const full = buildWorldLandUseMask(inputs);
for (const [x, z, expected] of cases) {
  assert.equal(full.cells[cellAt(x, z)], expectedCodes[expected], `mask code for ${expected}`);
  assert.equal(landUseAt(full, x, z), expected, `land use at (${x}, ${z})`);
}
assert.equal(
  createHash('sha256').update(full.cells).digest('hex'),
  '8f486473cc19a678e572bf61980beec0b8fc434e5457ce4018753b05b10d540a',
  'full mask matches the pre-index classification',
);
assert.deepEqual(buildWorldLandUseMask({ ...inputs, settlements: [nearby, town] }), full);

// This window spans four bins inside the town envelope, far from almost all its geometry.
// Count distance calculations instead of using a machine-dependent wall-clock threshold.
const bounds = { minX: -35, maxX: -28, minZ: -3, maxZ: 4 };
let checks = 0;
const hypot = Math.hypot;
Math.hypot = (...values) => {
  checks++;
  return hypot(...values);
};
try {
  const regional = buildWorldLandUseMask({ ...inputs, bounds });
  for (let z = -128; z <= 128; z++) {
    for (let x = -128; x <= 128; x++) {
      const active = x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ;
      assert.equal(landUseAt(regional, x, z), active ? landUseAt(full, x, z) : 'wild');
    }
  }
  assert.ok(checks < 1000, `expected local distance checks, got ${checks}`);
} finally {
  Math.hypot = hypot;
}

// Empty sites keep their core circle even when absent from the land-use raster.
const sites: WorldCompiledSettlement[] = Array.from({ length: 128 }, (_, i) => ({
  ...nearby,
  at: [i * 64 - 16, 16],
  placements: [],
  safeZone: i % 2 ? 10 : 6,
}));
let reads = 0;
const trackedSites = new Proxy(sites, {
  get(target, key) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key);
  },
});
assert.equal(hitsSettlementFootprint(-16, 16, 0, trackedSites), true);
reads = 0;
for (const radius of [0, 2, 5.5]) {
  for (const site of sites) {
    for (const delta of [-0.001, 0, 0.001, 20]) {
      const x = site.at[0] + Math.max(site.radius, site.safeZone) + radius + delta;
      const hit = sites.some(
        (s) => Math.hypot(x - s.at[0], 16 - s.at[1]) <= Math.max(s.radius, s.safeZone) + radius,
      );
      assert.equal(hitsSettlementFootprint(x, 16, radius, trackedSites), hit);
    }
  }
}
assert.equal(reads, 0, 'queries reuse the index without visiting distant settlements');
for (const [x, z, kind] of cases) {
  if (kind !== 'water')
    assert.equal(hitsSettlementFootprint(x, z, 0, inputs.settlements), kind !== 'wild');
}
