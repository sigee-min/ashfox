import { testBridgeProfiles } from '../support/look';
type RoutedEntry = Parameters<typeof gradeSingleRoutedEntry>[1];
import { indexRoadBridges, indexBridgeReach } from '../../src/compiler/world/roadBridges';
import { verifyRoadRouting } from './roadrouting';
import { verifyRoadScratch, measureGrading } from './roadscratch';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { round2 } from '@ashfox/internal-contracts';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { createRoadRouter } from '../../src/compiler/world/astar';
import { bridgeDeckHeightAt, isPointOnBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import type {
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldProduct,
} from '../../src/compiler/world/contract';
import { detectRoadCrossings } from '../../src/compiler/world/crossings';
import { compileNavGraph, encodeChunkNavBin } from '../../src/compiler/world/navGraph';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import {
  type RoadCompileCtx,
  type gradeSingleRoutedEntry,
} from '../../src/compiler/world/roadGradePass';
import {
  isPointInOpenWater,
  isWalkableLink,
  navSurfaceY,
  worldGridIndex,
} from '../../src/compiler/world/walkability';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { WORLD_GRID_MAX_SAMPLES } from '../../src/project/world/limits';
import { findWorldPath } from '../support/navpath';
import { compileTestWorld } from '../support/world';

const strait = (bridge: string, endpoints = 'from = (-24, 0); to = (24, 0)'): WorldProduct =>
  compileTestWorld(
    parseWorldSource(
      `ashfox 1
world strait_nav {
  terrain { size = 64u; chunk_size = 32u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region west_shore { landform = continent; at = (-30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  region east_shore { landform = continent; at = (30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  road strait_road { ${endpoints}; width = 4; max_slope = 0.5; surface = stone; }
  ${bridge}
  landmark shore_cairn { kind = monolith; at = (-26, 6); elevation = 4; }
  landmark drowned_bell { kind = monolith; at = (0, 24); elevation = 4; }
  zone tide_flats { bounds = ((-4, 20), (4, 28)); danger = 1; }
}`,
      'strait_nav.ashfox',
    ),
  );

const UNBRIDGED = strait('');
const BRIDGED = strait(
  'bridge strait_span { on = strait_road; at = (-3.2, 8.5); span = 30; width = 8; style = arch; }',
);

// Parent 7cfbaa17f, including every kit column and the four emitted navigation tiles.
const checkParent = (world: WorldProduct, expected: string) => {
  const hash = createHash('sha256')
    .update(JSON.stringify(world.roads))
    .update(world.landUse.cells)
    .update(JSON.stringify(world.bridges.map((b) => b.kit)));
  for (const z of [-32, 0])
    for (const x of [-32, 0]) hash.update(encodeChunkNavBin(world, x, z).bytes);
  assert.equal(hash.digest('hex'), expected);
};
checkParent(UNBRIDGED, '975aab5461c9767404a69a150a426284760028b7e0ab40ec06533f08751e8019');
checkParent(BRIDGED, 'c0cf7a87baf38fa6440d0873f98eaafce67996577916caee610dee9beebc0fb7');
checkParent(
  strait(
    'bridge ford { on = strait_road; at = (1, -4); span = 25; width = 5; style = arch; }',
    'from = (-25, -9); to = (25, 6)',
  ),
  '3e18c1eca86a6692d93d6914d928758255e99fb0584e6691fbbed4aed2ab937d',
);

const gate = (prod: WorldProduct, id: string) =>
  evaluateWorldAudit(prod).hardGates.find((g) => g.id === id)!;

const assertNoEdgeOverOpenWater = (prod: WorldProduct): void => {
  const byId = new Map(prod.navGraph.nodes.map((n) => [n.id, n]));
  for (const e of prod.navGraph.edges) {
    if (e.kind === 'cave') continue;
    const a = byId.get(e.from)!.position;
    const b = byId.get(e.to)!.position;
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const [x, z] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      assert.equal(isPointInOpenWater(prod, x, z), false, `${e.kind} edge ${e.from}->${e.to}`);
    }
  }
};

