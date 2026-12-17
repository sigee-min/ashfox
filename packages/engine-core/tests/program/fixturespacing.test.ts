import { testThemes, testBridgeProfiles } from '../support/look';
import { testGrowth, testFixtures, testKits } from '../support/fixtures';
import { yardLandUse } from '../support/dressing';
import { PlacementResolver } from '../../src/compiler/world/placement';
import assert from 'node:assert/strict';
import type {
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldVillageProp,
} from '../../src/compiler/world/contract';
import {
  firstStreetTreeObstacleViolation,
  streetObstacleShape,
  indexPoiObstacles,
} from '../../src/compiler/world/village/streetTreeObstacles';

import {
  createDressingClearance,
  treeCrownBlocked,
  dressingRoads,
} from '../../src/compiler/world/village/clearance';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from '../../src/compiler/world/village/contract';
import { crowdsFixture } from '../../src/compiler/world/village/fixtureSpacing';

import { placeProp, placeTree, type DressingCtx } from '../../src/compiler/world/village/propSite';
import { surfaceIndexOf, URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadSurface';
import { markStreetTreeGrateCell } from '../../src/compiler/world/village/streetTreeSite';
import { dressGates, lightJunctions } from '../../src/compiler/world/dressing/streetDress';
import { assertVillageTree } from '../../src/compiler/world/village/treeUse';

import { resolveColumnSurface } from '../../src/export/targets/gltf/world/columnSurface';

import { district, transitGrid } from '../support/district';

/** #542 fixture-spacing table, as the issue specifies it (signal to signal is 2 m). */
const LAMP_TO_LAMP_M = 4.5;
const LAMP_TO_SIGNAL_M = 3;
/** Reference arterial streetlights per 100 m of arterial lane on `main` before #542. */
const MAIN_ARTERIAL_LAMPS_PER_100M = 1.389;

const SIZE = 96;
const CELL_SIZE = 0.5;
const GRID_SIZE = SIZE / CELL_SIZE + 1;
const GROUND_Y = 20;

const makeEnv = (): VillageTerrainEnv => {
  const n = GRID_SIZE * GRID_SIZE;
  return {
    chunkSize: 32,
    heights: new Float32Array(n).fill(GROUND_Y),
    baseHeights: new Float32Array(n).fill(GROUND_Y),
    riverMask: new Float32Array(n),
    waterLevel: new Float32Array(n).fill(-10),
    lockedPads: new Uint8Array(n),
    roadMask: new Float32Array(n),
    roadSurface: new Uint8Array(n).fill(URBAN_ROAD_SURFACE_CODES.sidewalkPaver),
    gridSize: GRID_SIZE,
    size: SIZE,
    cellSize: CELL_SIZE,
    seaLevel: 0,
  };
};

const EDGE: StreetEdge = {
  id: 'e1',
  fromId: 'n1',
  toId: 'n2',
  rank: 'secondary',
  width: 4,
  points: [
    [-12, 0],
    [12, 0],
  ],
  surface: 0,
  isStepped: false,
};

const makeVillage = (streetGraph: Partial<PlannedVillage['streetGraph']>): PlannedVillage => ({
  name: 'spacing_probe',
  at: [0, 0],
  radius: 40,
  safeZone: 40,
  theme: testThemes.modern_urban,
  plan: 'grid',
  center: 'none',
  dressing: 'high',
  tier: 'town',
  fortified: false,
  palette: 'concrete_glass',
  infill: false,
  plazaCenter: [0, -30],
  plazaRadius: 4,
  plazaElevation: GROUND_Y,
  mainAxisDeg: 0,
  streetGraph: {
    nodes: [],
    edges: [],
    perimeter: [],
    gates: [],
    vistaAxisDeg: 0,
    waterEdgePoints: [],
    ...streetGraph,
  },
  parcels: [],
  entries: [],
  retainingWalls: [],
  quays: [],
  farmPlots: [],
  authoredRadius: 40,
  placement: { infillCandidates: 0, vacantLots: [] },
  anchors: [],
  blendWidth: 4,
  gradeWidth: 4,
  span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
});

const makeCtx = (streetGraph: Partial<PlannedVillage['streetGraph']> = {}): DressingCtx => {
  const village = makeVillage(streetGraph);
  const env = { ...makeEnv(), growth: testGrowth, kits: testKits };
  return {
    village,
    env,
    lanes: [],
    roads: [],
    landUse: yardLandUse(env),
    ...createDressingClearance(
      village,
      [],
      dressingRoads(env, []),
      [],
      [],
      testFixtures,
      testGrowth,
    ),
    resolver: new PlacementResolver(env),
    masks: [],
    tally: new Map(),
    trees: {
      growth: testGrowth,
      available: ['urban_street_tree'],
      shrubs: false,
      file: 'spacing_probe.ashfox',
    },
  };
};

const testIndexedCrowns = (): void => {
  const street = 'urban_street_tree',
    court = 'orchard_tree';
  const at: Xz = [13.5, -0.5];
  for (const [dx, dz] of [
    [4, 2],
    [4, 3],
    [5, 1],
    [3, 3],
    [4, 0],
    [6, 0],
  ] as const) {
    const other: Xz = [at[0] + dx, at[1] + dz];
    for (const [a, b] of [
      [street, court],
      [court, street],
      [street, street],
      [court, court],
    ] as const) {
      const prop = {
        kind: 'tree',
        id: 'prior',
        asset: a,
        position: [at[0], 0, at[1]] as const,
        facingDeg: 0,
        scale: 1,
      };
      const shape = streetObstacleShape(prop, testFixtures, testGrowth)!;
      const expected =
        a === court && b === court
          ? Math.hypot(dx, dz) < 6
          : firstStreetTreeObstacleViolation(
              [other],
              { ...prop, asset: a === court || b === court ? court : street },
              testFixtures,
              testGrowth,
            ) !== null;
      for (const reserved of [false, true]) {
        const { clearance } = createDressingClearance(
          { entries: [], retainingWalls: [] },
          [],
          () => [],
          [],
          reserved ? [shape] : [],
          testFixtures,
          testGrowth,
        );
        if (!reserved) clearance.recordMount(prop);
        assert.equal(
          treeCrownBlocked(clearance, other, b, 0.3),
          expected,
          `${a} ${b} ${dx} ${dz} ${reserved}`,
        );
      }
    }
  }
};
testIndexedCrowns();

{
  const tree = { asset: 'urban_street_tree', position: [0, 0, 0] as const };
  const lamp = { asset: 'modern_streetlight', position: tree.position, scale: 64 };
  const at: Xz = [0.5, 0.5];
  const query = indexPoiObstacles([tree, lamp, tree], testFixtures, testGrowth);
  assert.equal(query(at, 0), 'lamp head');
  assert.equal(query(at, 2), 'neighbouring tree crown');
  assert.equal(
    indexPoiObstacles([tree, tree], testFixtures, testGrowth)(at, 0),
    'neighbouring tree crown',
  );
}

// The crown gate now owns every tree site (not just the arterial's pose filter).
const testTreeClearance = (): void => {
  const ctx = makeCtx();
  const lamp = { at: [2.9, 0.5] as const, facingDeg: 0 };
  assert.ok(placeProp(ctx, { id: 'lamp', asset: 'modern_streetlight' }, [lamp]));
  const request = { id: 'tree', asset: 'urban_street_tree' } as const;
  assert.deepEqual(
    placeTree(ctx, request, [
      [0.05, 0.5],
      [-0.4, 0.5],
    ]),
    [-0.5, 0.5],
    'the raw pose clears the lamp but snaps into its head; the clear fallback is planted',
  );
  const reversed = makeCtx();
  assert.ok(placeTree(reversed, request, [[0.05, 0.5]]));
  assert.equal(
    placeProp(reversed, { id: 'lamp', asset: 'modern_streetlight' }, [lamp]),
    null,
    'a later lamp also clears the already planted crown',
  );
  assert.throws(
    () =>
      assertVillageTree(ctx.village, { ...ctx.trees, available: ['english_oak'] }, 'english_oak'),
    /forest tree in settlement/,
  );
};
testTreeClearance();

const envAsHeightfield = (env: VillageTerrainEnv): WorldHeightfield => {
  const n = env.gridSize * env.gridSize;
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) normals[i * 3 + 1] = 1;
  return {
    size: env.size,
    chunkSize: 32,
    chunksPerAxis: 3,
    chunkQuads: 64,
    gridSize: env.gridSize,
    cellSize: env.cellSize,
    seaLevel: env.seaLevel,
    oceanFloor: -10,
    heightMin: 0,
    heightMax: GROUND_Y + 4,
    heights: env.heights,
    normals,
    temperature: new Float32Array(n),
    moisture: new Float32Array(n),
    climates: new Uint8Array(n),
    biomeProfiles: testBridgeProfiles.biomes,
    roadBindings: testBridgeProfiles.roadBindings,
    climateProfiles: testBridgeProfiles.climates,
    primaryClimate: testBridgeProfiles.primary,
    biomes: new Uint8Array(n).fill(
      testBridgeProfiles.climates[testBridgeProfiles.primary]!.fallback,
    ),
    splatmap: new Uint8Array(n * 4),
    roadMask: env.roadMask,
    roadSurface: env.roadSurface,
    riverMask: env.riverMask,
    waterLevel: env.waterLevel,
    cavePortalMask: new Uint8Array(n),
    skylight: new Float32Array(n).fill(1),
  };
};

