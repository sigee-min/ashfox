import { surfaceWorld } from '../support/worldsurfaces';
import { testBridgeProfiles as profiles } from '../support/look';
import { verifyRoadGuards } from './roadguards';
import { indexRoadBridges, indexBridgeReach } from '../../src/compiler/world/roadBridges';
import { findWorldPath } from '../support/navpath';
import { THROUGH_WORLD } from '../support/subworld';
import { compileTestWorld } from '../support/world';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { compileNavGraph } from '../../src/compiler/world/navGraph';
import type { WorldHeightfield, WorldCompiledSettlement } from '../../src/compiler/world/contract';
import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import assert from 'node:assert/strict';
import { createRoadRouter } from '../../src/compiler/world/astar';
import { compileRoadNetwork } from '../../src/compiler/world/layout';
import {
  routeBlocker,
  gradeSingleRoutedEntry,
  type RoadCompileCtx,
} from '../../src/compiler/world/roadGradePass';
import { clampPolylineSlopes } from '../../src/compiler/world/roadSlope';
import { smoothLegToSpline } from '../../src/compiler/world/roadSpline';
import {
  ROAD_SURFACES,
  URBAN_ROAD_SURFACE_CODES,
  roadSurfaceAt,
  surfaceIndexOf,
  resolveRoadSlopeTile,
} from '../../src/compiler/world/roadSurface';
import { createSurfaceLookup } from '../../src/compiler/world/surfaceLookup';
import {
  tryPickTunnelShortcut,
  type TunnelShortcutEdge,
} from '../../src/compiler/world/tunnelRoute';
import { parseWorldSource } from '../../src/project/world';
import { WorldInputError, WORLD_ROAD_SURFACES } from '../../src/project/world/contract';
const file = 'roads.ashfox';
const source = parseWorldSource(
  `ashfox 1
world roads {
 terrain { size = 64u; chunk_size = 32u; sea_level = 0; seed = 3; }
 region land { landform = continent; at = (0, 0); radius = 30; elevation = 10; climate = temperate; blend = 4; }
 road crossing { from = (-24, 0); to = (24, 0); width = 3; max_slope = 0.5; surface = clay; }
}`,
  file,
);
const item = source.roads[0]!;
const n = 65,
  count = n * n;