// #R4-15: an unbridged road/water crossing fails the audit and breaks the road nav chain.
const testUnbridgedCrossingIsGatedAndSplit = (): void => {
  assert.equal(UNBRIDGED.crossings.length, 1);
  assert.equal(UNBRIDGED.crossings[0]!.bridged, false);
  assert.equal(UNBRIDGED.crossings[0]!.riverId, 'sea');
  const crossing = gate(UNBRIDGED, 'road_crossing');
  assert.equal(crossing.passed, false);
  assert.deepEqual(crossing.targets, ['strait_road_crossing_1']);
  assertNoEdgeOverOpenWater(UNBRIDGED);
  assert.equal(findWorldPath(UNBRIDGED.navGraph, [-24, 0], [24, 0]).found, false);

  assert.equal(BRIDGED.crossings.length, 1);
  assert.equal(BRIDGED.crossings[0]!.bridged, true);
  assert.equal(gate(BRIDGED, 'road_crossing').passed, true);
  assertNoEdgeOverOpenWater(BRIDGED);
  const path = findWorldPath(BRIDGED.navGraph, [-24, 0], [24, 0]);
  assert.equal(path.found, true);
};

// #R4-16: standing water (lake/sea) is seen by routing, crossings, and nav.bin before the road mask.
const testStandingWaterBeatsRoadMask = (): void => {
  const n = 33;
  const lakeLevel = new Float32Array(n * n).fill(-1e6);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      if (Math.hypot(x - 16, z - 16) <= 6) lakeLevel[z * n + x] = 0.6;
    }
  }
  const routeOpts = {
    name: 'lake_road',
    blocked: () => false,
    repelled: () => false,
    kind: 'road' as const,
    waypoints: [[-12, 0] as const, [12, 0] as const],
    width: 3,
    maxSlope: 0.3,
    gradeTerrain: true,
    seaLevel: -10,
    heights: new Float32Array(n * n),
    roadMask: new Float32Array(n * n),
    roadSurface: new Uint8Array(n * n),
    surfaceIndex: 0,
    riverMask: new Float32Array(n * n),
    waterLevel: lakeLevel,
    bridgeReach: indexBridgeReach([]),
    lockedPads: new Uint8Array(n * n),
    gridSize: n,
    size: 32,
    cellSize: 1,
  };
  verifyRoadScratch(routeOpts);
  const routed = createRoadRouter(n)(routeOpts);
  assert.ok(routed);
  const closest = Math.min(...routed.pts2d.map(([x, z]) => Math.hypot(x, z)));
  assert.ok(closest >= 4, `road must route around the 6 m lake, came within ${closest} m`);

  const hf = BRIDGED.heightfield;
  const dryRoad = BRIDGED.roads[0]!.points[1]!;
  const idx = worldGridIndex(hf, dryRoad[0], dryRoad[2]);
  assert.ok(hf.roadMask[idx]! > 0.9, 'probe cell must be graded road');
  const flooded = new Float32Array(hf.waterLevel);
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const cell = idx + dz * hf.gridSize + dx;
      flooded[cell] = hf.heights[cell]! + 1;
    }
  }
  const floodedProd: WorldProduct = { ...BRIDGED, heightfield: { ...hf, waterLevel: flooded } };
  const navBit = (prod: WorldProduct): number => {
    const ox = Math.floor((dryRoad[0] + 32) / 32) * 32 - 32;
    const oz = Math.floor((dryRoad[2] + 32) / 32) * 32 - 32;
    const nav = encodeChunkNavBin(prod, ox, oz);
    const step = 32 / nav.navRes;
    const bit =
      Math.floor((dryRoad[2] - oz) / step) * nav.navRes + Math.floor((dryRoad[0] - ox) / step);
    return (nav.bytes[bit >> 3]! >> (bit & 7)) & 1;
  };
  assert.equal(navBit(BRIDGED), 1, 'dry road is walkable');
  assert.equal(navBit(floodedProd), 0, 'submerged road must not be walkable');

  const crossings = detectRoadCrossings(BRIDGED.roads, [], {
    ...hf,
    waterLevel: flooded,
    rivers: [],
    lakes: [
      {
        id: 'lake_1',
        center: [dryRoad[0], dryRoad[2]],
        radius: 1,
        waterLevel: flooded[idx]!,
        cellCount: 1,
      },
    ],
  });
  assert.ok(crossings.some((c) => c.riverId === 'lake_1' && !c.bridged));
};

