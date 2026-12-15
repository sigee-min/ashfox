import { testKits } from '../support/fixtures';
import { testBridgeProfiles, testStructureCatalog } from '../support/look';
import { PriorPlacements } from '../../src/compiler/world/village/siteCheck';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import {
  gridCellIndex,
  sampleBaseHeight,
  type PlannedVillage,
  type StreetNode,
  type StreetEdge,
  type Xz,
  type VillageTerrainEnv,
} from '../../src/compiler/world/village/contract';
import { planVillageLayout } from '../../src/compiler/world/village/plan';
import {
  createStreetProbe,
  plazaGradeWeight,
  streetLevels,
} from '../../src/compiler/world/village/plazaGrade';
import { applyVillageTerraces } from '../../src/compiler/world/village/terrace';
import { parseWorldSource } from '../../src/project/world';
import type { WorldVillagePlan } from '../../src/project/world/contract';

const STRUCTURES: WorldStructureCatalog = new Map([
  ['cottage', { id: 'cottage', size: [8, 8, 8] }],
]);

const buildSlopedEnv = (): VillageTerrainEnv => {
  const gridSize = 129;
  const size = 128;
  const cellSize = 1;
  const cells = gridSize * gridSize;
  const heights = new Float32Array(cells);
  const baseHeights = new Float32Array(cells);
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      // Gentle linear ramp across both axes so natural terrain departs cleanly from plaza level.
      const h = Math.round(18 + wx * 0.25 + wz * 0.15);
      const idx = gz * gridSize + gx;
      heights[idx] = h;
      baseHeights[idx] = h;
    }
  }
  return {
    chunkSize: 32,
    gridSize,
    size,
    cellSize,
    seaLevel: 0,
    heights,
    baseHeights,
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
  };
};

const planSettlement = (
  opts: {
    readonly plan: WorldVillagePlan;
    readonly radius: number;
    readonly elevation?: number;
    readonly plot?: string;
  },
  structures = STRUCTURES,
): {
  readonly planned: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly source: ReturnType<typeof parseWorldSource>;
} => {
  const flatten =
    opts.elevation !== undefined
      ? `flatten { elevation = ${opts.elevation}; blend = 6; }`
      : 'flatten { blend = 6; }';
  const file = 'grade_probe.ashfox';
  const parsed = parseWorldSource(
    `ashfox 1
world grade_probe {
  import "../structures/cottage.ashfox" as cottage;
  ${opts.plot ? 'import "../structures/lab.ashfox" as lab; ' : ''}terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -12; hydrology { rivers = 0; lakes = false; } }
  region slope { landform = continent; at = (0, 0); radius = 60; elevation = 24; climate = temperate; blend = 10; }
  settlement town {
    at = (0, 0);
    radius = ${opts.radius};
    ${flatten}
    plan = ${opts.plan};
    center = well;
    dressing = low;
    infill = true;
    buildings { use c1:cottage{${opts.plot ?? ''}} }
  }
}`,
    file,
  );
  const source = testBridgeProfiles.themes.resolve(parsed, file);
  const env = buildSlopedEnv();
  const planned = planVillageLayout(
    source,
    source.settlements[0]!,
    { ...env, kits: testKits, propDensity: 0 },
    structures,
    file,
    new PriorPlacements(),
  );
  return { planned, env, source };
};

{
  const structures: WorldStructureCatalog = new Map([
    ...STRUCTURES,
    ['lab', { id: 'workspace_lab', building: { tags: ['cryo_bay', 'lab'] }, size: [8, 8, 8] }],
  ]);
  const build = (query: string) =>
    planSettlement(
      { plan: 'grid', radius: 32, plot: 'alternatives = [lab]; query = { ' + query + ' };' },
      structures,
    );
  assert.equal(
    build('all = [cryo_bay]; any = [lab];').planned.entries[0]!.placement.structure,
    'workspace_lab',
  );
  assert.throws(() => build('all = [cryo_bay]; none = [lab];'), /structure matching plot c1/);
}

const distFromPlaza = (planned: PlannedVillage, node: StreetNode): number =>
  Math.hypot(node.pos[0] - planned.plazaCenter[0], node.pos[1] - planned.plazaCenter[1]);