const at = (x: number, z: number) => (z + 32) * n + x + 32;
const context = (): RoadCompileCtx => ({
  source,
  profiles,
  bridges: indexRoadBridges(source, n, profiles, 'test.ashfox'),
  regions: new Map(),
  settlements: new Map(),
  buildings: new Uint8Array(count),
  tightBuildings: new Uint8Array(count),
  heights: new Float32Array(count).fill(10),
  roadMask: new Float32Array(count),
  roadSurface: new Uint8Array(count),
  water: { riverMask: new Float32Array(count), waterLevel: new Float32Array(count).fill(-1e6) },
  lockedPads: new Uint8Array(count),
  gridSize: n,
  cellSize: 1,
  file,
  caveTunnels: [],
});
const verifyExemptions = (height: number) => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const ctx = context();
    const center = at(0, 0);
    ctx.buildings[center] = 1;
    const original = ctx.buildings.slice();
    const paths = [
      [
        [0, 0],
        [8, 0],
      ],
      [
        [-8, 1],
        [8, 1],
      ],
    ] as const;
    const entries = order.map((i) => {
      const pts2d = paths[i]!;
      const blocked = routeBlocker(ctx, item, pts2d);
      return {
        item,
        blocked,
        repelled: () => false,
        theme: undefined,
        pts2d,
        waypoints: pts2d,
      };
    });
    for (const entry of entries) {
      const owner = entry.pts2d === paths[0];
      assert.equal(entry.blocked(center), !owner);
      ctx.heights[center] = height;
      ctx.roadMask[center] = 0.25;
      ctx.roadSurface[center] = 7;
      gradeSingleRoutedEntry(ctx, entry, [], new Map());
      if (!owner) {
        assert.equal(ctx.heights[center], height);
        assert.equal(ctx.roadMask[center], 0.25);
        assert.equal(ctx.roadSurface[center], 7);
      } else assert.equal(ctx.roadSurface[center], 20);
    }
    assert.deepEqual(ctx.buildings, original);
  }
};
const verifyObstacles = () => {
  const ctx = context();
  const wall = {
    name: 'town',
    at: [0, 0],
    radius: 32,
    safeZone: 1,
    padElevation: 10,
    placements: [
      {
        alias: 'wall',
        settlement: 'town',
        structure: 'wall',
        position: [0, 10, 0],
        facingDeg: 0,
        footprint: [2, 64],
        padElevation: 10,
        maxClearanceDelta: 0,
      },
    ],
  } as const;
  assert.throws(
    () =>
      compileRoadNetwork(
        source,
        [wall],
        ctx.lockedPads,
        ctx.heights,
        ctx.roadMask,
        ctx.roadSurface,
        ctx.water,
        n,
        1,
        file,
        profiles,
      ),
    (e) =>
      e instanceof WorldInputError &&
      e.detail.code === 'world.layout' &&
      e.detail.expected.includes(item.name) &&
      e.detail.span === item.span,
  );
  assert.ok(ctx.roadMask.every((v) => v === 0));
  const route = createRoadRouter(n);
  const opts = {
    ...ctx,
    ...ctx.water,
    kind: 'road',
    name: item.name,
    waypoints: [
      [0, 0],
      [2, 1],
    ],
    width: 3,
    maxSlope: 0.5,
    gradeTerrain: true,
    seaLevel: 0,
    size: 64,
    surfaceIndex: 2,
    repelled: () => false,
    bridgeReach: indexBridgeReach([]),
  } as const;
  const endpoints = [
    [1.8, 0],
    [4, 4],
  ] as const;
  for (const waypoints of [endpoints, [...endpoints].reverse()]) {
    const path = route({
      ...opts,
      cellSize: 4,
      size: 256,
      waypoints,
      blocked: (i) => i === at(1, 0),
    });
    assert.ok(path);
    assert.deepEqual(path.pts2d[0], waypoints[0]);
    assert.deepEqual(path.pts2d.at(-1), waypoints[1]);
    assert.ok(
      path.pts2d.some(([x, z]) => Math.abs(x) < 2 && z > 2),
      'detour through (0,4)',
    );
  }
  for (const middle of [at(1, 0), at(1, 1)]) {
    const blocked = (i: number) => i === middle;
    const solid = (x: number, z: number) => blocked(at(Math.round(x), Math.round(z)));
    assert.equal(smoothLegToSpline(opts.waypoints, 1, 3, solid, solid, 64), null);
    const detour = route({ ...opts, blocked });
    assert.ok(detour && detour.pts2d.length > 2);
    assert.equal(route({ ...opts, blocked: (i) => i % n === 33 }), null);
  }
};
const verifyClamp = () => {
  const pts: [number, number, number][] = [
    [0, 0, 0],
    [1, 9, 0],
    [2, 0, 0],
    [3, -9, 0],
    [4, 4, 0],
  ];
  clampPolylineSlopes(pts, 0.25, [false, false, true, false, false]);
  assert.deepEqual(
    pts.map((p) => p[1]),
    [0, 0.25, 0, 4 - 2 * 1.001, 4],
  );
};
const verifySurfaces = () => {
  const ids = {
    cobble: 0,
    dirt: 1,
    stone: 2,
    gravel: 3,
    sand: 4,
    asphalt: 5,
    concrete: 6,
    clay: 20,
  };
  for (const name of WORLD_ROAD_SURFACES) {
    const id = ids[name];
    assert.equal(surfaceIndexOf(name), id);
    assert.equal(roadSurfaceAt(id).name, name);
  }
  for (const [i, [name, id]] of Object.entries(URBAN_ROAD_SURFACE_CODES).entries()) {
    assert.equal(id, i + 7);
    assert.equal(roadSurfaceAt(id).name, name);
  }
  verifyBoundRoads();
  const ctx = context();
  const { roads } = compileRoadNetwork(
    source,
    [],
    ctx.lockedPads,
    ctx.heights,
    ctx.roadMask,
    ctx.roadSurface,
    ctx.water,
    n,
    1,
    file,
    profiles,
  );
  assert.equal(roads[0]!.surface, 'clay');
  const center = at(0, 0);
  const id = ctx.roadSurface[center]!;
  assert.equal(id, 20);
  assert.equal(roadSurfaceAt(id).slope.profile, 'trail');
  assert.deepEqual(roadSurfaceAt(id).mapColor, [178, 105, 78]);
  const road = resolveTerrainOrRoadCell(
    profiles.roadBindings,
    profiles.biomes[0]!,
    ctx.roadMask[center]!,
    id,
  );
  assert.equal(road.tile, 'terracotta');
  assert.equal(resolveRoadSlopeTile(profiles.roadBindings, id, 1), 'terracotta');
  assert.equal(resolveRoadSlopeTile(profiles.roadBindings, id, 0.45), 'dirt');
  assert.equal(
    resolveTerrainOrRoadCell(profiles.roadBindings, profiles.biomes[0]!, 1, 7).tile,
    'asphalt_lane_dashed',
  );
  assert.deepEqual(roadSurfaceAt(7).mapColor, [68, 72, 78]);
  assert.equal(resolveRoadSlopeTile(profiles.roadBindings, 7, 1), 'asphalt_road');
  assert.throws(
    () => createSurfaceLookup({ ...ROAD_SURFACES, clay: { ...ROAD_SURFACES.clay, id: 7 } }),
    RangeError,
  );
  assert.throws(() => roadSurfaceAt(255), RangeError);
};

