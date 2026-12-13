import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type {
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldRiver,
  WorldSubterraneanSocket,
} from '../../src/compiler/world/contract';
import {
  attachRoadSurfacesToCaves,
  detectCenoteWaterfalls,
  enforceCaveOverburden,
  indexCaveOpenings,
} from '../../src/compiler/world/subExtras';
import { WorldReachTieredBins, WorldSpatialBins } from '../../src/compiler/world/spatialBins';
import { compileSubterraneanCaves } from '../../src/compiler/world/subterranean';
import { reserveCaveRaster } from '../../src/compiler/world/subRaster';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { WORLD_CAVE_MAX_SAMPLES, WORLD_MAX_CUT_CELLS } from '../../src/project/world/limits';

const file = 'assets/worlds/spatial.ashfox';
const parse = (body: string, size = 128) =>
  parseWorldSource(
    `ashfox 1
world spatial {
 terrain { size = ${size}u; chunk_size = 64u; chunk_quads = 64; }
 cave mine { ${body} }
}`,
    file,
  );
const source = parse(`entrance = (0,0,0); path = (1,0,0); radius = 2;
branch spur { from = (0,0,0); exit = (2,0,0); }
chamber hall { at = (0,0,0); skylight = 2; }`);
const spec = source.caves[0]!;
const branch = spec.branches[0]!;
const grid = () => new Float32Array(129 ** 2).fill(20);
const settlement = (sockets: readonly WorldSubterraneanSocket[]): WorldCompiledSettlement => ({
  name: 'town',
  at: [0, 0],
  radius: 10,
  safeZone: 0,
  padElevation: 0,
  placements: [
    {
      structure: 'house',
      alias: 'door',
      settlement: 'town',
      position: [0, 0, 0],
      facingDeg: 0,
      footprint: [2, 2],
      padElevation: 0,
      maxClearanceDelta: 0,
      subterraneanSockets: sockets,
    },
  ],
});
const socket = (id: string, x: number): WorldSubterraneanSocket => ({
  id,
  placementAlias: 'door',
  position: [x, 8, 0],
  outwardDir: [1, 0],
});
const cave = {
  ...compileSubterraneanCaves(source, grid(), 129, 128, 1).caves[0]!,
  connectRoads: true,
};

const testDocks = () => {
  const mixed = parse(`entrance = (-55,0,0); path = (4,0,0); exit = (55,0); radius = 2;
 branch spur { from = (0,0,0); exit = (0,0); }
 chamber dark { at = (0,0,0); }
 chamber shaft { at = (63.25,0,63.5); skylight = 1.75; }`);
  const sockets = [
    socket('first', -61),
    socket('closer', -54),
    socket('end', 61),
    socket('miss', 6.01),
  ];
  const plan = reserveCaveRaster(mixed.caves, sockets, 129, 128, 1)[0]!;
  const coords = mock.method(Math, 'hypot');
  const lookups = mock.method(WorldSpatialBins.prototype, 'findFirst');
  const run = () => {
    try {
      return compileSubterraneanCaves(mixed, grid(), 129, 128, 1, [settlement(sockets)]);
    } finally {
      coords.mock.restore();
      lookups.mock.restore();
    }
  };
  const { caves, cavePortalMask } = run();
  assert.equal(lookups.mock.callCount(), 3);
  const c = caves[0]!;
  assert.deepEqual(
    c.portals.map((p) => [p.position, p.dockedSocketId]),
    [
      [[-61, 0, 0], 'door.first'],
      [[61, 8, 0], 'door.end'],
      [[0, 19.5, 0], undefined],
    ],
  );
  assert.deepEqual(
    c.openings.map((o) => o.kind),
    ['portal', 'portal', 'skylight', 'portal'],
  );
  assert.deepEqual(plan.portals[0]!.bounds, { minX: 0, maxX: 8, minZ: 59, maxZ: 69 });
  assert.deepEqual(plan.shafts, [
    { index: 1, bounds: { minX: 125, maxX: 128, minZ: 126, maxZ: 128 } },
  ]);
  const visits: number[][] = [];
  const expected = new Uint8Array(129 ** 2);
  plan.portals.forEach(({ bounds }, i) => {
    const p = c.portals[i]!;
    for (let z = bounds.minZ; z <= bounds.maxZ; z++)
      for (let x = bounds.minX; x <= bounds.maxX; x++) {
        const dx = x - 64 - p.position[0],
          dz = z - 64 - p.position[2];
        if (dx * p.outwardDir[0] + dz * p.outwardDir[1] < -1.1) continue;
        visits.push([dx, dz]);
        if (Math.hypot(dx, dz) <= p.radius + 0.6) expected[z * 129 + x] = 1;
      }
  });
  for (const { bounds } of plan.shafts) {
    for (let z = bounds.minZ; z <= bounds.maxZ; z++)
      for (let x = bounds.minX; x <= bounds.maxX; x++) {
        visits.push([x - 127.25, z - 127.5]);
        if (Math.hypot(x - 127.25, z - 127.5) <= 1.75) expected[z * 129 + x] = 2;
      }
  }
  // Carving issues one uninterrupted distance pass in footprint order.
  const calls = coords.mock.calls.map((call) => call.arguments);
  const end = calls.findIndex(([x, z]) => x === 0.75 && z === 0.5) + 1;
  assert.deepEqual(calls.slice(end - visits.length, end), visits);
  assert.deepEqual(cavePortalMask, expected);
};

