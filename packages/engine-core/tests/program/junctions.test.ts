import assert from 'node:assert/strict';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import { gridCellIndex, type PlannedVillage } from '../../src/compiler/world/village/contract';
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