// #R4-17: deck mesh, deck nav node, and road polyline share one deck height profile.
const testOneDeckHeightAuthority = (): void => {
  const b = BRIDGED.bridges[0]!;
  const hf = BRIDGED.heightfield;
  for (const [k, sign] of [
    [0, -1],
    [1, 1],
  ] as const) {
    const x = b.position[0] + sign * b.direction[0] * b.span * 0.5;
    const z = b.position[2] + sign * b.direction[1] * b.span * 0.5;
    const bank = sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, x, z);
    assert.equal(b.deckEnds[k], bank, 'deck end must sit on the bank voxel surface');
    assert.ok(Math.abs(bridgeDeckHeightAt(b, x, z) - bank) < 1e-9);
  }
  assert.equal(bridgeDeckHeightAt(b, b.position[0], b.position[2]), b.position[1]);
  const node = BRIDGED.navGraph.nodes.find((n) => n.id === 'bridge:strait_span')!;
  assert.equal(node.position[1], b.position[1]);
  let onDeck = 0;
  for (const p of BRIDGED.roads[0]!.points) {
    if (!isPointOnBridgeDeck(b, p[0], p[2])) continue;
    onDeck += 1;
    assert.equal(p[1], round2(bridgeDeckHeightAt(b, p[0], p[2])), 'road point on deck');
  }
  assert.ok(onDeck > 10);
  for (const n of BRIDGED.navGraph.nodes) {
    if (n.kind === 'cave') continue;
    assert.ok(Math.abs(n.position[1] - navSurfaceY(BRIDGED, n.position[0], n.position[2])) < 0.05);
  }
  const deckIdx = worldGridIndex(hf, b.position[0], b.position[2]);
  assert.equal(hf.roadMask[deckIdx], 0, 'deck cells are excluded from the terrain road mask');

  const whole = buildVoxelRegionMesh(BRIDGED, -32, -32, 64, 1);
  assert.ok(whole.terrain.positions.length > 0, 'pure-voxel bridge chunk emits geometry');
  assert.ok(
    (b.kit ?? []).some((stamp) => stamp.structure.startsWith('bridge_arch.')),
    'bridge spans stamp bridge_arch kit slices for the Z^3 volume',
  );
};

// #R4-18: nav nodes are grounded and validated; drowned landmarks and spawnless zones are reported.
const testNavNodesAreGroundedAndValidated = (): void => {
  for (const prod of [UNBRIDGED, BRIDGED]) {
    const ids = new Set(prod.navGraph.nodes.map((n) => n.id));
    assert.equal(ids.has('landmark:shore_cairn'), true);
    assert.equal(ids.has('landmark:drowned_bell'), false);
    assert.equal(ids.has('zone:tide_flats'), false);
    for (const n of prod.navGraph.nodes) {
      if (n.kind === 'cave') continue;
      assert.equal(isPointInOpenWater(prod, n.position[0], n.position[2]), false, n.id);
    }
    const grounding = gate(prod, 'nav_grounding');
    assert.equal(grounding.passed, false);
    assert.deepEqual(grounding.targets, ['landmark:drowned_bell', 'zone:tide_flats']);
  }
};