const testRemoteSockets = (n: number, reject: boolean) => {
  let reads = 0;
  const sockets = Array.from({ length: n }, (_, i) => ({
    ...socket(String(i), 0),
    get position() {
      reads++;
      return [300 + i, 0, 0] as const;
    },
  }));
  const branches = Array.from({ length: n }, (_, i) => ({ ...branch, id: String(i) }));
  const action = () =>
    compileSubterraneanCaves(
      {
        ...source,
        caves: [
          {
            ...spec,
            branches,
            path: reject
              ? Array.from({ length: WORLD_CAVE_MAX_SAMPLES }, () => spec.path[0]!)
              : spec.path,
          },
        ],
      },
      grid(),
      129,
      128,
      1,
      [settlement(sockets)],
    );
  if (reject) assert.throws(action, WorldInputError);
  else assert.equal(action().caves[0]!.portals.length, n + 1);
  assert.ok(reads <= 2 * n);
};

const testPaths = () => {
  const blocked = new Proxy(
    Array.from({ length: WORLD_CAVE_MAX_SAMPLES }, () => spec.path[0]!),
    {
      get(target, key) {
        assert.equal(key, 'length');
        return target.length;
      },
    },
  );
  const heights = new Proxy(grid(), {
    get() {
      throw Error('unexpected terrain read');
    },
  });
  for (const c of [
    { ...spec, path: blocked },
    { ...spec, branches: [{ ...branch, fromHasY: false, path: blocked }] },
  ]) {
    assert.throws(
      () => compileSubterraneanCaves({ ...source, caves: [c] }, heights, 129, 128, 1),
      WorldInputError,
    );
  }
  const path = Array.from({ length: WORLD_CAVE_MAX_SAMPLES - 1 }, () => spec.path[0]!);
  const exact = compileSubterraneanCaves(
    { ...source, caves: [{ ...spec, path, branches: [] }] },
    grid(),
    129,
    128,
    1,
  );
  assert.equal(exact.caves[0]!.segments.length, WORLD_CAVE_MAX_SAMPLES);
  assert.equal(exact.caves[0]!.segments.at(-1)!.floorY, 0);
};

const testOpenings = () => {
  const openings = Array.from({ length: 1024 }, () => ({
    kind: 'skylight' as const,
    position: [0, 0, 0] as const,
    radius: 2,
  }));
  const near = indexCaveOpenings([
    ...openings,
    { kind: 'portal', position: [30, 0, 0], radius: 10 },
  ]);
  const tiers = new WorldReachTieredBins<number>(8);
  openings.forEach((_, i) => tiers.add(0, 0, 3, i));
  const query = mock.method(WorldSpatialBins.prototype, 'query');
  let visits = 0;
  try {
    assert.ok(tiers.someNear(0, 0, 0, () => ++visits === 1));
    assert.equal(visits, 1);
    assert.ok(near(3, 0));
    assert.ok(!near(3.01, 0));
    assert.ok(!near(3, 3));
    assert.ok(near(11.5, 0));
    assert.ok(!near(11.49, 0));
    assert.equal(query.mock.callCount(), 0);
  } finally {
    query.mock.restore();
  }
  const segments = [3, 3.01].map((x) => ({ ...cave.segments[0]!, center: [x, 0, 0] as const }));
  const result = enforceCaveOverburden([{ ...cave, openings, segments }], grid().fill(0), 129, 128);
  assert.deepEqual(
    result[0]!.segments.map((s) => s.ceilingY),
    [segments[0]!.ceilingY, -3],
  );
};