const expectedGradedElevation = (
  planned: PlannedVillage,
  env: VillageTerrainEnv,
  node: StreetNode,
): number => {
  const w = plazaGradeWeight(planned, node.pos);
  const natural = sampleBaseHeight(env, node.pos[0], node.pos[1]);
  return Math.round(natural * (1 - w) + planned.plazaElevation * w);
};

const coreSamplePoint = (planned: PlannedVillage): readonly [number, number] => [
  planned.plazaCenter[0] + Math.min(10, Math.floor(planned.radius * 0.55)),
  planned.plazaCenter[1],
];

const isPrimaryTerminal = (node: StreetNode): boolean =>
  node.kind === 'junction' &&
  (node.id.startsWith('arm_') || node.id.startsWith('alley_')) &&
  node.id.endsWith('_end');

const assertExplicitPioneerParity = (plan: WorldVillagePlan, radius: number): void => {
  const { planned, env, source } = planSettlement({ plan, radius, elevation: 30 });
  assert.equal(planned.explicitElevation, 30);
  assert.equal(planned.plazaElevation, 30);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 8,
  );
  assert.ok(junctions.length > 0, `expected ${plan} junctions beyond non-pioneer outer radius`);
  let verifiedPioneerShift = false;
  for (const node of junctions) {
    const w = plazaGradeWeight(planned, node.pos);
    assert.ok(w > 0, `expected positive pioneer weight at ${node.id}`);
    const nonPioneerW = plazaGradeWeight({ ...planned, explicitElevation: undefined }, node.pos);
    assert.equal(nonPioneerW, 0, `expected non-pioneer weight to be 0 at ${node.id}`);
    const expected = expectedGradedElevation(planned, env, node);
    const natural = Math.round(sampleBaseHeight(env, node.pos[0], node.pos[1]));
    if (expected !== natural) verifiedPioneerShift = true;
    assert.equal(node.elevation, expected, `junction ${node.id} must match pioneer grade weight`);
  }
  assert.ok(verifiedPioneerShift, `expected explicit elevation to shift ${plan} junction levels`);
  const padFree: PlannedVillage = {
    ...planned,
    entries: [],
    farmPlots: [],
    streetGraph: { ...planned.streetGraph, edges: [], gates: [] },
  };
  applyVillageTerraces(padFree, env, source);
  const [wx, wz] = coreSamplePoint(padFree);
  assert.equal(plazaGradeWeight(padFree, [wx, wz]), 1);
  assert.equal(plazaGradeWeight({ ...padFree, explicitElevation: undefined }, [wx, wz]), 0);
  assert.equal(
    env.heights[gridCellIndex(env, wx, wz)],
    30,
    `terraced ${plan} core cell must match planning-stage explicit elevation`,
  );
};

// 1. Small expanded settlement (radius < 28) and hillside settlement with explicit elevation.
assertExplicitPioneerParity('crossroads', 22);
assertExplicitPioneerParity('hillside', 32);

// 2. Non-explicit controls (small and hillside) keep natural non-pioneer grade profiles unchanged.
for (const cfg of [
  { plan: 'crossroads' as const, radius: 22 },
  { plan: 'crossroads' as const, radius: 27.5 },
  { plan: 'hillside' as const, radius: 32 },
]) {
  const { planned, env } = planSettlement(cfg);
  assert.equal(planned.explicitElevation, undefined);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 10,
  );
  assert.ok(junctions.length > 0, `expected non-explicit ${cfg.plan} junctions beyond outer`);
  let departedFromPlaza = false;
  for (const node of junctions) {
    assert.equal(plazaGradeWeight({ ...planned, radius: cfg.radius }, node.pos), 0);
    const natural = Math.round(sampleBaseHeight(env, node.pos[0], node.pos[1]));
    if (natural !== planned.plazaElevation) departedFromPlaza = true;
    assert.equal(
      node.elevation,
      natural,
      `non-explicit ${cfg.plan} at radius ${cfg.radius}: ${node.id} must follow natural terrain`,
    );
  }
  assert.ok(departedFromPlaza, `expected sloped terrain to depart from plaza for ${cfg.plan}`);
}