const testStreetTreeGrateStamping = (): void => {
  const ctx = makeCtx();
  const hf = envAsHeightfield(ctx.env);
  const paver = URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  for (const [id, at, surface, mask, expectedMask] of [
    ['yard_tree', [6.5, 6.5], 0, 0, 0.82],
    ['paver_edge_tree', [-6.5, 6.5], paver, 0.39, 0.82],
    ['paved_tree', [6.5, -6.5], paver, 0.94, 0.94],
  ] as const) {
    const [wx, wz] = at;
    const idx = gridCellIndex(ctx.env, wx, wz);
    ctx.env.roadSurface[idx] = surface;
    ctx.env.roadMask[idx] = mask;
    const block = { wx, wz, y: GROUND_Y, seed: 1 };

    assert.notEqual(resolveColumnSurface(hf, idx, block).tile, 'tree_grate', id);
    assert.deepEqual(placeTree(ctx, { id, asset: 'urban_street_tree' }, [at]), at);
    assert.equal(ctx.env.roadSurface[idx], URBAN_ROAD_SURFACE_CODES.treeGrate, id);
    const resolved = resolveColumnSurface(hf, idx, block);
    assert.equal(resolved.tile, 'tree_grate', id);
    assert.equal(resolved.isRoad, true, id);
    assert.equal(ctx.env.roadMask[idx], Math.fround(expectedMask), id);
  }
};
testStreetTreeGrateStamping();

