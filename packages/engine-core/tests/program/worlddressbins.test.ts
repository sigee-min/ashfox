import { testStructureCatalog } from '../support/look';
import { testGrowth, testFixtures } from '../support/fixtures';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type { WorldCompiledLane, WorldCompiledRoad } from '../../src/compiler/world/contract';
import {
  distSegmentToPlacementBox,
  placementBounds,
  placementsOverlap,
  type PlacementBox,
} from '../../src/compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';
import { makeCtx } from '../support/dressing';
import { hangStreetLines } from '../../src/compiler/world/dressing/overhead';

import {
  streetObstacleShape,
  streetCrownBox,
} from '../../src/compiler/world/village/streetTreeObstacles';
import { growPlacementBox } from '../../src/compiler/world/siteGeometry';
import {
  lampCrowdsTree,
  treeCrownBlocked,
  createDressingClearance,
  dressingRoads,
} from '../../src/compiler/world/village/clearance';
import type {
  PlannedPlacementEntry,
  VillageTerrainEnv,
} from '../../src/compiler/world/village/contract';

const roadEnv: VillageTerrainEnv = {
  chunkSize: 32,
  heights: new Float32Array(4),
  baseHeights: new Float32Array(4),
  riverMask: new Float32Array(4),
  waterLevel: new Float32Array(4),
  lockedPads: new Uint8Array(4),
  roadMask: new Float32Array(4),
  roadSurface: new Uint8Array(4),
  gridSize: 2,
  size: 2048,
  cellSize: 2048,
  seaLevel: 0,
};

const emptyVillage = { entries: [], retainingWalls: [] };

const lot = (x: number, z: number, i: number): PlannedPlacementEntry => ({
  placement: {
    alias: `lot${i}`,
    settlement: 'city',
    structure: 'shop',
    building: testStructureCatalog.building(['shop']),
    position: [x, 10, z],
    facingDeg: 90,
    footprint: [6, 9],
    padElevation: 10,
    maxClearanceDelta: 0,
  },
  doorThreshold: [x, z + 4],
  structureRef: { id: 'shop', size: [6, 5, 9], doorThresholds: [] },
  span: {
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
  },
});

const shopLane = ({
  placement,
  doorThreshold: [x, z],
}: PlannedPlacementEntry): WorldCompiledLane => ({
  id: placement.alias,
  targetAlias: placement.alias,
  rank: 'alley',
  width: 1,
  points: [
    [x - 0.25, 10, z],
    [x, 10, z + 5],
    [x + 9, 10, z + 5],
  ],
});

const boxAt = (x: number, z: number, facingDeg = 37): PlacementBox => ({
  position: [x, 10, z],
  facingDeg,
  footprint: [3, 1],
});

const horizontal = boxAt(0, 0, 0);
assert.equal(placementsOverlap(horizontal, boxAt(0, 1, 0)), false);
assert.equal(placementsOverlap(horizontal, boxAt(0, 1 - 5e-7, 0)), false);
assert.equal(placementsOverlap(horizontal, boxAt(0, 1 - 2e-6, 0)), true);
// Only the diagonal box's short axis separates the pair at 1.5.
for (const [offset, overlaps] of [
  [1.5, false],
  [1.3, true],
] as const) {
  const diagonal = boxAt(offset, offset, 45);
  assert.equal(placementsOverlap(horizontal, diagonal), overlaps);
  assert.equal(placementsOverlap(diagonal, horizontal), overlaps);
}

// The first four blocks straddle both zero axes. Remaining blocks increase town density at a
// distance from those queries, so the candidate counts must stay constant as the town expands.
const runTown = (side: number): readonly number[][] => {
  const entries = Array.from({ length: side * side }, (_, i) =>
    lot((i % side) * 32 - 16, Math.floor(i / side) * 32 - 16, i),
  );
  const lanes = entries.map(shopLane);
  const protectedBoxes = entries.map(({ doorThreshold: [x, z] }) => boxAt(x, z));
  const { clearance, props } = createDressingClearance(
    { entries, retainingWalls: [] },
    lanes,
    () => [],
    protectedBoxes,
    [],
    testFixtures,
    testGrowth,
  );
  const accepted = entries.map(
    ({
      placement: {
        position: [x, , z],
      },
    }) => boxAt(x, z - 5),
  );
  accepted.forEach((box, i) =>
    clearance.recordGround(box, {
      id: `bench${i}`,
      asset: 'modern_bench',
      kind: 'bench',
      position: box.position,
      facingDeg: box.facingDeg,
      scale: 1,
    }),
  );
  assert.equal(props.length, side * side);

  return [-16, 16].flatMap((x) =>
    [-16, 16].map((z) => {
      const atBuild = boxAt(x + 4, z);
      const atDoor = boxAt(x, z + 4);
      const atBench = boxAt(x, z - 5, 127);
      const buildings = clearance.buildings(placementBounds(atBuild));
      const doors = clearance.protectedBoxes(atDoor);
      const ground = clearance.ground(atBench);
      const blockers = clearance.blockers(atBench);
      const routes = clearance.routes(placementBounds(atDoor));
      assert.deepEqual(
        buildings.filter((e) => placementsOverlap(e.placement, atBuild)),
        entries.filter((e) => placementsOverlap(e.placement, atBuild)),
      );
      assert.deepEqual(
        doors.filter((b) => placementsOverlap(b, atDoor)),
        protectedBoxes.filter((b) => placementsOverlap(b, atDoor)),
      );
      assert.deepEqual(
        ground.filter((b) => placementsOverlap(b, atBench)),
        accepted.filter((b) => placementsOverlap(b, atBench)),
      );
      assert.equal(blockers.filter(({ box }) => placementsOverlap(box, atBench)).length, 1);
      assert.ok(
        routes.some(
          ({ start, end, clearance: radius }) =>
            distSegmentToPlacementBox(atDoor, start, end) < radius,
        ),
        'the first door-approach segment intersects the rotated prop at its endpoint',
      );
      assert.ok(routes.every((r) => r.doorApproach));
      return [buildings.length, doors.length, ground.length, blockers.length, routes.length];
    }),
  );
};