// 3. Large non-hillside non-explicit settlement keeps its pioneer grade profile.
{
  const { planned, env } = planSettlement({ plan: 'crossroads', radius: 32 });
  assert.equal(planned.explicitElevation, undefined);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 9,
  );
  assert.ok(junctions.length > 0, 'expected large non-hillside junctions beyond non-pioneer outer');
  for (const node of junctions) {
    assert.ok(plazaGradeWeight(planned, node.pos) > 0);
    const expected = expectedGradedElevation(planned, env, node);
    assert.ok(
      Math.abs(node.elevation - expected) <= 1,
      `large non-hillside junction ${node.id}: got ${node.elevation}, expected ~${expected}`,
    );
  }
}

// Pin the full plan, including its resolved theme and shared street junctions.
const infill: WorldStructureCatalog = new Map([
  [
    'cottage',
    { id: 'cottage', building: testStructureCatalog.building(['dwelling']), size: [8, 8, 8] },
  ],
]);
for (const [plan, digest] of [
  ['grid', '7698ecc0ee60fa8ca0f2d685299f3faa7f58cdeb49e0af04a859a3b48b91e772'],
  ['hillside', 'f131011ae2e4f9540f225d41c6421e1b726eced15024445c7bfdad6dc0e94442'],
  ['crossroads', '9624c11ccbf31de2d77aced8e28c8aa63a83916fdcf3ea624afc3157e6c328c4'],
] as const) {
  const { planned } = planSettlement({ plan, radius: 42 }, infill);
  assert.equal(planned.entries.length, 13);
  assert.equal(createHash('sha256').update(JSON.stringify(planned)).digest('hex'), digest, plan);
}

// A counted endpoint and path expose repeated map construction and level interpolation.
{
  let nodeReads = 0;
  let pathReads = 0;
  const center: Xz = [0, 0];
  const nodes: StreetNode[] = [
    {
      get id() {
        nodeReads++;
        return 'a';
      },
      kind: 'junction',
      pos: [4, -2],
      elevation: 10,
    },
    { id: 'b', kind: 'junction', pos: [4, 2], elevation: 15 },
  ];
  const path: Xz[] = [
    [4, -2],
    [4, 0],
    [4, 2],
  ];
  const first: StreetEdge = {
    id: 'first',
    fromId: 'a',
    toId: 'b',
    points: path,
    rank: 'avenue',
    width: 3,
    surface: 0,
    isStepped: false,
  };
  const edges: StreetEdge[] = [
    {
      ...first,
      get points() {
        pathReads++;
        return path;
      },
    },
    {
      ...first,
      id: 'second',
      points: [
        [8, 2],
        [8, -2],
      ],
    },
    {
      ...first,
      id: 'pending',
      toId: 'c',
      points: [
        [6, 0],
        [7, 0],
      ],
    },
  ];
  const probe = createStreetProbe({ nodes, edges }, center, 20);
  assert.deepEqual(probe([2, 0]), { dist: 2, elev: 20 });
  assert.deepEqual(probe([6, 2]), { dist: 2, elev: 15 });
  assert.deepEqual(probe([6, 0]), { dist: 2, elev: 13 });
  assert.equal(nodeReads, 1);
  assert.equal(pathReads, 1);
  nodes.push({ id: 'c', kind: 'junction', pos: [7, 0], elevation: 25 });
  assert.deepEqual(probe([7, 0]), { dist: 0, elev: 25 });
  assert.equal(nodeReads, 2);
  edges.push({
    ...first,
    id: 'side',
    points: [
      [2, 0],
      [2, 1],
    ],
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const levels = edges.flatMap((edge) => streetLevels(edge, byId));
  const before = nodeReads;
  const pathsBefore = pathReads;
  for (let x = -2; x <= 10; x += 0.25) {
    for (let z = -4; z <= 4; z += 0.5) {
      let dist = Math.hypot(x, z);
      let elev = 20;
      for (const sample of levels) {
        const d = Math.hypot(x - sample.at[0], z - sample.at[1]);
        if (d < dist) {
          dist = d;
          elev = Math.round(sample.y);
        }
      }
      assert.deepEqual(probe([x, z]), { dist, elev });
    }
  }
  assert.equal(nodeReads, before + 1);
  assert.equal(pathReads, pathsBefore + 1);
}
