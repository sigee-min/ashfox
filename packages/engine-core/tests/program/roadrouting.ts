import assert from 'node:assert/strict';
import { createRoadRouter } from '../../src/compiler/world/astar';
import { compileRoadNetwork, routeBlocker } from '../../src/compiler/world/layout';
import {
  gradeSingleRoutedEntry,
  type RoadCompileCtx,
} from '../../src/compiler/world/roadGradePass';
import { clampPolylineSlopes } from '../../src/compiler/world/roadSlope';
import { smoothLegToSpline } from '../../src/compiler/world/roadSpline';
import {
  ROAD_SURFACES,
  URBAN_ROAD_SURFACE_CODES,
  createSurfaceLookup,
  roadSurfaceAt,
  surfaceIndexOf,
  resolveRoadSlopeTile,
} from '../../src/compiler/world/roadSurface';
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
 road crossing { from = (-24, 0); to = (24, 0); width = 3; max_slope = 0.5; surface = stone; }
}`,
  file,
);
const item = source.roads[0]!;
const n = 65,
  count = n * n;
const at = (x: number, z: number) => (z + 32) * n + x + 32;
const context = (): RoadCompileCtx => ({
  source,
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

const verifyExemptions = () => {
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
        kind: 'road' as const,
        blocked,
        repelled: () => false,
        isModern: false,
        regime: undefined,
        grade: true,
        width: item.width,
        pts2d,
        waypoints: pts2d,
      };
    });
    for (const entry of entries) {
      const owner = entry.pts2d === paths[0];
      assert.equal(entry.blocked(center), !owner);
      ctx.heights[center] = 12;
      gradeSingleRoutedEntry(ctx, entry, []);
      if (!owner) assert.equal(ctx.heights[center], 12);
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
    bridges: [],
  } as const;
  for (const middle of [at(1, 0), at(1, 1)]) {
    const blocked = (i: number) => i === middle;
    const solid = (x: number, z: number) => blocked(at(Math.round(x), Math.round(z)));
    assert.equal(smoothLegToSpline(opts.waypoints, 1, 3, solid, solid, 64), null);
    const detour = route({ ...opts, blocked });
    assert.ok(detour && detour.length > 2);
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
  for (const [id, name] of WORLD_ROAD_SURFACES.entries()) {
    assert.equal(surfaceIndexOf(name), id);
    assert.equal(roadSurfaceAt(id).name, name);
  }
  for (const [i, [name, id]] of Object.entries(URBAN_ROAD_SURFACE_CODES).entries()) {
    assert.equal(id, i + 7);
    assert.equal(roadSurfaceAt(id).name, name);
  }
  const extra = { ...ROAD_SURFACES.sand, id: 20 };
  const lookup = createSurfaceLookup({ ...ROAD_SURFACES, clay: extra });
  assert.equal(lookup(20).slope.profile, 'trail');
  assert.equal(lookup(20).section.coreTile, 'beach_sand');
  assert.equal(lookup(7).section.coreTile, 'asphalt_lane_dashed');
  assert.equal(resolveRoadSlopeTile(7, 1), 'asphalt_road');
  assert.throws(
    () => createSurfaceLookup({ ...ROAD_SURFACES, clay: { ...extra, id: 7 } }),
    RangeError,
  );
  assert.throws(() => roadSurfaceAt(255), RangeError);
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
export const verifyRoadRouting = () => {
  verifyExemptions();
  verifyObstacles();
  verifyClamp();
  verifySurfaces();
  verifyShortcuts();
};