const testStreetTreeGrateKeepsRoadway = (): void => {
  const env = { ...makeEnv(), growth: testGrowth, kits: testKits };
  const at: Xz = [12.5, 6.5];
  const idx = gridCellIndex(env, ...at);
  for (const [surface, mask] of [
    [surfaceIndexOf('asphalt'), 0.89],
    [URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed, 0.5],
  ] as const) {
    env.roadSurface[idx] = surface;
    env.roadMask[idx] = mask;
    markStreetTreeGrateCell(env, at);
    assert.equal(env.roadSurface[idx], surface);
    assert.equal(env.roadMask[idx], Math.fround(mask));
  }
};
testStreetTreeGrateKeepsRoadway();

const stand = (ctx: DressingCtx, id: string, asset: string, at: Xz): boolean =>
  placeProp(ctx, { id, asset, optional: true }, [{ at, facingDeg: 0 }]) !== null;

const xz = (p: WorldVillageProp): Xz => [p.position[0], p.position[2]];
const gap = (a: Xz, b: Xz): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const propById = (ctx: DressingCtx, id: string) => ctx.props.find((p) => p.id === id);

const testPlacementGateTable = (): void => {
  const ctx = makeCtx();
  assert.ok(stand(ctx, 'signal_a', 'traffic_signal', [0, 0]));
  assert.ok(!stand(ctx, 'lamp_near_signal', 'modern_streetlight', [2.4, 0]), 'lamp 2.4 m off');
  assert.ok(stand(ctx, 'lamp_a', 'modern_streetlight', [3.2, 0]), 'lamp 3.2 m off a signal');
  assert.ok(!stand(ctx, 'lamp_doubled', 'village_lantern', [7.2, 0]), 'lantern 4.0 m off a lamp');
  assert.ok(stand(ctx, 'lamp_b', 'village_lantern', [8.1, 0]), 'lantern five cells off a lamp');
  assert.ok(!stand(ctx, 'signal_near', 'traffic_signal', [0, -1.4]), 'signal one cell off');
  assert.ok(stand(ctx, 'signal_b', 'traffic_signal', [0, -2.2]), 'signal 2.2 m off a signal');
  assert.ok(stand(ctx, 'bench', 'modern_bench', [-1.6, 0]), 'other props ignore the table');
};

