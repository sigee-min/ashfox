import { testBridgeProfiles } from '../support/look';
import { testGrowth, testFixtures, testKits } from '../support/fixtures';
type RoadRouteOptions = Parameters<
  ReturnType<typeof import('../../src/compiler/world/astar').createRoadRouter>
>[0];
import { yardLandUse } from '../support/dressing';
import { PlacementResolver } from '../../src/compiler/world/placement';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { compileRoadNetwork } from '../../src/compiler/world/layout';
import { createRoadBudget } from '../../src/compiler/world/roadRaster';
import { WORLD_ROAD_MAX_WIDTH } from '../../src/project/world/limits';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetGraphPlan,
  type Xz,
} from '../../src/compiler/world/village/contract';
import { urbanJunctions, JUNCTION_PAD } from '../../src/compiler/world/village/junctions';
import { dressModernUrban } from '../../src/compiler/world/dressing/modernDress';
import { keepRoadway, stampModernUrbanRoadMarkings } from '../../src/compiler/world/village/paving';
import { URBAN_ROAD_SURFACE_CODES as codes } from '../../src/compiler/world/roadSurface';
import { addBranchLanes, type StreetPlanCtx } from '../../src/compiler/world/village/streetPlans';
import { streetBasis } from '../../src/compiler/world/village/streetTrace';
import { makeEnv, makeFixtureVillage } from '../support/worldpaving';

const base = makeFixtureVillage('modern_urban', 0, 0).village;
for (const limit of [1, 2]) {
  const env = { ...makeEnv(257, 128), growth: testGrowth, kits: testKits };
  const ctx: StreetPlanCtx = {
    env,
    center: [0, 0],
    plazaRadius: 14,
    baseElev: 12,
    theme: base.theme,
    gradeAt: () => 12,
    reach: 40,
    basis: streetBasis(0),
    blockers: [],
    entries: [],
    nodes: [base.streetGraph.nodes[0]!, { id: 'end', pos: [40, 0], kind: 'gate', elevation: 12 }],
    edges: [
      {
        ...base.streetGraph.edges[0]!,
        toId: 'end',
        points: [
          [0, 0],
          [20, 0],
          [40, 0],
        ],
      },
    ],
  };
  addBranchLanes(ctx, limit);
  const village: PlannedVillage = {
    ...base,
    plan: 'main_street',
    entries: [],
    streetGraph: { ...base.streetGraph, nodes: ctx.nodes, edges: ctx.edges },
  };
  const index = urbanJunctions(village.streetGraph);
  assert.equal(index.ordered.length, 1);
  const ix = index.ordered[0]!;
  assert.deepEqual(ix.node.pos, [20, 0]);
  assert.equal(new Set(ix.branches.map((b) => b.dir.join(','))).size, 2 + limit);
  assert.ok(index.near(20, 0, JUNCTION_PAD.secondary));
  assert.ok(!index.near(40, 0, JUNCTION_PAD.vehicle));
  env.roadMask.fill(1);
  stampModernUrbanRoadMarkings(village, [], env, new Uint8Array(env.roadMask.length));
  for (const {
    dir: [x, z],
  } of ix.branches) {
    assert.equal(
      env.roadSurface[gridCellIndex(env, 20 + 4 * x, 4 * z)],
      x ? codes.asphaltCrosswalkX : codes.asphaltCrosswalk,
    );
  }
  env.roadMask.fill(0);
  const clearance = createDressingClearance(
    village,
    [],
    dressingRoads(env, []),
    [],
    [],
    testFixtures,
    testGrowth,
  );
  dressModernUrban(
    {
      village,
      env,
      lanes: [],
      roads: [],
      ...clearance,
      landUse: yardLandUse(env),
      resolver: new PlacementResolver(env),
      masks: [],
      tally: new Map(),
      trees: {
        growth: testGrowth,
        available: ['urban_street_tree'],
        shrubs: false,
        file: 'junction.ashfox',
      },
    },
    [],
  );
  assert.ok(clearance.props.some((p) => p.asset === 'traffic_signal'));
}