const testSequentialGradingScratch = (): void => {
  const gridSize = WORLD_GRID_MAX_SAMPLES;
  const count = gridSize ** 2;
  const file = 'grade_scratch.ashfox';
  const roadCount = 24;
  const source = parseWorldSource(
    `ashfox 1
world grade_scratch {
  terrain { size = 1024u; chunk_size = 64u; chunk_quads = 64; sea_level = 0; seed = 1; }
  region land { landform = continent; at = (0, 0); radius = 500; elevation = 20; climate = temperate; blend = 10; }
  ${Array.from(
    { length: roadCount },
    (_, i) =>
      `road road_${i} { from = (-8, 0); to = (8, 0); width = ${3 + (i % 3)}; max_slope = 0.5; surface = cobble; }`,
  ).join('\n')}
  route ferry_probe { kind = ferry; from = (-8, 0); to = (8, 0); width = 3; max_slope = 0.5; surface = dirt; }
}`,
    file,
  );

  const makeContext = (): RoadCompileCtx => ({
    source,
    profiles: testBridgeProfiles,
    bridges: indexRoadBridges(source, gridSize, testBridgeProfiles, 'test.ashfox'),
    regions: new Map(),
    settlements: new Map(),
    buildings: new Uint8Array(count),
    tightBuildings: new Uint8Array(count),
    heights: Float32Array.from(
      { length: count },
      (_, i) => 16 + (i % gridSize) / 64 + (Math.floor(i / gridSize) % 17) / 16,
    ),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    water: { riverMask: new Float32Array(count), waterLevel: new Float32Array(count).fill(-1e6) },
    lockedPads: new Uint8Array(count),
    gridSize,
    cellSize: 1,
    file,
    caveTunnels: [],
  });

  const routedEntry = (item: RoutedEntry['item'], i: number): RoutedEntry => {
    const pts2d = Array.from({ length: 17 }, (_, step): readonly [number, number] => {
      const x = i % 2 ? 8 - step : step - 8;
      const z = (i % 3) * 32 + (i % 4) + x * ((i % 5) - 2) * 0.25;
      return [x, z];
    });
    return {
      item,
      blocked: () => false,
      repelled: () => false,
      theme: undefined,
      waypoints: [pts2d[0]!, pts2d.at(-1)!],
      pts2d,
    };
  };

  const ferry = routedEntry(source.routes[0]!, 4);

  const ctx = makeContext();
  const entries = [...source.roads.map(routedEntry), ferry];
  const { allocations, roads } = measureGrading(ctx, entries);
  const hash = createHash('sha256').update(JSON.stringify(roads));
  for (const buffer of [ctx.heights, ctx.roadMask, ctx.roadSurface]) {
    hash.update(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
  }
  assert.equal(
    hash.digest('hex'),
    '02b704929952a2a4edc95b1395cc48748f62a883798a436836f061c7495856a4',
    'matches sequential grading on the pre-change code',
  );
  assert.equal(allocations, 5, 'one set of grading buffers for all routes at the grid limit');

  assert.equal(measureGrading(makeContext(), [ferry]).allocations, 0, 'ferries need no scratch');
};

const makeRetryBarrierHeightfield = (): WorldHeightfield => {
  const gridSize = 129;
  const count = gridSize * gridSize;
  const heights = new Float32Array(count).fill(10);
  const normals = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) normals[i * 3 + 1] = 1;
  const waterLevel = new Float32Array(count).fill(-1e6);
  for (let gz = 0; gz < gridSize; gz += 1) {
    const z = gz - 64;
    for (let gx = 0; gx < gridSize; gx += 1) {
      const x = gx - 64;
      const inNorthSouthWall = x >= 4 && x <= 10 && Math.abs(z) >= 1;
      const inEastPuddle = x >= 16 && x <= 20 && z >= 8 && z <= 12;
      const inSouthMoat = z <= -4 && !(x >= 16 && x <= 20 && z >= -22 && z <= -18);
      if (inNorthSouthWall || inEastPuddle || inSouthMoat) waterLevel[gz * gridSize + gx] = 20;
    }
  }
  return {
    size: 128,
    chunkSize: 64,
    chunksPerAxis: 2,
    chunkQuads: 64,
    gridSize,
    cellSize: 1,
    seaLevel: 0,
    oceanFloor: -12,
    heightMin: 10,
    heightMax: 10,
    heights,
    normals,
    temperature: new Float32Array(count).fill(0.5),
    moisture: new Float32Array(count).fill(0.5),
    climates: new Uint8Array(count),
    biomeProfiles: testBridgeProfiles.biomes,
    roadBindings: testBridgeProfiles.roadBindings,
    climateProfiles: testBridgeProfiles.climates,
    primaryClimate: testBridgeProfiles.primary,
    biomes: new Uint8Array(count),
    splatmap: new Uint8Array(count * 4),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    riverMask: new Float32Array(count),
    waterLevel,
    cavePortalMask: new Uint8Array(count),
    skylight: new Float32Array(count).fill(1),
  };
};

