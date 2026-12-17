import { testThemes } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { fullLandUse, croppedLandUse } from '../../src/compiler/world/landUseView';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type {
  WorldCompiledLane,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
  WorldLandUse,
  WorldVillageExclusionMask,
} from '../../src/compiler/world/contract';
import type { WorldCompiledFortification } from '../../src/compiler/world/contractCivil';
import {
  buildWorldLandUseMask,
  buildLandUseWindow,
  settlementAabb,
  hitsSettlementFootprint,
} from '../../src/compiler/world/landUse';

import { makeCtx } from '../support/dressing';
import { boundsOverlap } from '../../src/compiler/world/spatialBins';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import {
  compileVillageDressing,
  dressingSettlements,
} from '../../src/compiler/world/village/dressing';
import { villageYards, yardPoint, anchorPoses } from '../../src/compiler/world/village/yardAnchors';
import { planVillageTrees, stampVillageTrees } from '../../src/compiler/world/village/villageTrees';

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
// Half ties round toward the higher grid index, even on the negative side of the world.
const square = {
  gridSize: 3,
  size: 4,
  cellSize: 2,
  width: 1,
  cells: Uint8Array.of(1, 2, 3, 4, 5, 1, 2, 3, 4),
};
const clamped = fullLandUse(square);
assert.equal(clamped.sample(-1.001, -2), 'village_yard');
assert.equal(clamped.sample(-1, -2), 'village_plaza');
assert.equal(clamped.sample(-1, -1), 'water');
assert.equal(clamped.sample(-50, -50), 'village_yard');
assert.equal(clamped.sample(50, -50), 'village_road');
assert.equal(clamped.sample(-50, 50), 'village_plaza');
assert.equal(clamped.sample(50, 50), 'building_footprint');
const crop = croppedLandUse({
  size: 8,
  cellSize: 2,
  x0: 1,
  z0: 2,
  width: 2,
  cells: Uint8Array.of(1, 2, 3),
});
assert.equal(crop.sample(-3, -1), 'village_yard');
assert.equal(crop.sample(-1, 0), 'village_plaza');
assert.equal(crop.sample(-2, 1), 'village_road');
assert.equal(crop.sample(0, 2), 'wild', 'missing last cell');
for (const [x, z] of [
  [-3.01, 2],
  [1, 0],
  [-2, -1.01],
  [-2, 3],
] as const)
  assert.equal(crop.sample(x, z), 'wild');