// Keep the plaza and lanes out of the snapshot extent so only crossings cover the far cells.
for (const [x, z, width] of [
  [12, 12, 6],
  [-12, 12, 14],
  [30, -30, 9],
] as const) {
  const env = makeEnv(257, 64);
  env.roadMask.fill(1);
  const { village } = makeFixtureVillage('modern_urban', x, z);
  const graph = village.streetGraph;
  const edges = graph.edges.map((edge, i) => (i === 4 ? { ...edge, width } : edge));
  const plan: PlannedVillage = {
    ...village,
    entries: [],
    plazaCenter: [0, 0],
    streetGraph: { ...graph, edges },
  };
  const saved = keepRoadway(env, plan, []);
  stampModernUrbanRoadMarkings(plan, [], env, new Uint8Array(env.roadMask.length));
  assert.ok(env.roadSurface.includes(codes.asphaltCrosswalk));
  assert.ok(env.roadSurface.includes(codes.asphaltCrosswalkX));
  if (x !== 30) {
    const far = z + width * 0.5 + 2.5;
    const hasStripe = (at: number) =>
      env.roadSurface
        .subarray(gridCellIndex(env, x - 2, at), gridCellIndex(env, x + 2, at))
        .includes(codes.asphaltCrosswalk);
    assert.ok(hasStripe(far));
    assert.ok(!hasStripe(far + 0.5));
  }
  saved.restore();
  assert.ok(env.roadSurface.every((s) => s === 0));
}

for (const kind of ['road', 'route']) {
  const parse = (width: number) =>
    parseWorldSource(
      `ashfox 1
world lanes {
  terrain { size = 128u; chunk_size = 64u; chunk_quads = 64; }
  ${kind} lane { from = (-16, 0); to = (16, 0); width = ${width}; }
}`,
      'assets/worlds/lanes.ashfox',
    );
  const source = parse(WORLD_ROAD_MAX_WIDTH);
  assert.equal([...source.roads, ...source.routes][0]!.width, WORLD_ROAD_MAX_WIDTH);
  for (const width of [WORLD_ROAD_MAX_WIDTH + 1, 65_536]) {
    assert.throws(
      () => parse(width),
      (error) =>
        error instanceof WorldInputError &&
        error.diagnostics[0]?.location?.line === 4 &&
        error.message.includes(`${kind} width <= ${WORLD_ROAD_MAX_WIDTH}`),
    );
  }
}

const plazas = (sites: readonly { pos: Xz; width: number }[]): StreetGraphPlan => ({
  ...base.streetGraph,
  nodes: sites.map(({ pos }, i) => ({ id: String(i), kind: 'plaza', elevation: 12, pos })),
  edges: sites.flatMap(({ pos, width }, i) =>
    [-1, 1].map((sign) => ({
      ...base.streetGraph.edges[0]!,
      id: `arm-${i}-${sign}`,
      fromId: String(i),
      toId: `end-${i}-${sign}`,
      width,
      points: [pos, [pos[0], pos[1] + sign * 8] as Xz],
    })),
  ),
});

