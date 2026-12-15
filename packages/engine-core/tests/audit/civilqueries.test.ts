import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import { createCivilPathQueries } from '../../src/audit/world/civilAudit';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type {
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldProduct,
} from '../../src/compiler/world/contract';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import {
  getRoadTunnelFloorSampler,
  sampleRoadTunnelFloorAt,
} from '../../src/compiler/world/tunnelRoute';
import { createPlacementBlockerQuery, isPointWalkable } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

const segment = (x: number, z: number, y: number, branchId?: string): WorldCaveSegment => ({
  center: [x, y + 2, z],
  radius: 2,
  height: 4,
  floorY: y,
  ceilingY: y + 4,
  profile: 'bored_tunnel',
  ...(branchId ? { branchId } : {}),
});

const cave = (
  name: string,
  segments: readonly WorldCaveSegment[],
  radius = 2,
): WorldCompiledCave => ({
  name,
  segments,
  radius,
  profile: 'bored_tunnel',
  section: testBridgeProfiles.cave('test.ashfox', 'bored_tunnel').value,
  lighting: 'none',
  connectRoads: true,
  entrance: segments[0]!.center,
  exit: segments[segments.length - 1]!.center,
  direction: [1, 0],
  height: 4,
  portals: [],
  chambers: [],
  openings: [],
  walkableCells: 0,
});

const placement = (
  x: number,
  z: number,
  facingDeg: WorldCompiledPlacement['facingDeg'],
): WorldCompiledPlacement => ({
  settlement: 'owner',
  structure: 'house',
  alias: 'house',
  position: [x, 10, z],
  footprint: [4, 8],
  facingDeg,
  padElevation: 10,
  maxClearanceDelta: 0,
});

const settlement = (
  name: string,
  placements: readonly WorldCompiledPlacement[],
): WorldCompiledSettlement => ({
  name,
  at: [0, 16],
  radius: 16,
  safeZone: 0,
  padElevation: 10,
  placements,
});

const assertFootprintBoundaries = (): void => {
  // Rotated rectangles straddling positive, negative, and zero bin boundaries.
  const owners = ([0, 90, 180, 270] as const).map((facing, i) =>
    settlement(`town${i}`, [placement(i * 16 - 32, 16 - i * 16, facing)]),
  );
  const blocked = createPlacementBlockerQuery(owners, 0.25);
  const all = owners.flatMap((s) => s.placements);
  for (const owner of owners) {
    const [cx, , cz] = owner.placements[0]!.position;
    for (const dx of [-4, -3.75, -1.75, -1.74, 0, 1.74, 1.75, 1.76, 3.75, 4]) {
      for (const dz of [-4, -3.75, -1.75, 0, 1.75, 3.75, 3.76, 4]) {
        const x = cx + dx;
        const z = cz + dz;
        assert.equal(
          blocked(x, z),
          all.some((p) => isPointInPlacement(p, x, z, -0.25)),
        );
        for (const s of owners) {
          assert.equal(
            blocked(x, z, s),
            s.placements.some((p) => isPointInPlacement(p, x, z, -0.25)),
          );
        }
      }
    }
  }
  assert.equal(createPlacementBlockerQuery([], 0.25)(0, 0), false);
  assert.equal(blocked(15.75, -32), true);
  assert.equal(blocked(15.75, -32, owners[0]), false);
};