const road = (surface: WorldCompiledRoad['surface'], x: number): WorldCompiledRoad => ({
  name: surface,
  kind: 'road',
  surface,
  width: 1,
  maxSlopeLimit: 1,
  actualMaxSlope: 0,
  points: [[x, 0, 0]],
});
const river = (id: string, x: number, y = 3): WorldRiver => ({
  id,
  width: 5,
  maxFlow: 1,
  points: [[x, y, 0]],
});
const testNetworks = () => {
  const east = road('stone', 6),
    west = road('dirt', -1);
  for (const roads of [
    [east, west],
    [west, east],
  ]) {
    const dressed = attachRoadSurfacesToCaves([cave], roads)[0]!;
    assert.equal(dressed.portals[0]!.roadSurface, roads[0]!.surface);
    assert.equal(dressed.segments[0]!.roadSurface, roads[0]!.surface);
    assert.equal(dressed.segments.at(-1)!.roadSurface, undefined);
  }
  for (const roads of [[], [road('stone', 6.01)]])
    assert.equal(attachRoadSurfacesToCaves([cave], roads)[0], cave);
  const falls = (rivers: WorldRiver[], level = NaN) =>
    detectCenoteWaterfalls([cave], rivers, grid().fill(level), 129, 128);
  const a = river('a', 5.5),
    b = river('b', -5.5);
  for (const pair of [
    [a, b],
    [b, a],
  ]) {
    const hit = falls([river('low', 2, 2.99), river('inner', 1.39), ...pair])[0]!;
    assert.equal(hit.riverId, pair[0]!.id);
    assert.equal(hit.width, 4);
    assert.equal(hit.drop, 3);
  }
  assert.equal(falls([b, river('near', 1.4)])[0]!.riverId, 'near');
  assert.equal(falls([river('outside', 5.51)]).length, 0);
  assert.equal(falls([], 4)[0]!.riverId, 'cenote');
};
const testFractionalBinEdges = () => {
  const center = [-2.2, 0, 0] as const;
  const chamber = { ...cave.chambers[0]!, center, skylight: 6.7, waterLevel: 0 };
  const mine = { ...cave, entrance: center, radius: 6.2, chambers: [chamber] };
  const portal = { ...spec, entrance: [6, 0, 0] as const };
  const roads = [road('stone', 8), road('dirt', 0)];
  const rivers = [river('outside', 8.000000000000002), river('rim', 8)];
  const sockets = [socket('edge', -1e-16), socket('closer', 6)];

  // Scan in authored order without rounding the search extent to bins.
  const distance = ([x, , z]: readonly [number, number, number]) =>
    Math.hypot(x - center[0], z - center[2]);
  const surface = roads.find((r) => r.points.some((p) => distance(p) <= mine.radius + 4))?.surface;
  const stream = rivers
    .flatMap((r) => r.points.map((p) => ({ id: r.id, d: distance(p), y: p[1] })))
    .filter(
      ({ d, y }) =>
        d >= chamber.skylight * 0.7 && d <= chamber.skylight + 3.5 && y - chamber.waterLevel >= 3,
    )
    .sort((a, b) => a.d - b.d)[0];
  const dock = sockets.find(
    ({ position }) =>
      Math.hypot(portal.entrance[0] - position[0], portal.entrance[2] - position[2]) <= 6,
  );
  assert.deepEqual(
    {
      surface: attachRoadSurfacesToCaves([mine], roads)[0]!.portals[0]!.roadSurface,
      riverId: detectCenoteWaterfalls([mine], rivers, grid().fill(NaN), 129, 128)[0]?.riverId,
      dock: reserveCaveRaster([portal], sockets, 129, 128, 1)[0]!.entrance,
    },
    { surface, riverId: stream?.id, dock },
  );
};

const testRemoteNetworks = (n: number) => {
  const caves = Array.from({ length: n }, () => cave);
  const roads = Array.from({ length: n }, (_, i) => road('stone', 100 + i));
  const rivers = Array.from({ length: n }, (_, i) => river('remote', 100 + i));
  const spy = mock.method(Math, 'hypot');
  try {
    assert.deepEqual(attachRoadSurfacesToCaves(caves, roads), caves);
    assert.equal(spy.mock.callCount(), 0);
    assert.equal(
      detectCenoteWaterfalls(caves, [...rivers, river('local', 2)], grid(), 129, 128).length,
      n,
    );
    assert.equal(spy.mock.callCount(), 2 * n);
  } finally {
    spy.mock.restore();
  }
};

const testCuts = () => {
  const run = (body: string, heights: Float32Array) => {
    const parsed = parse(body, 1024);
    return compileSubterraneanCaves(parsed, heights, 1025, 1024, 1);
  };
  const legs = Array.from({ length: 10 }, (_, i) => `(${i % 2 ? -500 : 500},0,0)`).join(',');
  const rooms = Array.from(
    { length: 10 },
    (_, i) => `chamber c${i} { at = (0,0,0); size = (1024,4,1024); }`,
  ).join(' ');
  const heights = new Float32Array(1025 ** 2);
  for (const body of [
    `entrance = (0,0,0); radius = 1024; path = (10,0,0);`,
    `entrance = (-500,0,0); radius = 1024; path = [${legs}];`,
    `entrance = (0,-1,0); path = (1,-1,0); ${rooms}`,
  ]) {
    assert.throws(
      () => run(body, heights),
      (err) => {
        assert.ok(err instanceof WorldInputError);
        const d = err.diagnostics[0]!;
        assert.equal(d.file, file);
        assert.equal(d.code, 'world.bounds');
        assert.ok(d.message.includes(String(WORLD_MAX_CUT_CELLS)), d.message);
        return true;
      },
    );
    assert.ok(heights.every((v) => v === 0));
  }
  assert.equal(
    run('entrance = (0,0,0); radius = 1024; path = (9,0,0);', heights).caves[0]!.segments.length,
    10,
  );
};
testDocks();
testPaths();
testOpenings();
testNetworks();
testFractionalBinEdges();
for (const n of [64, 128]) {
  testRemoteSockets(n, true);
  testRemoteSockets(n, false);
  testRemoteNetworks(n);
}
testCuts();