const sites = Array.from({ length: 512 }, (_, i) => ({
  pos: [i * 128 - 16, -32] as Xz,
  width: [6, 31, 32, 62][i % 4]!,
}));
const graph = plazas([...sites, { pos: [-131072, 0], width: 65_536 }]);
const buildIndex = () => {
  const add = WorldSpatialBins.prototype.add;
  const inserts = mock.method(
    WorldSpatialBins.prototype,
    'add',
    function (this: WorldSpatialBins<unknown>, bounds: WorldXzBounds, value: unknown) {
      // Fail before a regression can expand the widest plaza into millions of cells.
      assert.equal(bounds.minX, bounds.maxX);
      assert.equal(bounds.minZ, bounds.maxZ);
      add.call(this, bounds, value);
    },
  );
  try {
    const index = urbanJunctions(graph);
    assert.equal(urbanJunctions(graph), index);
    assert.equal(inserts.mock.callCount(), graph.nodes.length);
    return index;
  } finally {
    inserts.mock.restore();
  }
};
const junctions = buildIndex();
assert.deepEqual(
  junctions.ordered.map((ix) => ix.node),
  graph.nodes,
);
const boundary = urbanJunctions(plazas([{ pos: [-1e-15, 0], width: 31 }]));
for (const pad of Object.values(JUNCTION_PAD)) {
  const compare = (x: number, z: number, index = junctions) => {
    const expected = index.ordered.some(
      ({ node, boxHalf }) => Math.hypot(node.pos[0] - x, node.pos[1] - z) <= boxHalf + pad,
    );
    assert.equal(index.near(x, z, pad), expected, `${x},${z} pad ${pad}`);
  };
  compare(18.6, 0, boundary);
  for (const delta of [-1e-8, 0, 1e-8]) {
    compare(-16 + delta, -32 - delta);
    for (const {
      node: {
        pos: [x, z],
      },
      boxHalf,
    } of junctions.ordered.slice(-5)) {
      compare(x, z + (boxHalf + pad) + delta);
      compare(x - (boxHalf + pad) + delta, z);
      compare(x + boxHalf + pad, z + boxHalf + pad);
    }
  }
  const extreme = urbanJunctions(
    plazas([
      { pos: [0, 0], width: Number.MAX_VALUE },
      { pos: [Number.MAX_VALUE, 0], width: 6 },
      { pos: [Number.MAX_VALUE, -128], width: 2 ** 1023 },
    ]),
  );
  assert.ok(extreme.near(Number.MAX_VALUE / 2, 0, pad));
  assert.ok(!extreme.near(-Number.MAX_VALUE, 0, pad));
  assert.ok(extreme.near(Number.MAX_VALUE, 0, pad));
  assert.ok(extreme.near(Number.MAX_VALUE, -128, pad));
}

{
  const file = 'wide.ashfox';
  const paths = Array.from(
    { length: 80 },
    (_, i) =>
      `${i % 2 ? 'road' : 'route'} path_${i} { from = (-50, 0); to = (50, 0); width = 28; }`,
  );
  const source = parseWorldSource(
    `ashfox 1
world wide {
 terrain {size = 128u; chunk_size = 64u; chunk_quads = 64;}
${paths.join('\n')}
}`,
    file,
  );
  const n = 129 ** 2;
  const heights = new Float32Array(n).fill(10);
  const mask = new Float32Array(n);
  const locked = new Uint8Array(n);
  const water = { riverMask: new Float32Array(n), waterLevel: new Float32Array(n).fill(-1e6) };
  const overBudget = (e: unknown) =>
    e instanceof WorldInputError &&
    e.detail.code === 'world.layout' &&
    e.detail.expected.includes('cumulative road raster') &&
    (e.diagnostics[0]?.location?.line ?? 0) > 3;
  assert.throws(
    () =>
      compileRoadNetwork(
        source,
        [],
        locked,
        heights,
        mask,
        new Uint8Array(n),
        water,
        129,
        1,
        file,
        testBridgeProfiles,
      ),
    overBudget,
  );
  assert.ok(locked.every((v) => !v) && mask.every((v) => !v) && heights.every((v) => v === 10));
  const charge = createRoadBudget({ gridSize: 129, cellSize: 1, size: 128 }, file);
  const road = { item: source.roads[0]!, theme: undefined } as const;
  const preflight = createRoadBudget({ gridSize: 129, cellSize: 1, size: 128 }, file);
  // The first clipped step underestimates the interior steps. Reject before any route is resolved.
  assert.throws(() => {
    for (const item of source.roads.slice(0, 36)) {
      preflight(
        { item, theme: undefined },
        [
          [-60, 0],
          [60, 0],
        ],
        'waypoints',
      );
    }
  }, overBudget);
  const detour = Array.from({ length: 1501 }, (_, i): Xz => [i % 2, 0]);
  const ferry = { item: { ...source.routes[0]!, kind: 'ferry' as const }, theme: undefined };
  for (const stage of ['waypoints', 'resolved'] as const) charge(ferry, detour, stage);
  charge(road, detour, 'resolved');
  assert.throws(() => charge(road, detour, 'resolved'), overBudget);
}

const budgetFile = 'preflight.ashfox';
const budgetSource = (paths: string) =>
  parseWorldSource(
    `ashfox 1
world preflight {
terrain { size = 64u; chunk_size = 8u; chunk_quads = 128; sea_level = 0; }
${paths}
}`,
    budgetFile,
  );