const full = buildWorldLandUseMask(inputs);
const fullView = fullLandUse(full);
for (const [x, z, expected] of cases) {
  assert.equal(full.cells[cellAt(x, z)], expectedCodes[expected], `mask code for ${expected}`);
  assert.equal(fullView.sample(x, z), expected, `land use at (${x}, ${z})`);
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
  const regional = buildLandUseWindow(inputs, bounds, () => inputs.settlements);
  assert.equal(regional.cells.length, 64);
  for (let z = -128; z <= 128; z++) {
    for (let x = -128; x <= 128; x++) {
      const active = x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ;
      assert.equal(regional.sample(x, z), active ? fullView.sample(x, z) : 'wild');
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

assert.equal(full.cells.length, gridSize ** 2);
const clipped = buildLandUseWindow(
  inputs,
  { minX: -140, maxX: -125, minZ: 126, maxZ: 132 },
  () => inputs.settlements,
);
assert.equal(clipped.cells.length, 12);
clipped.cells.fill(1);
for (const [x, z] of [
  [-129, 126],
  [-124, 126],
  [-128, 125],
  [-128, 129],
] as const)
  assert.equal(clipped.sample(x, z), 'wild');
assert.equal(clipped.sample(-128, 128), 'village_yard');

const outside = buildLandUseWindow(inputs, { minX: 130, maxX: 140, minZ: 5, maxZ: 12 }, () =>
  assert.fail('disjoint window queried geometry'),
);
assert.equal(outside.cells.length, 0);
assert.equal(outside.sample(128, 6), 'wild');

const ctx = makeCtx();
reads = 0;
const query = dressingSettlements(trackedSites);
const empty = compileVillageDressing(
  ctx.village,
  { ...town, village: { ...town.village!, lanes: [], exclusionMasks } },
  ctx.env,
  [],
  ctx.trees,
  ctx.resolver,
  query,
);
assert.deepEqual(empty, { props: [], report: {}, exclusionMasks });
assert.equal(reads, 0);
for (const site of sites) {
  const x = settlementAabb(site).maxX;
  for (const delta of [0, 0.01, -10]) {
    const region = { minX: x + delta, maxX: x + delta + 65, minZ: 16, maxZ: 16 };
    const expected = sites.filter((s) => boundsOverlap(settlementAabb(s), region));
    assert.deepEqual(query(region, town), [town, ...expected]);
  }
}
assert.equal(reads, sites.length, 'all queries share one traversal');
const overlapping = dressingSettlements([nearby, { ...nearby, name: town.name }]);
for (const [x, z, expected] of cases) {
  const window = buildLandUseWindow(inputs, { minX: x, maxX: x, minZ: z, maxZ: z }, (region) =>
    overlapping(region, town),
  );
  assert.equal(window.sample(x, z), expected);
}

const parcel = (id: string, width: number): WorldCompiledParcel => ({
  id,
  streetId: 'main',
  boundary: [],
  center: [0, 0],
  frontageEdge: [
    [0, 0],
    [1, 0],
  ],
  streetFacingDeg: 0,
  width,
  depth: 24,
  elevation: 10,
  districtName: 'rural',
  districtRole: 'rural_homestead',
  parcelKind: 'rural_homestead',
});
const entry = (parcelId: string, facingDeg: 0 | 90 | 180 | 270) => ({
  placement: {
    ...placement(0, 0),
    alias: parcelId,
    building: testStructureCatalog.building(['dwelling']),
    facingDeg,
  },
  span: ctx.village.span,
  parcelId,
  doorThreshold: [0, 2] as const,
});
for (const n of [32, 64]) {
  let keys = 0;
  const parcels = Array.from({ length: n }, (_, i) => ({
    ...parcel(String(i), 20),
    get id() {
      keys++;
      return String(i);
    },
  }));
  const entries = Array.from({ length: n + 1 }, (_, i) => entry(String(i), 90));
  const plan = {
    ...ctx.village,
    theme: testThemes.rural,
    entries,
    parcels: [...parcels, parcel('0', 200)],
  };
  const yards = villageYards(plan);
  assert.equal(yards[0]!.lot.maxX, 10);
  assert.equal(yards[n]!.parcel, undefined);
  assert.deepEqual(
    yards[n]!.lot,
    villageYards({ ...plan, parcels: [], entries: [entries[n]!] })[0]!.lot,
  );
  planVillageTrees(plan, ctx.env, 97, ['orchard_tree'], yards);
  assert.equal(keys, n, 'one parcel key read per lot including during tree planning');
}

for (const facing of [0, 90, 180, 270] as const) {
  const plan = {
    ...ctx.village,
    theme: testThemes.rural,
    entries: [entry('a', facing)],
    parcels: [parcel('a', 20.25)],
  };
  const [yard] = villageYards(plan);
  const ring: ReturnType<typeof yardPoint>[] = [];
  for (let z = yard!.lot.backZ - 2; z <= yard!.wall.z; z += 0.5) {
    for (let x = yard!.lot.minX - 3; x <= yard!.lot.maxX + 3; x += 0.5) {
      const point = yardPoint(yard!, x, z);
      const distance = distToPlacementBox(yard!.entry.placement, ...point);
      if (distance >= 3 && distance <= 5) ring.push(point);
    }
  }
  const seeded = () =>
    planVillageTrees(plan, ctx.env, 79)
      .filter((site) => site.space === 'yard')
      .map((site) => [site.asset, [...site.spots]] as const);
  const result = seeded();
  assert.equal(result.length, 3);
  assert.deepEqual(seeded(), result);
  result.forEach(([, spots], k) => {
    const offset = k * Math.floor(ring.length / result.length);
    assert.deepEqual(spots, [...ring.slice(offset), ...ring.slice(0, offset)]);
  });
}

const remoteLot = { ...parcel('a', 10), center: [100, 0] as const };
const remotePlan = {
  ...ctx.village,
  theme: testThemes.rural,
  entries: [entry('a', 0)],
  parcels: [remoteLot],
};
assert.ok(
  !planVillageTrees(remotePlan, ctx.env, 79, []).some((site) => site.space === 'yard'),
  'empty rings do not request imports',
);

let projections = 0;
const wide = {
  ...entry('wide', 0),
  placement: {
    ...entry('wide', 0).placement,
    get position() {
      projections++;
      return [0, 10, 0] as const;
    },
  },
};
const firstAttemptReads = (width: number) => {
  const plan = {
    ...ctx.village,
    theme: testThemes.rural,
    entries: [wide],
    parcels: [parcel('wide', width)],
  };
  const yards = villageYards(plan);
  const yardSites = planVillageTrees(plan, ctx.env, 97, [], yards).filter(
    (site) => site.space === 'yard',
  );

  const before = projections;
  stampVillageTrees(ctx, 'yard', yardSites, yards);
  assert.equal(projections, before, 'zero density cap skips imports and enumeration');
  assert.throws(
    () => stampVillageTrees({ ...ctx, village: plan }, 'yard', yardSites, yards),
    /orchard_tree/,
  );
  assert.equal(projections, before, 'missing imports fail before generating candidates');
  assert.ok(yardSites[0]!.spots[Symbol.iterator]().next().value);
  assert.ok(anchorPoses(yards[0]!, 'yard', [1, 1], 1)[Symbol.iterator]().next().value);
  return projections - before;
};
const smallReads = firstAttemptReads(20);
assert.equal(firstAttemptReads(1000000), smallReads);
assert.ok(smallReads <= 40, 'two first attempts project at most one row and its edges');