const verifyBoundRoads = () => {
  const west = surfaceWorld('west').profiles;
  const east = surfaceWorld('east', (s) =>
    s.replaceAll('shore = beach_sand;', 'shore = temperate_grass;'),
  ).profiles;
  for (const [world, suffix] of [
    [west, 'west'],
    [east, 'east'],
    [west, 'west'],
  ] as const) {
    const { roadBindings: bindings, biomes } = world;
    const section = (id: number, mask: number) =>
      resolveTerrainOrRoadCell(bindings, biomes[0]!, mask, id);
    for (const [id, mask, tile] of [
      [0, 0.36, 'arch_' + suffix],
      [0, 0.52, 'cobble_road'],
      [2, 1, 'arch_' + suffix],
      [2, 0.45, 'arch_' + suffix],
      [4, 0.6, 'sand_' + suffix],
      [4, 0.59, 'dirt_path'],
    ] as const) {
      assert.deepEqual(section(id, mask), { tile, slot: tile, isRoad: true });
      assert.equal(resolveRoadSlopeTile(bindings, id, mask), tile);
    }
    assert.equal(bindings[roadSurfaceAt(2).slope.tunnelTile], 'arch_' + suffix);
    assert.equal(bindings[roadSurfaceAt(4).slope.tunnelTile], 'dirt_path');
    assert.equal(section(14, 1).topRot90, true);
    assert.equal(resolveRoadSlopeTile(bindings, 14, 1), 'asphalt_road');
  }
};
type Point = readonly [number, number];
const start: Point = [-12, 0],
  goal: Point = [12, 0];
