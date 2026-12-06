import assert from 'node:assert/strict';
import { round2 } from '@ashfox/internal-contracts';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { compileWorld } from '../../src/compiler/world';
import { gradeRoutedPolyline, routePath2d } from '../../src/compiler/world/astar';
import { bridgeDeckHeightAt, isPointOnBridgeDeck } from '../../src/compiler/world/bridgeDeck';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { detectRoadCrossings } from '../../src/compiler/world/crossings';
import { encodeChunkNavBin } from '../../src/compiler/world/navGraph';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import {
  isPointInOpenWater,
  navSurfaceY,
  worldGridIndex,
} from '../../src/compiler/world/walkability';
import type { GreedyMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { emitExplicitBridgeGeometry } from '../../src/export/targets/gltf/world/worldFeatures';
import { parseWorldSource } from '../../src/project/world';
import { findWorldPath } from '../support/navpath';

const strait = (bridge: string): WorldProduct =>
  compileWorld(
    parseWorldSource(
      `ashfox 1
world strait_nav {
  terrain { size = 64u; chunk_size = 32u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region west_shore { landform = continent; at = (-30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  region east_shore { landform = continent; at = (30, 0); radius = 20; elevation = 10; climate = temperate; blend = 4; }
  road strait_road { from = (-24, 0); to = (24, 0); width = 4; max_slope = 0.5; surface = stone; }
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
    bridges: [],
    lockedPads: new Uint8Array(n * n),
    gridSize: n,
    size: 32,
    cellSize: 1,
  };
  const routed = gradeRoutedPolyline(routePath2d(routeOpts), routeOpts);
  const closest = Math.min(...routed.points.map((p) => Math.hypot(p[0], p[2])));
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

  const emit = (ox: number, oz: number, span: number): GreedyMeshBuffers => {
    const buf: GreedyMeshBuffers = { positions: [], normals: [], uvs: [], colors: [], indices: [] };
    emitExplicitBridgeGeometry(b, buf, ox, oz, span);
    return buf;
  };
  const whole = emit(-32, -32, 64);
  const west = emit(-32, -16, 32);
  const east = emit(0, -16, 32);
  assert.ok(west.positions.length > 0 && east.positions.length > 0, 'deck straddles chunks');
  assert.equal(west.positions.length + east.positions.length, whole.positions.length);
  const ys = whole.positions.filter((_, i) => i % 3 === 1);
  assert.equal(Math.min(...ys), Math.min(...b.deckEnds), 'deck mesh meets the lower bank');
  for (let i = 0; i < whole.positions.length; i += 3) {
    const [x, y, z] = [whole.positions[i]!, whole.positions[i + 1]!, whole.positions[i + 2]!];
    assert.ok(Math.abs(y - bridgeDeckHeightAt(b, x, z)) < 1e-6, 'deck mesh follows the profile');
  }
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

testUnbridgedCrossingIsGatedAndSplit();
testStandingWaterBeatsRoadMask();
testOneDeckHeightAuthority();
testNavNodesAreGroundedAndValidated();
console.log('world nav tests ok');