const compilePaths = (source: ReturnType<typeof budgetSource>, gridSize = 1025) => {
  const count = gridSize ** 2;
  return compileRoadNetwork(
    source,
    [],
    new Uint8Array(count),
    new Float32Array(count).fill(10),
    new Float32Array(count),
    new Uint8Array(count),
    { riverMask: new Float32Array(count), waterLevel: new Float32Array(count).fill(-1e6) },
    gridSize,
    64 / (gridSize - 1),
    budgetFile,
    testBridgeProfiles,
  );
};
const overflowAt = (item: ReturnType<typeof budgetSource>['roads'][number]) => (e: unknown) =>
  e instanceof WorldInputError &&
  e.detail.span === item.span &&
  e.detail.actual === item.name &&
  e.detail.expected.includes('cumulative road raster');

const verifyPreflight = () => {
  const path = (name: string, extent: number) =>
    `road ${name} { from = (-${extent},0); to = (${extent},0); width = 32; }`;
  const first = 'route first {kind = trail; from = (-6,0); to = (6,0); width = 32;}';
  for (const prefix of ['', first]) {
    const input = budgetSource(
      [
        prefix,
        path('overflow', prefix ? 6 : 10),
        ...Array.from({ length: 100 }, (_, i) => path('tail_' + i, 2)),
      ].join('\n'),
    );
    let trailing = 0;
    const roads = input.roads.map((item, i) =>
      i
        ? {
            ...item,
            get through() {
              trailing++;
              return item.through;
            },
          }
        : item,
    );
    assert.throws(() => compilePaths({ ...input, roads }), overflowAt(roads[0]!));
    assert.equal(trailing, 0);
  }
  const mixed = budgetSource(first + path('second', 2));
  assert.deepEqual(
    compilePaths(mixed, 65).roads.map((r) => r.name),
    ['second', 'first'],
  );
};

const verifyAdjustment = () => {
  const path = 'road crossing {from = (-6,0); through = [(0,0)]; to = (6,0); width = 32;}';
  const decks = Array.from(
    { length: 8 },
    (_, i) =>
      `bridge b_${i} { on = crossing; at = (${i - 4},${i % 2 ? 27 : -27}); span = 8; style = arch; }`,
  );
  const source = budgetSource([path, ...decks].join('\n'));
  const calls: RoadRouteOptions[] = [];
  // Spy on the actual module getter, before the test loader wraps namespace imports.
  const astar: typeof import('../../src/compiler/world/astar') = require('../../src/compiler/world/astar');
  const create = astar.createRoadRouter;
  const spy = mock.getter(astar, 'createRoadRouter', () => (size: number) => {
    const route = create(size);
    return (opts: RoadRouteOptions) => {
      calls.push(opts);
      return route(opts);
    };
  });
  try {
    assert.throws(() => compilePaths(source), overflowAt(source.roads[0]!));
    assert.equal(calls.length, 1);
    calls.length = 0;
    compilePaths(budgetSource(path + decks[0]), 65);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.bridgeReach, calls[1]!.bridgeReach);
    assert.deepEqual(calls[1]!.waypoints, [
      [-6, 0],
      [-4, -27],
      [0, 0],
      [6, 0],
    ]);
  } finally {
    spy.mock.restore();
  }
  verifyReservation(source);
};

const verifyReservation = (source: ReturnType<typeof budgetSource>) => {
  const estimate = createRoadBudget({ gridSize: 1025, cellSize: 1 / 16, size: 64 }, budgetFile);
  const entry = { item: source.roads[0]!, theme: undefined };
  // Each reservation fits on its own. Adding both would overflow.
  estimate(
    entry,
    [
      [-6, 0],
      [6, 0],
    ],
    'waypoints',
  );
  estimate(
    entry,
    [
      [-6, 0],
      [0, 4],
      [6, 0],
    ],
    'waypoints',
  );
  const extra = { ...entry.item, name: 'extra' };
  assert.throws(
    () =>
      estimate(
        { ...entry, item: extra },
        [
          [-6, 0],
          [6, 0],
        ],
        'waypoints',
      ),
    overflowAt(extra),
  );
};
verifyPreflight();
verifyAdjustment();