const edge: TunnelShortcutEdge = {
  name: 'fast',
  p0: [-10, 0],
  p1: [10, 0],
  lengthM: 20,
  spine2d: [
    [-10, 0],
    [10, 0],
  ],
  spine3d: [],
  portalRadius: 2,
};
const verifyShortcuts = () => {
  const flat = context().heights;
  for (const [a, b] of [
    [start, goal],
    [goal, start],
  ] as const) {
    let calls = 0;
    const direct = (p: Point, q: Point): [number, number][] => {
      calls++;
      return [[...p], [...q]];
    };
    const dominated = Array.from({ length: 40 }, (_, i) => ({
      ...edge,
      lengthM: 24 + i,
      get spine2d(): never {
        throw Error('read losing spine');
      },
    }));
    const tie = { ...edge, spine2d: [edge.p0, [0, 1] as const, edge.p1] };
    const pick = tryPickTunnelShortcut(
      a,
      b,
      [a, b],
      [edge, ...dominated, tie],
      direct,
      flat,
      n,
      64,
      0.3,
    );
    assert.deepEqual(pick?.spine, a === start ? edge.spine2d : [...edge.spine2d].reverse());
    assert.equal(calls, 4, 'winner and tied candidate only');
    assert.equal(
      tryPickTunnelShortcut(a, b, [a, b], [edge], () => null, flat, n, 64, 0.3),
      null,
    );
    calls = 0;
    assert.equal(
      tryPickTunnelShortcut(
        a,
        b,
        [a, b],
        [edge],
        (p, q) => [...direct(p, q).slice(0, 1), [0, 18], [...q]],
        flat,
        n,
        64,
        0.3,
      ),
      null,
    );
    assert.equal(calls, 1, 'expensive entrance rules out the exit search');
  }
};
const roadSpec = {
  name: 'bend',
  kind: 'road',
  surface: item.surface,
  width: 3,
  maxSlopeLimit: 0.5,
  actualMaxSlope: 0,
} as const;
const verifyNavDetour = (hf: WorldHeightfield) => {
  hf.waterLevel.fill(-1e6);
  const road = {
    ...roadSpec,
    points: [
      [-10, 10, 0.49],
      [0, 10, 0.51],
      [10, 10, 0.49],
    ],
  } as const;
  const obstacle = {
    name: 'town',
    at: [0, 24],
    radius: 32,
    safeZone: 1,
    padElevation: 10,
    placements: [
      {
        alias: 'post',
        settlement: 'town',
        structure: 'post',
        position: [0, 10, 0],
        facingDeg: 0,
        footprint: [1, 1],
        padElevation: 10,
        maxClearanceDelta: 0,
      },
    ],
  } as const;
  const graph = compileNavGraph(hf, [obstacle], [road], [], [], [], []);
  assert.deepEqual(
    graph.edges.filter((e) => e.kind === 'road').map((e) => [e.from, e.to]),
    [
      ['road:bend:0', 'road:bend:1'],
      ['road:bend:1', 'road:bend:2'],
    ],
  );
  const nodes = new Map(graph.nodes.map((node) => [node.id, node.position]));
  for (const edge of graph.edges) {
    const [ax, , az] = nodes.get(edge.from)!;
    const [bx, , bz] = nodes.get(edge.to)!;
    for (let i = 0; i <= 1000; i++) {
      const x = ax + ((bx - ax) * i) / 1000,
        z = az + ((bz - az) * i) / 1000;
      assert.ok(Math.abs(x) > 0.5 || Math.abs(z) > 0.5, edge.from + ' to ' + edge.to);
    }
  }
};
const verifyTunnelNavigation = () => {
  const world = compileTestWorld(parseWorldSource(THROUGH_WORLD, 'sub_corridor.ashfox'));
  const road = world.roads[0]!;
  const { heightfield, settlements, bridges, caves, civilBlocks } = world;
  const reverse = { ...road, points: [...road.points].reverse() };
  const reversedGraph = compileNavGraph(
    heightfield,
    settlements,
    [reverse],
    bridges,
    caves,
    [],
    [],
    civilBlocks,
  );
  for (const graph of [world.navGraph, reversedGraph]) {
    const junctions = graph.nodes.filter((n) => n.kind === 'junction');
    for (const x of [-22, 22]) {
      assert.ok(
        junctions.some((n) => n.position[0] === x && n.position[1] === 12 && n.position[2] === 0),
      );
    }
    assert.ok(
      junctions.every((n) => Math.abs(n.position[0]) >= 22),
      'no surface junctions above the bore',
    );
    const path = findWorldPath(graph, [-28, 0], [28, 0]);
    assert.ok(
      path.found && path.nodeIds.some((id) => id.startsWith('cave:')),
      'road approaches connect via the cave',
    );
  }
};
const verifyEntryLinks = (hf: WorldHeightfield, base: WorldCompiledSettlement) => {
  const gate = [-7, 10, 0] as const;
  const road = {
    ...roadSpec,
    name: 'arrival',
    points: [gate, [-18, 10, 0]] as const,
  };
  const wall = {
    id: 'wall',
    start: [-3, -2],
    end: [-3, 2],
    thickness: 1,
    baseY: 10,
    topY: 14,
  } as const;
  const settlement: WorldCompiledSettlement = {
    ...base,
    placements: [],
    gates: [{ id: 'gate', roadName: road.name, position: gate, outwardDir: [-1, 0], width: 3 }],
    village: {
      ...base.village!,
      lanes: [],
      fortification: { perimeter: [], towers: [], gatehouses: [], wallSegments: [wall] },
    },
  };
  const arrival = 'road:arrival:0';
  const blocked = compileNavGraph(hf, [settlement], [road], [], [], [], []);
  assert.ok(blocked.nodes.some((n) => n.id === arrival));
  assert.ok(!blocked.edges.some((e) => e.to === arrival));
  const alternative = {
    ...settlement,
    village: {
      ...settlement.village!,
      lanes: [{ id: 'north', width: 3, points: [[0, 10, 10] as const] }],
    },
  };
  const reachable = compileNavGraph(hf, [alternative], [road], [], [], [], []);
  assert.ok(
    reachable.edges.some(
      (e) => e.kind === 'road' && e.to === arrival && e.from === 'street:retry_hamlet:north:0',
    ),
  );
  const flooded = { ...hf, waterLevel: hf.waterLevel.slice() };
  flooded.waterLevel[worldGridIndex(hf, -3, 0)] = 20;
  const dryTown = { ...settlement, village: { ...base.village!, lanes: [] } };
  const ferry = {
    ...road,
    name: 'boat',
    kind: 'route' as const,
    routeKind: 'ferry' as const,
    points: [gate, [-3, 20, 0], [0, 10, 0]] as const,
  };
  const water = compileNavGraph(flooded, [dryTown], [road, ferry], [], [], [], []);
  assert.ok(!water.edges.some((e) => e.to === arrival));
  for (const i of [0, 1])
    assert.ok(
      water.edges.some((e) => e.from === `road:boat:${i}` && e.to === `road:boat:${i + 1}`),
    );
};
export const verifyRoadRouting = (hf: WorldHeightfield, settlement: WorldCompiledSettlement) => {
  verifyEntryLinks(hf, settlement);
  verifyTunnelNavigation();
  verifyNavDetour(hf);
  verifyRoadGuards(context);
  verifyExemptions(10);
  verifyExemptions(12);
  verifyObstacles();
  verifyClamp();
  verifySurfaces();
  verifyShortcuts();
};