const small = runTown(2);
assert.deepEqual(runTown(24), small, '576 lots keep the same candidate counts as four local lots');
assert.ok(small.every((counts) => counts.every((count) => count >= 1 && count <= 2)));

const road: WorldCompiledRoad = {
  name: 'across',
  kind: 'road',
  width: 4,
  surface: 'dirt',
  maxSlopeLimit: 1,
  actualMaxSlope: 0,
  points: [
    [-24, 10, -24],
    [24, 10, 24],
  ],
};
const ferry: WorldCompiledRoad = { ...road, name: 'ferry', kind: 'route', routeKind: 'ferry' };
const { clearance } = createDressingClearance(
  emptyVillage,
  [],
  dressingRoads(roadEnv, [ferry, road]),
  [],
  [],
  testFixtures,
  testGrowth,
);
const acrossBins = boxAt(0, 0);
const crossings = clearance.routes(placementBounds(acrossBins));
assert.equal(crossings.length, 1, 'cross-bin segments are deduplicated and ferries are excluded');
assert.equal(crossings[0]!.doorApproach, false);
assert.equal(distSegmentToPlacementBox(acrossBins, crossings[0]!.start, crossings[0]!.end), 0);

const visitedBins = ({ minX, maxX, minZ, maxZ }: WorldXzBounds, receiver: unknown): number => {
  const span = Object.getOwnPropertyDescriptor(receiver, 'span')?.value;
  assert.ok(typeof span === 'number');
  const occupied = (min: number, max: number) =>
    Math.floor(max / span) - Math.floor(min / span) + 1;
  return occupied(minX, maxX) * occupied(minZ, maxZ);
};

const longRouteWork = (half: number, width = road.width): number => {
  const diagonal: WorldCompiledRoad = {
    ...road,
    width,
    points: [
      [-half, 10, half],
      [half, 10, -half],
    ],
  };
  const add = mock.method(WorldSpatialBins.prototype, 'add');
  try {
    const queryRoads = dressingRoads(roadEnv, [diagonal]);
    const { clearance } = createDressingClearance(
      emptyVillage,
      [],
      queryRoads,
      [],
      [],
      testFixtures,
      testGrowth,
    );
    assert.deepEqual(clearance.routes(placementBounds(boxAt(half - 5, half - 5))), []);
    for (const box of [boxAt(0, 0), boxAt(-half, half), boxAt(half - 1, -half + 4)]) {
      const candidates = clearance.routes(placementBounds(box));
      assert.equal(
        candidates.length,
        1,
        'endpoint and seam queries return the original segment once',
      );
      const { start, end, clearance: reach } = candidates[0]!;
      assert.deepEqual(
        [start, end],
        [
          [-half, half],
          [half, -half],
        ],
      );
      assert.ok(distSegmentToPlacementBox(box, start, end) < reach);
    }
    return add.mock.calls.reduce((sum, call) => sum + visitedBins(call.arguments[0], call.this), 0);
  } finally {
    add.mock.restore();
  }
};

const shortWork = longRouteWork(128);
const longWork = longRouteWork(1024);
assert.ok(
  longWork <= shortWork * 8,
  'eight times the route length visits at most eight times the bins',
);
assert.ok(longWork <= 1152, 'a 2048-metre diagonal avoids indexing the full bounding square');
const wideWork = longRouteWork(1024, 512);
assert.ok(wideWork <= 64, 'a wide route increases bin span instead of replicating fine bins');

