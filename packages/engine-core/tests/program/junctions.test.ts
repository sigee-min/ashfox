import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';
import { parseWorldSource, WorldInputError } from '../../src/project/world';
import { WORLD_TERRAIN_SIZE_MAX } from '../../src/project/world/limits';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetGraphPlan,
  type Xz,
} from '../../src/compiler/world/village/contract';
import { urbanJunctions, JUNCTION_PAD } from '../../src/compiler/world/village/junctions';
import { dressModernUrban } from '../../src/compiler/world/village/modernDress';
import { keepRoadway, stampModernUrbanRoadMarkings } from '../../src/compiler/world/village/paving';
import { URBAN_ROAD_SURFACE_CODES as codes } from '../../src/compiler/world/village/regime';
import { addBranchLanes, type StreetPlanCtx } from '../../src/compiler/world/village/streetPlans';
import { streetBasis } from '../../src/compiler/world/village/streetTrace';
import { makeEnv, makeFixtureVillage } from '../support/worldpaving';

const base = makeFixtureVillage('modern_urban', 0, 0).village;
for (const limit of [1, 2]) {
  const env = makeEnv(257, 128);
  const ctx: StreetPlanCtx = {
    env,
    center: [0, 0],
    plazaRadius: 14,
    baseElev: 12,
    regime: base.regime,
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
  const clearance = createDressingClearance(village, [], dressingRoads(env, []), []);
  dressModernUrban(
    {
      village,
      env,
      lanes: [],
      roads: [],
      ...clearance,
      landUse: {
        size: env.size,
        cellSize: env.cellSize,
        gridSize: env.gridSize,
        cells: new Uint8Array(env.roadMask.length).fill(1),
      },
      masks: [],
      tally: new Map(),
      trees: { available: ['urban_street_tree'], shrubs: false, file: 'junction.ashfox' },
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
  const source = parse(WORLD_TERRAIN_SIZE_MAX);
  assert.equal([...source.roads, ...source.routes][0]!.width, WORLD_TERRAIN_SIZE_MAX);
  for (const width of [WORLD_TERRAIN_SIZE_MAX + 1, 65_536]) {
    assert.throws(
      () => parse(width),
      (error) =>
        error instanceof WorldInputError &&
        error.message.includes(`${kind} width <= ${WORLD_TERRAIN_SIZE_MAX}`),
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
