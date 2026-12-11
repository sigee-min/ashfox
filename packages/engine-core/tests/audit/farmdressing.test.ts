import assert from 'node:assert/strict';
import { collectVillageLifeGates } from '../../src/audit/world/villageLife';
import type { WorldProduct, WorldVillageProp } from '../../src/compiler/world/contract';
import type { WorldCompiledFarmPlot } from '../../src/compiler/world/contractCivil';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import type { PlannedVillage, VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { dressFields } from '../../src/compiler/world/village/fieldDress';
import type { DressingCtx } from '../../src/compiler/world/village/propSite';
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

const dress = (refuseContents: boolean): DressingCtx => {
  const village = makeVillage();
  const env = makeEnv();
  // Protect the interior only: planting fails, while the fence and hedges still fit.
  const protectedBoxes = refuseContents
    ? PLOTS.map((plot) => ({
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
    masks: [],
    tally: new Map(),
    trees: { available: ['orchard_tree'], shrubs: true, file: 'farm.ashfox' },
  };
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
console.log('farm dressing ownership tests ok');