const assertTunnelBoundaries = (): void => {
  const main = cave('main', [
    segment(-21, 0, 99, 'branch'),
    segment(-20, 0, 10),
    segment(-16, 0, 12),
    segment(-12, 0, 14),
    segment(0, 0, 99, 'branch'),
    segment(12, 0, 16),
    segment(20, 0, 18),
    segment(21, 0, 99, 'branch'),
  ]);
  const ignored = [
    { ...main, connectRoads: false },
    { ...main, exit: undefined },
    cave('one-main', [segment(-1, 0, 99), segment(1, 0, 99, 'branch')]),
    cave('degenerate-start', [segment(-20, 0, 99), segment(-20, 0, 99), segment(20, 0, 99)]),
  ];
  const caves = [...ignored, main];
  const sample = getRoadTunnelFloorSampler(caves);
  assert.equal(getRoadTunnelFloorSampler(caves), sample);
  for (const [x, z, y] of [
    [-20, 0, null],
    [-19.999, 0, 10],
    [-18, 0, 10],
    [-17.999, 0, 12],
    [-16, 4.5, 12],
    [-16, -4.5, 12],
    [-16, 4.5001, null],
    [0, 0, null],
    [12, 0, 16],
    [19.999, 0, 18],
    [20, 0, null],
  ] as const) {
    assert.equal(sample(x, z), y, `tunnel sample ${x},${z}`);
    assert.equal(sampleRoadTunnelFloorAt(caves, x, z), y);
  }
  // First eligible cave wins even if the second cave is closer or in a narrower tier.
  const wide = cave('wide', [segment(-20, 20, 31), segment(0, 20, 32), segment(20, 20, 33)], 25);
  const narrow = cave('narrow', [segment(-20, 0, 41), segment(0, 0, 42), segment(20, 0, 43)]);
  assert.equal(getRoadTunnelFloorSampler([wide, narrow])(0, 0), 32);
  assert.equal(getRoadTunnelFloorSampler([narrow, wide])(0, 0), 42);
  const huge = { ...wide, radius: 1e100 };
  assert.equal(getRoadTunnelFloorSampler([huge])(0, -1000), 32);
  const diagonal = cave('diagonal', [segment(0, 0, 10), segment(4, 4, 12), segment(8, 8, 14)]);
  const sampleDiagonal = getRoadTunnelFloorSampler([diagonal]);
  assert.equal(sampleDiagonal(2, -2), null); // exactly on the entrance half-plane
  assert.equal(sampleDiagonal(2, -1.99), 10);
  assert.equal(sampleDiagonal(6, 10), null); // exactly on the exit half-plane
  assert.equal(sampleDiagonal(6, 9.99), 14);
  assert.equal(getRoadTunnelFloorSampler([])(0, 0), null);
};

const flatWorld = (size: 64 | 128): WorldProduct => {
  const source = parseWorldSource(
    `ashfox 1
world civil_queries {
  terrain { size = ${size}u; chunk_size = 32u; chunk_quads = 16; seed = 42; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 80; elevation = 10; climate = temperate; }
}`,
    'civil_queries.ashfox',
  );
  const product = compileWithStdLook(source);
  const hf = product.heightfield;
  return {
    ...product,
    heightfield: {
      ...hf,
      heights: new Float32Array(hf.heights.length).fill(10),
      waterLevel: new Float32Array(hf.heights.length).fill(-10),
      riverMask: new Float32Array(hf.heights.length),
    },
  };
};

const road = (name: string, z: number, xs: readonly number[] = [-24, 24]): WorldCompiledRoad => ({
  name,
  kind: 'road',
  width: 2,
  surface: 'stone',
  maxSlopeLimit: 0.45,
  actualMaxSlope: 0,
  points: xs.map((x) => [x, 10, z]),
});

const village = (
  s: WorldCompiledSettlement,
  route: WorldCompiledRoad,
): WorldCompiledSettlement => ({
  ...s,
  village: {
    plan: 'plaza_ring',
    center: 'none',
    dressing: 'low',
    plazaCenter: s.at,
    plazaRadius: 1,
    plazaElevation: 10,
    lanes: [{ id: route.name, width: 2, points: route.points }],
    plinths: [],
    props: [],
    exclusionMasks: [],
  },
});

const assertGateOutputs = (base: WorldProduct): void => {
  const owner = village(settlement('owner', [placement(0, 16, 90)]), road('owned', 16));
  const foreign = village(settlement('foreign', []), road('foreign', 16));
  const stairLane = village(settlement('stairs', []), road('steps', 0, [-8, 8]));
  const stairs: WorldCompiledSettlement = {
    ...stairLane,
    village: {
      ...stairLane.village!,
      staircases: [{ id: 'steps', start: [-1, 10, 0], end: [1, 22, 0], width: 2, stepCount: 12 }],
    },
  };
  let branchReads = 0;
  const segments = Array.from({ length: 41 }, (_, i): WorldCaveSegment => ({
    ...segment(i - 20, 0, i < 20 ? 10 : 22),
    get branchId() {
      branchReads += 1;
      return undefined;
    },
  }));
  const product: WorldProduct = {
    ...base,
    settlements: [owner, foreign, stairs],
    caves: [cave('tunnel', segments)],
    roads: [
      road('tunnel', 0, [-24, -8, 8, 24]),
      road('boundary', 17.75),
      road('outside', 17.7501),
      { ...road('ferry', 16), kind: 'route', routeKind: 'ferry' },
    ],
  };
  const report = evaluateWorldAudit(product);
  const civil = report.hardGates.find((g) => g.id === 'civil_1m_walkability')!;
  assert.equal(civil.passed, false);
  assert.deepEqual(civil.targets, [
    'road:tunnel:step_2',
    'road:tunnel:step_3',
    'road:boundary:collision_1',
    'owner:owned:collision_1',
  ]);
  const slope = report.hardGates.find((g) => g.id === 'road_slope')!;
  assert.equal(slope.passed, false);
  assert.deepEqual(slope.targets, ['tunnel']);
  assert.equal(report.metrics.maxRoadSlopeRatio, 0.75);
  assert.equal(branchReads, segments.length, 'both audit gates share a single main-spine compile');

  // Replacing the inventory must not reuse stale queries.
  const clear = evaluateWorldAudit({ ...product, caves: [], settlements: [foreign] });
  for (const id of ['civil_1m_walkability', 'road_slope']) {
    const gate = clear.hardGates.find((g) => g.id === id)!;
    assert.equal(gate.passed, true, gate.message);
    assert.deepEqual(gate.targets, []);
  }
};

