import { testBridgeProfiles } from '../support/look';
import {
  prepareRoadBridgesAndBanks,
  type ResolvedBridgePlan,
} from '../../src/compiler/world/bridgeSynth';
import { indexPlanOverlaps, indexCoverage } from '../../src/compiler/world/bridgeCoverage';
import { densifyPts2d, type Pt2 } from '../../src/compiler/world/bridgeWiden';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { sampleAndClampPolyline } from '../../src/compiler/world/astar';
import { gradeBridgeApproaches } from '../../src/compiler/world/bridgeApproach';
import { bridgeAxisNear, isInnerBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import type { WorldCompiledBridge, WorldCompiledRoad } from '../../src/compiler/world/contract';
import {
  indexGradeDecks,
  createRoadProfile,
  stampRoadProfileSegment,
} from '../../src/compiler/world/roadGrade';
import { surfaceIndexOf, URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadSurface';
import { WorldSpatialBins } from '../../src/compiler/world/spatialBins';

import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';

const terrain = (size: number) => {
  const n = (size + 1) ** 2;
  return {
    heights: new Float32Array(n).fill(5),
    waterLevel: new Float32Array(n).fill(-1e6),
    seaLevel: 0,
    roadMask: new Float32Array(n),
    roadSurface: new Uint8Array(n),
    gridSize: size + 1,
    size,
    riverMask: new Float32Array(n),
    lockedPads: new Uint8Array(n),
    floodFloor: new Float32Array(n).fill(-1e6),
    tunnelSkip: () => false,
  };
};
const deck = (x: number, y = 6): WorldCompiledBridge => ({
  name: 'deck' + x,
  roadName: 'lane',
  position: [x, y, 0],
  direction: [1, 0],
  span: 4,
  width: 2,
  deckEnds: [y, y],
  profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
});
const lane = (
  points: WorldCompiledRoad['points'],
  surface: WorldCompiledRoad['surface'] = 'asphalt',
): WorldCompiledRoad => ({
  name: 'lane',
  kind: 'road',
  width: 2,
  maxSlopeLimit: 0.3,
  actualMaxSlope: 0,
  points,
  surface,
});
const unconstrained = (road: WorldCompiledRoad) =>
  new Map([
    [road.name, { locked: road.points.map(() => false), floors: road.points.map(() => -1e6) }],
  ]);

const verifyPaint = () => {
  for (const [surface, tile] of [
    ['asphalt', 'asphalt_road'],
    ['clay', 'terracotta'],
  ] as const) {
    const grid = terrain(32);
    const road = lane(
      [
        [-10, 5, 0],
        [0, 5, 0],
        [10, 5, 0],
      ],
      surface,
    );
    const center = 16 * 33 + 16;
    grid.roadMask[center + 2] = 1;
    grid.roadSurface[center + 2] = URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
    grid.floodFloor[center - 2] = 6.25;
    gradeBridgeApproaches([road], [deck(0)], unconstrained(road), grid);
    const at = (i: number) =>
      resolveTerrainOrRoadCell(
        testBridgeProfiles.roadBindings,
        testBridgeProfiles.biomes[0]!,
        grid.roadMask[i]!,
        grid.roadSurface[i]!,
      ).tile;
    assert.equal(grid.heights[center - 5], 6, 'upper block of the half-metre transition');
    assert.equal(grid.heights[center - 5 + grid.gridSize], 5, 'adjacent lower block');
    assert.equal(grid.heights[center - 2], 7, 'exact lip obeys flood floor');
    assert.equal(grid.roadMask[center - 2], Math.fround(0.88));
    assert.equal(at(center - 2), tile);
    assert.equal(grid.roadMask[center + 2], 1);
    assert.equal(at(center + 2), 'asphalt_crosswalk');
    assert.equal(grid.roadMask[center], 0, 'inner deck remains clear');
  }
};

const verifyAnchors = (tunnel: boolean, floor: number) => {
  const grid = terrain(40);
  grid.seaLevel = 4; // Even a flood floor within 2.5 m of sea level must survive.
  const center = 20 * 41 + 20;
  grid.floodFloor[center + 5] = floor;
  grid.heights[center - 10] = Math.fround(5.123);
  if (!tunnel) grid.lockedPads[center - 10] = 1;
  const path = [-20, -10, -5, 0, 5, 10, 20].map((x) => [x, 0] as const);
  const sample = sampleAndClampPolyline(path, {
    ...grid,
    name: 'lane',
    kind: 'road',
    width: 2,
    maxSlope: 0.3,
    waypoints: path,
    gradeTerrain: true,
    cellSize: 1,
    blocked: () => false,
    repelled: () => false,
    surfaceIndex: surfaceIndexOf('asphalt'),
    caveTunnels: tunnel
      ? [
          {
            name: 'cut',
            p0: [-11, 0],
            p1: [-9, 0],
            spine2d: [
              [-11, 0],
              [-9, 0],
            ],
            spine3d: [
              [-11, 5.127, 0],
              [-9, 5.127, 0],
            ],
            portalRadius: 1,
            lengthM: 2,
          },
        ]
      : [],
  });
  const road = lane(sample.points);
  const [graded] = gradeBridgeApproaches(
    [road],
    [deck(0)],
    new Map([[road.name, sample.constraints]]),
    grid,
  );
  const pts = graded!.points;
  assert.equal(pts[1]![1], tunnel ? 5.127 : Math.fround(5.123));
  assert.equal(pts[3]![1], 6);
  assert.ok(pts[4]![1] >= floor);
  assert.equal(pts[6]![1], 5);
  if (floor > 10) {
    assert.equal(pts[4]![1], floor, 'infeasible slope yields to the flood minimum and fixed deck');
  } else {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!,
        b = pts[i]!;
      assert.ok(Math.abs(a[1] - b[1]) <= 0.234 * (b[0] - a[0]) + 0.01);
    }
  }
};

const stampGrades = (grid: ReturnType<typeof terrain>, bridges: WorldCompiledBridge[]) => {
  const n = grid.heights.length;
  grid.heights.fill(0);
  stampRoadProfileSegment([-grid.size / 2, 5, 0], [grid.size / 2, 5, 0], 1, {
    ...grid,
    profile: createRoadProfile('road', 2, 1),
    gradeTerrain: true,
    surfaceIndex: surfaceIndexOf('clay'),
    baseHeights: new Float32Array(n),
    roadDist: new Float32Array(n),
    roadSegIdx: new Int32Array(n),
    roadCoreY: new Float32Array(n),
    blocked: () => false,
    generation: 1,
    tags: new Uint32Array(n),
    decksAt: indexGradeDecks(bridges),
    cellSize: 1,
  });
};

const sparse = (count: number, exhaustive: boolean) => {
  const size = 32 * count;
  let visits = 0;
  const bridges = Array.from({ length: count }, (_, i) => {
    const b = deck(16 + 32 * i - size / 2);
    return {
      ...b,
      get position() {
        visits++;
        return b.position;
      },
    };
  });
  const grid = terrain(size);
  const road = lane(Array.from({ length: size + 1 }, (_, i) => [i - size / 2, 5, 0]));
  const spy = exhaustive
    ? mock.method(WorldSpatialBins.prototype, 'at', () =>
        bridges.map((value, order) => ({ value, order })),
      )
    : undefined;
  try {
    stampGrades(grid, bridges);
    const grades = [grid.roadMask.slice(), grid.heights.slice(), grid.roadSurface.slice()];
    const gradeVisits = visits;
    visits = 0;
    grid.heights.fill(5);
    const roads = gradeBridgeApproaches([road], bridges, unconstrained(road), grid);
    const { roadMask, roadSurface, heights } = grid;
    return {
      gradeVisits,
      lipVisits: visits,
      output: { grades, roads, roadMask, roadSurface, heights },
    };
  } finally {
    spy?.mock.restore();
  }
};

const verifyQueries = () => {
  const small = sparse(8, false);
  const large = sparse(16, false);
  assert.ok(large.gradeVisits > 0 && large.gradeVisits <= 2.1 * small.gradeVisits);
  assert.ok(large.lipVisits > 0 && large.lipVisits <= 2.1 * small.lipVisits);
  assert.deepEqual(small.output, sparse(8, true).output);
  const road = lane([
    [-10, 5, 0],
    [2, 5, 0],
    [10, 5, 0],
  ]);
  const [graded] = gradeBridgeApproaches(
    [road],
    [deck(0), deck(1, 7)],
    unconstrained(road),
    terrain(32),
  );
  assert.equal(graded!.points[1]![1], 6, 'first deck includes its end');
  const edge = [{ ...deck(0), position: [0, 6, 14.5] as const }];
  assert.equal(isInnerBridgeDeck(edge, 0, 16), true);
  assert.equal(isInnerBridgeDeck(edge, 0, 16.001), false);
  assert.equal(isInnerBridgeDeck(edge, 0.9, 16), false);
};

const environment = (size: number) => ({ ...terrain(size), chunkSize: 32, cellSize: 1, lakes: [] });
const crossing = (x: number, z = 0) => ({
  x,
  z,
  name: 'bridge_' + x + '_' + z,
  onRoad: 'road',
  width: 4,
  span: 6,
  profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
});

const verifyAxes = () => {
  const points: Pt2[] = [
    [-12, 0],
    [0, 0],
    [12, 0],
    [12, -12],
    [0, -12],
    [0, 0],
    [0, 12],
  ];
  const fine = densifyPts2d(points);
  const bridges = [crossing(-12), crossing(0), crossing(1, 1), crossing(0, 12)];
  const plans = prepareRoadBridgesAndBanks(
    bridges,
    'road',
    4,
    false,
    points,
    environment(64),
    testBridgeProfiles.forRoad(),
  );
  for (const { x, z, span, name } of bridges) {
    const distance = ([a, b]: Pt2) => Math.hypot(a - x, b - z);
    const best = fine.reduce(
      (prior, p, i) => (distance(p) < distance(fine[prior]!) ? i : prior),
      0,
    );
    assert.deepEqual(
      plans.find((p) => p.name === name)!.direction,
      bridgeAxisNear(fine, best, span),
    );
  }
};

const axisProbes = (n: number) => {
  const water = environment(n * 12);
  const bridges = Array.from({ length: n }, (_, i) => crossing(i * 12 - n * 6 + 6));
  const hypot = Math.hypot;
  let probes = 0;
  try {
    Math.hypot = (...args) => {
      probes++;
      return hypot(...args);
    };
    const plans = prepareRoadBridgesAndBanks(
      bridges,
      'road',
      4,
      false,
      [
        [-6 * n, 0],
        [6 * n, 0],
      ],
      water,
      testBridgeProfiles.forRoad(),
    );
    assert.equal(plans.length, n);
    for (const plan of plans) assert.deepEqual(plan.direction, [1, 0]);
  } finally {
    Math.hypot = hypot;
  }
  return probes;
};

const verifyOverlaps = (n: number) => {
  let reads = 0;
  const plan = (x: number, z: number): ResolvedBridgePlan => ({
    ...crossing(x, z),
    auto: true,
    direction: [1, 0],
    get at(): Pt2 {
      reads++;
      return [x, z];
    },
  });
  const plans = Array.from({ length: n }, (_, i) => plan(i * 32, 0));
  const footprints = plans.map((p) => ({
    ...p,
    direction: new Proxy(p.direction, {
      get(target, key, receiver) {
        reads++;
        return Reflect.get(target, key, receiver);
      },
    }),
  }));
  const covered = indexCoverage(footprints);
  const overlaps = indexPlanOverlaps(plans);
  reads = 0;
  for (const x of [3, 3.01])
    for (const z of [2, 2.01]) assert.equal(covered(x, z), x <= 3 && z <= 2);
  for (const x of [0, 7, 8, 9])
    for (const z of [0, 6, 7, 8]) {
      const candidate = plan(x, z);
      const expected = plans.findIndex((_, i) => Math.abs(i * 32 - x) < 8 && Math.abs(z) < 7);
      assert.equal(overlaps.first(candidate), expected);
    }
  assert.equal(overlaps.first({ ...plan(0, 0), direction: [0, 1] }), -1);
  plans[0] = plan(31, 0);
  overlaps.record(0);
  assert.equal(overlaps.first(plan(0, 0)), -1);
  assert.equal(overlaps.first(plan(32, 0)), 0, 'replacement keeps priority');
  return reads;
};

const verifyAutomatic = () => {
  const water = environment(256);
  const bridges = [crossing(-64), crossing(0), crossing(64)];
  for (let x = -96; x <= 96; x += 32) water.riverMask[128 * 257 + 128 + x] = 1;
  const plans = prepareRoadBridgesAndBanks(
    bridges,
    'road',
    4,
    true,
    [
      [-120, 0],
      [120, 0],
    ],
    water,
    testBridgeProfiles.forRoad(),
  );
  assert.deepEqual(
    plans.map((p) => [p.at, p.auto, p.span]),
    Array.from({ length: 7 }, (_, i) => [[-96 + i * 32, 0], i % 2 === 0, i % 2 ? 6 : 8]),
  );
};
export const verifyBridgeGrading = () => {
  verifyAxes();
  assert.ok(axisProbes(64) < 3 * axisProbes(32));
  assert.equal(verifyOverlaps(128), verifyOverlaps(16));
  verifyAutomatic();
  verifyPaint();
  verifyAnchors(false, 6.123);
  verifyAnchors(true, 6.123);
  verifyAnchors(false, 14);
  verifyQueries();
};
