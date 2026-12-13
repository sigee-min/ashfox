import { PlacementResolver } from '../../src/compiler/world/placement';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { WORLD_CROPS } from '../../../library/sdk/content/worldCrops';
import { collectVillageLifeGates } from '../../src/audit/world/villageLife';
import type { WorldProduct, WorldVillageProp } from '../../src/compiler/world/contract';
import type { WorldCompiledFarmPlot } from '../../src/compiler/world/contractCivil';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import type { PlannedVillage, VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { dressFields } from '../../src/compiler/world/village/fieldDress';
import type { DressingCtx } from '../../src/compiler/world/village/propSite';
import { plazaRing } from '../../src/compiler/world/village/plazaRing';
import { dressPlaza } from '../../src/compiler/world/village/streetDress';
import { planVillageTrees } from '../../src/compiler/world/village/villageTrees';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from '../support/look';

const SIZE = 64;
const CELL_SIZE = 0.5;
const GRID_SIZE = SIZE / CELL_SIZE + 1;
const GROUND_Y = 20;
const PLOTS = (
  [
    { id: 'plot', cropKind: 'grain', center: [-12, -12], facingDeg: 0 },
    { id: 'other_plot', cropKind: 'greens', center: [12, -12], facingDeg: 90 },
    { id: 'orchard', cropKind: 'orchard', center: [-12, 12], facingDeg: 0 },
    { id: 'pasture', cropKind: 'pasture', center: [12, 12], facingDeg: 90 },
  ] as const
).map<WorldCompiledFarmPlot>((plot) => ({
  ...plot,
  parcelId: plot.id,
  size: [8, 8],
  elevation: GROUND_Y,
}));

const makeEnv = (): VillageTerrainEnv => {
  const n = GRID_SIZE * GRID_SIZE;
  return {
    chunkSize: 32,
    heights: new Float32Array(n).fill(GROUND_Y),
    baseHeights: new Float32Array(n).fill(GROUND_Y),
    riverMask: new Float32Array(n),
    waterLevel: new Float32Array(n).fill(-10),
    roadMask: new Float32Array(n),
    roadSurface: new Uint8Array(n),
    lockedPads: new Uint8Array(n),
    gridSize: GRID_SIZE,
    size: SIZE,
    cellSize: CELL_SIZE,
    seaLevel: 0,
  };
};

const makeVillage = (): PlannedVillage => ({
  name: 'farm',
  at: [0, 0],
  radius: 30,
  safeZone: 30,
  regime: 'rural',
  plan: 'plaza_ring',
  center: 'none',
  dressing: 'high',
  tier: 'village',
  fortified: false,
  palette: 'timber_stone',
  infill: false,
  plazaCenter: [0, 0],
  plazaRadius: 0,
  plazaElevation: GROUND_Y,
  mainAxisDeg: 0,
  streetGraph: {
    nodes: [],
    edges: [],
    perimeter: [],
    gates: [],
    vistaAxisDeg: 0,
    waterEdgePoints: [],
  },
  parcels: [],
  entries: [],
  retainingWalls: [],
  quays: [],
  farmPlots: PLOTS,
  authoredRadius: 30,
  placement: { infillCandidates: 0, vacantLots: [] },
  anchors: [],
  blendWidth: 4,
  gradeWidth: 4,
  span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
});

const makeContext = (village: PlannedVillage, refuseContents: boolean): DressingCtx => {
  const env = makeEnv();
  // Protect the interior only: planting fails, while the fence and hedges still fit.
  const protectedBoxes = refuseContents
    ? village.farmPlots.map((plot) => ({
        position: [plot.center[0], GROUND_Y, plot.center[1]] as const,
        facingDeg: plot.facingDeg,
        footprint: plot.size,
      }))
    : [];
  const ctx: DressingCtx = {
    village,
    env,
    lanes: [],
    roads: [],
    landUse: {
      gridSize: GRID_SIZE,
      size: SIZE,
      cellSize: CELL_SIZE,
      cells: new Uint8Array(GRID_SIZE * GRID_SIZE).fill(1),
    },
    ...createDressingClearance(village, [], dressingRoads(env, []), protectedBoxes),
    resolver: new PlacementResolver(env),
    masks: [],
    tally: new Map(),
    trees: { available: ['orchard_tree'], shrubs: true, file: 'farm.ashfox' },
  };
  return ctx;
};

const dress = (refuseContents: boolean): DressingCtx => {
  const ctx = makeContext(makeVillage(), refuseContents);
  dressFields(ctx);
  return ctx;
};

const base = compileWithStdLook(
  parseWorldSource(
    `ashfox 1
world farm_probe {
  terrain { size = 64u; chunk_size = 32u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 100; elevation = 20; climate = temperate; blend = 10; }
}`,
    'farm_probe.ashfox',
  ),
);

const dressingGate = (props: readonly WorldVillageProp[]) => {
  const product: WorldProduct = {
    ...base,
    settlements: [
      {
        name: 'farm',
        at: [0, 0],
        radius: 30,
        safeZone: 30,
        padElevation: GROUND_Y,
        placements: [],
        village: {
          plan: 'plaza_ring',
          center: 'none',
          dressing: 'high',
          plazaCenter: [0, 0],
          plazaRadius: 0,
          plazaElevation: GROUND_Y,
          lanes: [],
          plinths: [],
          exclusionMasks: [],
          farmPlots: PLOTS,
          props,
        },
      },
    ],
  };
  return collectVillageLifeGates(product).find((gate) => gate.id === 'settlement_dressing')!;
};

const assertBare = (props: readonly WorldVillageProp[]): void => {
  const gate = dressingGate(props);
  assert.equal(gate.passed, false);
  assert.deepEqual(
    gate.targets,
    PLOTS.map((plot) => `farm.${plot.id}:bare_${plot.cropKind}`),
  );
};

const CONTENT_ASSETS = {
  grain: ['crop_grain'],
  greens: ['crop_greens'],
  orchard: ['orchard_tree'],
  pasture: ['village_hay', 'village_trough'],
} satisfies Record<WorldCompiledFarmPlot['cropKind'], readonly string[]>;

const refused = dress(true);
const planted = dress(false);
for (const plot of PLOTS) {
  const perimeter = refused.props.filter((p) => p.farmDressing?.plotId === plot.id);
  for (const [asset, role] of [
    ['village_fence', 'boundary'],
    ['village_gate', 'boundary'],
    ['field_hedge', 'hedge'],
  ] as const) {
    assert.ok(
      perimeter.some((p) => p.asset === asset && p.farmDressing?.role === role),
      `${plot.id} retains ${asset} with its boundary role`,
    );
  }
  assert.ok(perimeter.every((p) => p.farmDressing?.role !== plot.cropKind));
  const contents = planted.props.filter(
    (p) => p.farmDressing?.plotId === plot.id && p.farmDressing.role === plot.cropKind,
  );
  for (const asset of CONTENT_ASSETS[plot.cropKind]) {
    assert.ok(
      contents.some((p) => p.asset === asset),
      `${plot.id} plants ${asset}`,
    );
  }
}

assertBare(refused.props);
for (const plot of PLOTS) {
  const content = planted.props.find(
    (p) => p.farmDressing?.plotId === plot.id && p.farmDressing.role === plot.cropKind,
  )!;
  const gate = dressingGate([...refused.props, content]);
  assert.deepEqual(
    gate.targets,
    PLOTS.filter((other) => other.id !== plot.id).map(
      (other) => `farm.${other.id}:bare_${other.cropKind}`,
    ),
    'One matching placement dresses only its own plot',
  );
}
assert.equal(dressingGate(planted.props).passed, true);

// Neither a plausible prop id, a crop from another plot, nor a wrong crop role counts.
const wrongContents: WorldVillageProp[] = PLOTS.flatMap((plot, i) => {
  const next = PLOTS[(i + 1) % PLOTS.length]!;
  const content = planted.props.find(
    (p) => p.farmDressing?.plotId === plot.id && p.farmDressing.role === plot.cropKind,
  )!;
  const { farmDressing: _ownership, ...unowned } = content;
  return [
    unowned,
    { ...content, farmDressing: { plotId: next.id, role: plot.cropKind } },
    { ...content, farmDressing: { plotId: plot.id, role: next.cropKind } },
  ];
});
assertBare([...refused.props, ...wrongContents]);

// IDs have no authority: correct typed placements with opaque IDs still pass.
assert.equal(dressingGate(planted.props.map((p, i) => ({ ...p, id: `opaque-${i}` }))).passed, true);

// Simulate a library revision outside the installed crop union without changing the shared catalog.
const tile = WORLD_CROPS.find((crop) => crop.strategy === 'tiles')!;
const role = `probe_${tile.role}` as WorldCompiledFarmPlot['cropKind'];
const probePlot = { ...PLOTS[0]!, cropKind: role };
const probeVillage = { ...makeVillage(), farmPlots: [probePlot] };
const probe = makeContext(probeVillage, false);
dressFields(probe, new Map([[role, { ...tile, role }]]));
const originalTiles = planted.props.filter(
  (prop) => prop.farmDressing?.plotId === probePlot.id && prop.farmDressing.role === tile.role,
);
assert.ok(originalTiles.length > 0);
assert.deepEqual(
  probe.props.filter((prop) => prop.farmDressing?.role === role),
  originalTiles.map((prop) => ({ ...prop, farmDressing: { plotId: probePlot.id, role } })),
  'A new role reuses the declared tile asset and ordered layout',
);

const invalid = makeContext(probeVillage, false);
// @ts-expect-error An untyped catalog must also fail closed at runtime.
dressFields(invalid, new Map([[role, { ...tile, role, strategy: 'unsupported' }]]));
assert.deepEqual(invalid.props, [], 'An unknown strategy cannot leave a fence or hedge');
dressFields(invalid);
assert.deepEqual(invalid.props, [], 'An unknown crop cannot leave a fence or hedge');

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Ordered placements from 5f6b58b for each rotation of the same translated, asymmetric plots.
for (const [facingDeg, expected] of [
  [0, '4ff7c6e1e800c817cfc319d333d021db0baf665ca179cca4971a15f12d4ea093'],
  [90, '0fb23a78fc63bde11820811de4297032dbbed4cc9b006e5693c0c9f7a23fa784'],
  [180, '6c8b6d103b7b63dcc1478d23fef09dc2619511a6160b1394ce55dafb4741f283'],
  [270, '1349471e378e27079480d1daec81796ab4d346135225f55a6837b86ac3a97aea'],
] as const) {
  let reads = 0;
  const farmPlots = PLOTS.map<WorldCompiledFarmPlot>((plot) => ({
    ...plot,
    size: [10, 7],
    facingDeg,
    get cropKind() {
      reads += 1;
      return plot.cropKind;
    },
  }));
  const ctx = makeContext({ ...makeVillage(), farmPlots }, false);
  dressFields(ctx);
  assert.equal(reads, farmPlots.length, 'one crop decision per plot');
  assert.equal(
    digest(ctx.props),
    expected,
    'ordered crops, gates, fences and hedges at ' + facingDeg,
  );
}

// At slot 2's -0.45 nudge, Math.cos differs by one ULP across Node builds.
// Check the original formula at each affected index before hashing with the
// cosine from the 5f6b58b fixture. Keep every other coordinate and the order exact.
const referenceSites = (sites: ReturnType<typeof planVillageTrees>) => {
  const angle = (27 * Math.PI) / 180 + Math.PI / 4 + Math.PI - 0.45;
  const referenceCos = -0.6919302627429424;
  const result = [...sites];
  const tree = sites[2]!;
  const spots = [...tree.spots];
  for (const [index, radius] of [
    [42, 7.5],
    [51, 8.5],
    [60, 9.5],
  ] as const) {
    const [x, z] = spots[index]!;
    assert.equal(z, -4 + Math.cos(angle) * radius);
    spots[index] = [x, -4 + referenceCos * radius];
  }
  result[2] = { ...tree, spots };
  return result;
};

// The first tree ring crosses zero radius on small plazas. Keep signed radii and retry order.
for (const [plazaRadius, expectedSites, expectedProps] of [
  [
    0,
    '0f561ce1c292e9d253f70badbb62cfe88a48fbe65b234aaa812f729125128cdc',
    '269fcd49c4d95fcefb024d66302723bb5cfc41790cecf8d3aec368573c91fb48',
  ],
  [
    1,
    'fc6a67c5cd55c6d2e2cb992ed2b8917b1e8912bfcf4d3a53856b2202c997125c',
    '0543be829c5ee9dd880bfb78e3227eeff4cb83c96b16048cc4a8ff35eaa0252b',
  ],
  [
    7,
    '065bfe499062ed90b10118d3e96d52d727a4667eae974c36a7b8f7007ff78089',
    '2742857264bf282c1cfc7ba208904aff017e602d626cc76e5b3cfcbff572454c',
  ],
] as const) {
  const village = { ...makeVillage(), plazaRadius, plazaCenter: [3, -4] as const, mainAxisDeg: 27 };
  const sites = planVillageTrees(village, 'rural', 79, ['orchard_tree']);
  const ctx = makeContext(village, false);
  dressPlaza(ctx, sites);
  assert.equal(
    digest(plazaRadius === 7 ? referenceSites(sites) : sites),
    expectedSites,
    'ordered tree candidates at radius ' + plazaRadius,
  );
  assert.equal(
    digest(ctx.props),
    expectedProps,
    'ordered plaza fixtures and trees at radius ' + plazaRadius,
  );
}
assert.deepEqual(
  plazaRing(makeVillage(), 0, 4, [], (at) => at),
  [],
);
assert.deepEqual(planVillageTrees({ ...makeVillage(), dressing: 'low' }, 'rural', 79), []);
console.log('farm and plaza dressing tests ok');