/** The corner case: a signal stands where the junction ring would put its first lamp. */
const testJunctionLampPose = (): void => {
  const free = makeCtx({ edges: [EDGE] });
  lightJunctions(free);
  const first = propById(free, 'lantern_street_1');
  assert.ok(first, 'an unlit junction gets a lamp');
  const signalAt: Xz = [xz(first)[0], xz(first)[1] + 2];
  for (const [asset, minM] of [
    ['traffic_signal', LAMP_TO_SIGNAL_M],
    ['modern_streetlight', LAMP_TO_LAMP_M],
  ] as const) {
    const ctx = makeCtx({ edges: [EDGE] });
    assert.ok(stand(ctx, 'existing', asset, signalAt));
    lightJunctions(ctx);
    const lamps = ctx.props.filter((p) => p.id.startsWith('lantern_street_'));
    for (const lamp of lamps) {
      assert.ok(gap(xz(lamp), signalAt) >= minM, `${lamp.id} keeps ${minM} m off a ${asset}`);
      assert.notDeepEqual(xz(lamp), xz(first), `${lamp.id} leaves the crowded junction pose`);
    }
  }
};

const testGateLampSpacing = (): void => {
  const gates = [
    { id: 'g1', roadName: 'r', pos: [0, 12] as Xz, y: 20, dir: [0, 1] as Xz, roadWidth: 4 },
  ];
  const free = makeCtx({ gates });
  dressGates(free);
  const first = propById(free, 'lantern_gate_1');
  assert.ok(first, 'a high-dressing gate gets a lamp');
  const lampAt: Xz = [xz(first)[0], xz(first)[1] + 2.5];
  const ctx = makeCtx({ gates });
  assert.ok(stand(ctx, 'existing_lamp', 'modern_streetlight', lampAt));
  dressGates(ctx);
  const gateLamp = propById(ctx, 'lantern_gate_1');
  if (gateLamp) assert.ok(gap(xz(gateLamp), lampAt) >= LAMP_TO_LAMP_M, 'gate lamp keeps spacing');
  assert.notDeepEqual(gateLamp && xz(gateLamp), xz(first), 'the crowded gate pose is rejected');
};

/** Re-indexes a settlement's pole fixtures and checks every pair against the table. */
const assertTableHolds = (world: string, s: WorldCompiledSettlement): number => {
  const { clearance } = createDressingClearance(
    { entries: [], retainingWalls: [] },
    [],
    () => [],
    [],
    [],
    testFixtures,
    testGrowth,
  );
  let fixtures = 0;
  for (const prop of s.village?.props ?? []) {
    if (crowdsFixture(clearance, prop.asset, xz(prop))) {
      assert.fail(`${world}:${s.name}:${prop.id} crowds another pole fixture`);
    }
    clearance.recordGround({ position: prop.position, facingDeg: 0, footprint: [0.1, 0.1] }, prop);
    if (prop.asset === 'traffic_signal' || prop.emitsLight) fixtures += 1;
  }
  return fixtures;
};

const laneLength = (points: readonly (readonly number[])[]): number =>
  points.reduce(
    (sum, p, i) =>
      i === 0 ? 0 : sum + Math.hypot(p[0]! - points[i - 1]![0]!, p[2]! - points[i - 1]![2]!),
    0,
  );

const testDistricts = (): void => {
  for (const { id: world, settlements } of [transitGrid(72), district(), district('crossroads')]) {
    const fixtures = settlements.reduce((n, s) => n + assertTableHolds(world, s), 0);
    assert.ok(fixtures > 0, `${world} carries pole fixtures`);
    if (world !== 'transit') continue;
    const metro = settlements.find((s) => s.name === 'station')!;
    const arterial = metro.village!.lanes.filter(
      (l) => l.targetAlias === undefined && (l.rank === 'avenue' || l.rank === 'ring'),
    );
    const lengthM = arterial.reduce((sum, l) => sum + laneLength(l.points), 0);
    const lamps = metro.village!.props.filter((p) =>
      p.id.startsWith('arterial_modern_streetlight_'),
    ).length;
    const per100 = (lamps * 100) / lengthM;
    assert.ok(
      Math.abs(per100 - MAIN_ARTERIAL_LAMPS_PER_100M) <= MAIN_ARTERIAL_LAMPS_PER_100M * 0.1,
      `metro arterial lamps per 100 m stay within 10% of main (${per100.toFixed(3)})`,
    );
  }
};

testPlacementGateTable();
testJunctionLampPose();
testGateLampSpacing();
testDistricts();
console.log('fixturespacing: one pole-fixture spacing table holds at every placement');
