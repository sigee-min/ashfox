import { testThemes } from '../support/look';
import { testWorldAmbient } from '../support/look';
import { testGrowth, testFixtures, testKits } from '../support/fixtures';
import { yardLandUse } from '../support/dressing';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { STD_LOOK_LIBRARY } from '../support/look';
import { collectVillageLifeGates } from '../../src/audit/world/villageLife';
import type { WorldProduct, WorldVillageProp } from '../../src/compiler/world/contract';
import type { WorldCompiledFarmPlot } from '../../src/compiler/world/contract';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import type { PlannedVillage } from '../../src/compiler/world/village/contract';
import { dressFields } from '../../src/compiler/world/village/dressing';
import type { DressingCtx } from '../../src/compiler/world/village/dressing';
import { plazaRing } from '../../src/compiler/world/village/streets';
import { dressPlaza } from '../../src/compiler/world/village/dressing';
import { planVillageTrees } from '../../src/compiler/world/village/dressing';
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
  theme: testThemes.rural,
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
  const env = { ...makeEnv(), growth: testGrowth, kits: testKits };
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
    landUse: yardLandUse(env),
    ...createDressingClearance(
      village,
      [],
      dressingRoads(env, []),
      protectedBoxes,
      [],
      testFixtures,
      testGrowth,
    ),
    resolver: new PlacementResolver(env),
    masks: [],
    tally: new Map(),
    trees: { growth: testGrowth, available: ['orchard_tree'], shrubs: true, file: 'farm.ashfox' },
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

const CONTENT_ASSETS: Record<string, readonly string[]> = {
  grain: ['crop_grain'],
  greens: ['crop_greens'],
  orchard: ['orchard_tree'],
  pasture: ['village_hay', 'village_trough'],
};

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
  for (const asset of CONTENT_ASSETS[plot.cropKind]!) {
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

// A workspace can introduce a crop role without editing engine types.
const source = STD_LOOK_LIBRARY.get('std/world/dressing/kits')!;
const role = 'probe_grain';
const withCrop = (source: string) =>
  testWorldAmbient('farm.ashfox', new Map([['library/std/world/dressing/kits.ashfox', source]]))
    .kits;
const probePlot = { ...PLOTS[0]!, cropKind: role };
const probeVillage = { ...makeVillage(), farmPlots: [probePlot] };
const probe = makeContext(probeVillage, false);
dressFields({
  ...probe,
  env: { ...probe.env, kits: withCrop(source.replace('crop = grain;', `crop = ${role};`)) },
});
const originalTiles = planted.props.filter(
  (prop) => prop.farmDressing?.plotId === probePlot.id && prop.farmDressing.role === 'grain',
);
assert.ok(originalTiles.length > 0);
assert.deepEqual(
  probe.props.filter((prop) => prop.farmDressing?.role === role),
  originalTiles.map((prop) => ({ ...prop, farmDressing: { plotId: probePlot.id, role } })),
  'A new role reuses the declared tile asset and ordered layout',
);

const invalid = makeContext(probeVillage, false);
assert.throws(
  () => withCrop(source.replace('asset = crop_grain; at = row;', 'asset = crop_grain; at = door;')),
  /Invalid field role grain/,
);
assert.deepEqual(invalid.props, [], 'An unknown strategy cannot leave a fence or hedge');
dressFields(invalid);
assert.deepEqual(invalid.props, [], 'An unknown crop cannot leave a fence or hedge');

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Ordered cell placements for each rotation of the same translated, asymmetric plots.
for (const [facingDeg, expected] of [
  [0, '3b5e8eaa53f42893d2b43726d645ba074df5ed3552b13c5f43c1f2e63bd4d677'],
  [90, '8e9e836cf29c81f675bcbe2af78089d848ab43a60206b585ad6ea729f26b7bd8'],
  [180, 'b1e2f50645c202a0fef4388240f2e38d25c81152eb5ec189737f760f124c1811'],
  [270, '201b2abc7ec1689d310872090bf311a1728573482fd5469350d98fe32c950d47'],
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
    '96ecba8a4a8d4c31cff27a3915f4e02a25bbb1d6e4b5090e98b25f3248e734c7',
  ],
  [
    1,
    'fc6a67c5cd55c6d2e2cb992ed2b8917b1e8912bfcf4d3a53856b2202c997125c',
    '34ecc2969ab6006c5236eb0c012385a35d9ecbf94cfbe8a055b6c58f731cf9fd',
  ],
  [
    7,
    '065bfe499062ed90b10118d3e96d52d727a4667eae974c36a7b8f7007ff78089',
    'a3ec67446e76f816966c459d3129ed6a943a851b4669f53b4ad244a8548e8a86',
  ],
] as const) {
  const village = { ...makeVillage(), plazaRadius, plazaCenter: [3, -4] as const, mainAxisDeg: 27 };
  const sites = planVillageTrees(village, planted.env, 79, ['orchard_tree']);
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
assert.deepEqual(planVillageTrees({ ...makeVillage(), dressing: 'low' }, planted.env, 79), []);
console.log('farm and plaza dressing tests ok');