const makeRetryHamletSettlement = (): WorldCompiledSettlement => ({
  name: 'retry_hamlet',
  at: [0, 0],
  radius: 40,
  safeZone: 40,
  padElevation: 10,
  placements: [
    {
      settlement: 'retry_hamlet',
      structure: 'mill',
      alias: 'mill',
      position: [18, 10, 26],
      facingDeg: 0,
      footprint: [4, 4],
      padElevation: 10,
      maxClearanceDelta: 0,
      doorThreshold: [18, 20],
    },
    {
      settlement: 'retry_hamlet',
      structure: 'mill',
      alias: 'isolated',
      position: [18, 10, -26],
      facingDeg: 0,
      footprint: [4, 4],
      padElevation: 10,
      maxClearanceDelta: 0,
      doorThreshold: [18, -20],
    },
  ],
  village: {
    plan: 'plaza_ring',
    center: 'none',
    dressing: 'low',
    plazaCenter: [0, 0],
    plazaRadius: 6,
    plazaElevation: 10,
    lanes: [
      { id: 's_west', width: 3, points: [[-6, 10, 0]] },
      { id: 's_east', width: 3, points: [[18, 10, 0]] },
      {
        id: 'lane_mill',
        targetAlias: 'mill',
        width: 3,
        points: [
          [-6, 10, 10],
          [24, 10, 10],
          [18, 10, 20],
        ],
      },
      {
        id: 'lane_isolated',
        targetAlias: 'isolated',
        width: 3,
        points: [
          [-6, 10, 10],
          [18, 10, -20],
        ],
      },
    ],
    plinths: [],
    props: [],
    exclusionMasks: [],
  },
});

const testFailedEntranceChainRetryIsAtomic = (): void => {
  const hf = makeRetryBarrierHeightfield();
  const settlement = makeRetryHamletSettlement();
  const nav = compileNavGraph(hf, [settlement], [], [], [], [], []);
  const ids = nav.nodes.map((n) => n.id);
  assert.equal(
    new Set(ids).size,
    ids.length,
    'retried entrance chains must never duplicate node IDs',
  );
  assert.equal(
    ids.some((id) => id.startsWith('lane:retry_hamlet:mill:') && !id.includes(':r2:')),
    false,
    'failed primary entrance chain must leave no partial nodes',
  );
  assert.equal(
    ids.some((id) => id.startsWith('lane:retry_hamlet:isolated:')),
    false,
    'exhausted entrance retries must leave no partial nodes',
  );
  const byId = new Map(nav.nodes.map((n) => [n.id, n]));
  const retryNode = byId.get('lane:retry_hamlet:mill:r2:0');
  assert.ok(retryNode, 'winning retry anchor should emit its intermediate lane node');
  assert.deepEqual(retryNode.position, [24, 10, 10]);
  assert.equal(
    nav.edges.some(
      (e) =>
        (e.from === 'street:retry_hamlet:s_west:0' || e.to === 'street:retry_hamlet:s_west:0') &&
        (e.from.startsWith('lane:') || e.to.startsWith('lane:')),
    ),
    false,
    'failed west anchor attempts must leave no partial edges',
  );
  assert.equal(
    nav.edges.some((e) => e.from.includes('isolated') || e.to.includes('isolated')),
    false,
    'unreachable entrance must leave no partial edges',
  );
  const walkCtx = { heightfield: hf, settlements: [settlement], bridges: [] };
  for (const edge of nav.edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    assert.ok(a && b, `edge ${edge.from} -> ${edge.to} must reference existing nodes`);
    assert.equal(
      isWalkableLink(walkCtx, a.position[0], a.position[2], b.position[0], b.position[2]),
      true,
      `edge ${edge.from} -> ${edge.to} must stay walkable`,
    );
  }
  assert.equal(findWorldPath(nav, [0, 0], [18, 20]).found, true);
};

testUnbridgedCrossingIsGatedAndSplit();
verifyRoadRouting(makeRetryBarrierHeightfield(), makeRetryHamletSettlement());
testStandingWaterBeatsRoadMask();
testOneDeckHeightAuthority();
testNavNodesAreGroundedAndValidated();
testSequentialGradingScratch();
testFailedEntranceChainRetryIsAtomic();
console.log('world nav tests ok');