const assertFortificationScope = (base: WorldProduct): void => {
  const s = village(settlement('fort', []), road('street', 0));
  const fort: WorldCompiledSettlement = {
    ...s,
    village: {
      ...s.village!,
      fortification: {
        perimeter: [],
        wallSegments: [],
        towers: [{ id: 'tower', pos: [0, 0], baseY: 10, topY: 15, radius: 3, kind: 'corner' }],
        gatehouses: [],
      },
    },
  };
  const product = { ...base, settlements: [fort] };
  assert.equal(createCivilPathQueries(product).hasFootprint(0, 0), false);
  assert.equal(isPointWalkable(product, 0, 0), false, 'nav still excludes fortification towers');
};

interface Visits {
  branches: number;
  centers: number;
  footprints: number;
}

const countedSegment = (counts: Visits, x: number, z: number): WorldCaveSegment => {
  const s = segment(x, z, 10);
  return {
    ...s,
    get branchId() {
      counts.branches += 1;
      return undefined;
    },
    get center() {
      counts.centers += 1;
      return s.center;
    },
  };
};

const countedPlacement = (counts: Visits, x: number, z: number): WorldCompiledPlacement => ({
  ...placement(x, z, 90),
  get facingDeg(): 90 {
    counts.footprints += 1;
    return 90;
  },
});

const queryVisits = (base: WorldProduct, remoteCount: number, pathLength: number): Visits => {
  const counts: Visits = { branches: 0, centers: 0, footprints: 0 };
  const local = Array.from({ length: 2001 }, (_, i) => countedSegment(counts, i - 1000, 0));
  const remote = Array.from({ length: remoteCount }, (_, i) =>
    countedSegment(counts, (i % 2001) - 1000, 512 + Math.floor(i / 2001) * 32),
  );
  const nearby = Array.from({ length: 63 }, (_, i) => countedPlacement(counts, i * 32 - 992, 8));
  const distant = remote.map((_, i) =>
    countedPlacement(counts, (i % 2001) - 1000, 512 + Math.floor(i / 2001) * 32),
  );
  const product = {
    ...base,
    caves: [cave('local', local), ...(remote.length ? [cave('remote', remote)] : [])],
    settlements: [settlement('near', nearby), settlement('far', distant)],
  };
  const queries = createCivilPathQueries(product);
  assert.equal(counts.branches, local.length + remote.length);
  counts.branches = counts.centers = counts.footprints = 0;
  for (let i = 0; i < pathLength; i += 1) {
    const x = -900 + i;
    assert.equal(queries.sampleTunnel(x, 0), 10);
    assert.equal(queries.hasFootprint(x, 0), false);
  }
  assert.equal(counts.branches, 0, 'no per-sample trunk filtering');
  return counts;
};

const assertLocalScaling = (base: WorldProduct): void => {
  for (const length of [200, 1800]) {
    const small = queryVisits(base, 0, length);
    const large = queryVisits(base, 14_383, length); // exactly 16,384 cave samples globally
    assert.deepEqual(large, small, 'increasing remote inventory cannot increase local visits');
    assert.ok(small.centers > 0 && small.centers <= length * 64, 'bounded local spine visits');
    assert.ok(
      small.footprints > 0 && small.footprints <= length * 2,
      'bounded local footprint visits',
    );
  }
};

assertFootprintBoundaries();
assertTunnelBoundaries();
const smallWorld = flatWorld(64);
assertGateOutputs(smallWorld);
assertGateOutputs(flatWorld(128));
assertFortificationScope(smallWorld);
assertLocalScaling(smallWorld);