const testSharedRoads = (): void => {
  const distant: WorldCompiledRoad = {
    ...road,
    points: [
      [800, 10, 799],
      [808, 10, 799],
    ],
  };
  const roads = [road, distant, { ...road, width: 512 }, { ...road, width: 6 }];
  const add = mock.method(WorldSpatialBins.prototype, 'add');
  try {
    const origin = createDressingClearance(
      emptyVillage,
      [shopLane(lot(0, -4, 0))],
      dressingRoads(roadEnv, roads),
      [],
      [],
      testFixtures,
      testGrowth,
    ).clearance;
    const originHits = origin.routes(placementBounds(boxAt(0, 0)));
    assert.deepEqual(
      originHits.map((hit) => hit.clearance),
      [0.6, 0.6, 2.1, 256.1, 3.1],
    );
    const indexed = add.mock.callCount();

    const remote = createDressingClearance(
      emptyVillage,
      [],
      dressingRoads(roadEnv, roads),
      [],
      [],
      testFixtures,
      testGrowth,
    ).clearance;
    const remoteBox = boxAt(804, 799);
    const remoteHits = remote.routes(placementBounds(remoteBox));
    assert.deepEqual(
      remoteHits.map((hit) => hit.start),
      [[800, 799]],
    );
    assert.equal(add.mock.callCount(), indexed, 'a second village makes no world-road insertions');
  } finally {
    add.mock.restore();
  }
};

testSharedRoads();
console.log(
  `worlddressbins tests ok: ${shortWork} bins at 256 m, ${longWork} at 2048 m, ${wideWork} at 512 m wide`,
);

const testFixedTrees = () => {
  const anchors = Array.from({ length: 128 }, (_, i) => {
    const tree = streetObstacleShape(
      { asset: 'urban_street_tree', position: [i * 32 + 15.5, 0, -0.5] },
      testFixtures,
      testGrowth,
    );
    assert.ok(tree?.kind === 'crownPit');
    return tree;
  });
  const add = mock.method(WorldSpatialBins.prototype, 'add');
  try {
    const first = createDressingClearance(
      emptyVillage,
      [],
      () => [],
      [],
      anchors,
      testFixtures,
      testGrowth,
    ).clearance;
    const indexed = add.mock.callCount();
    assert.ok(indexed >= anchors.length);
    const second = createDressingClearance(
      emptyVillage,
      [],
      () => [],
      [],
      anchors,
      testFixtures,
      testGrowth,
    ).clearance;
    assert.equal(add.mock.callCount(), indexed);
    const fresh = createDressingClearance(
      emptyVillage,
      [],
      () => [],
      [],
      anchors.slice(1),
      testFixtures,
      testGrowth,
    ).clearance;
    assert.equal(treeCrownBlocked(fresh, anchors[0]!.at, 'urban_street_tree', 0.1), false);
    for (const [index, c] of [first, second].entries()) {
      for (const delta of [2.29, 2.3, 3.59, 3.6, 3.99, 4, 4.01]) {
        const x = anchors[index]!.at[0] + delta;
        const at = [x, -0.5] as const;
        const lamp = boxAt(...at, 0);
        const expanded = growPlacementBox(lamp, 0.1);
        assert.equal(
          lampCrowdsTree(c, lamp, 0.1),
          anchors.some((t) => placementsOverlap(growPlacementBox(t.crown, 0.1), lamp)),
        );
        assert.equal(
          treeCrownBlocked(c, at, 'urban_street_tree', 0.1),
          anchors.some((t) => placementsOverlap(streetCrownBox(at), t.crown)),
        );
        assert.equal(
          c.ground(expanded).some((b) => placementsOverlap(expanded, b)),
          anchors.some((t) => placementsOverlap(expanded, t.pit)),
        );
      }
    }
    first.recordMount({
      kind: 'tree',
      asset: 'urban_street_tree',
      id: 'local',
      position: [0.5, 0, 0.5],
      scale: 1,
      facingDeg: 0,
    });
    assert.equal(treeCrownBlocked(second, [0.5, 0.5], 'urban_street_tree', 0.1), false);
  } finally {
    add.mock.restore();
  }
};
testFixedTrees();

const overhead = (remote: number) => {
  let reads = 0;
  const entries = [-6, 6].map((z, i) => {
    const e = lot(0.5, z, i);
    return { ...e, structureRef: { ...e.structureRef!, size: [6, 12, 9] as const } };
  });
  const distant = Array.from({ length: remote }, (_, i) => {
    const e = lot(128 + i * 32, 0, i + 2);
    return {
      ...e,
      get placement() {
        reads++;
        return e.placement;
      },
    };
  });
  const ctx = makeCtx({
    village: { entries: [...entries, ...distant] },
    lanes: [
      {
        id: 'lane',
        width: 3,
        rank: 'alley',
        points: [
          [-2.25, 10, 0],
          [0, 10, 0],
          [2.25, 10, 0],
        ],
      },
    ],
  });
  ctx.env.heights.fill(10);
  for (const { placement, structureRef } of entries) {
    assert.equal(
      ctx.resolver.reserveStructure(placement, structureRef, placement.padElevation),
      null,
    );
  }
  for (let i = 0; i < remote; i++)
    ctx.clearance.recordMount({
      kind: 'tree',
      asset: 'urban_street_tree',
      id: String(i),
      scale: 1,
      facingDeg: 0,
      get position() {
        reads++;
        return [128.5 + i * 32, 10, 0.5] as const;
      },
    });
  reads = 0;
  hangStreetLines(ctx);
  assert.equal(reads, 0);
  return ctx.props.slice(remote).map((p) => p.position);
};
assert.deepEqual(overhead(0), [
  [-2.25, 10, 0],
  [2.25, 10, 0],
]);
assert.deepEqual(overhead(512), overhead(0));
