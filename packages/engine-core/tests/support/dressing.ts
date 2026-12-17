import { testThemes } from './look';
import { testGrowth, testFixtures, testKits } from './fixtures';
import { fullLandUse } from '../../src/compiler/world/walkability';
import { PlacementResolver } from '../../src/compiler/world/placement';
import type { WorldCompiledLane } from '../../src/compiler/world/contract';
import type { PlacementBox } from '../../src/compiler/world/footprint';
import { createDressingClearance, dressingRoads } from '../../src/compiler/world/village/clearance';
import type { VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { type PlannedVillage } from '../../src/compiler/world/village/contract';
import type { DressingCtx } from '../../src/compiler/world/village/dressing';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadCore';

export const SIZE = 64;
export const CELL_SIZE = 0.5;
export const GRID_SIZE = SIZE / CELL_SIZE + 1;
export const GROUND_Y = 20;

const makeEnv = (): VillageTerrainEnv => {
  const n = GRID_SIZE * GRID_SIZE;
  const heights = new Float32Array(n).fill(GROUND_Y);
  const baseHeights = new Float32Array(n).fill(GROUND_Y);
  return {
    chunkSize: 32,
    heights,
    baseHeights,
    riverMask: new Float32Array(n),
    waterLevel: new Float32Array(n).fill(-10),
    lockedPads: new Uint8Array(n),
    roadMask: new Float32Array(n),
    roadSurface: new Uint8Array(n).fill(URBAN_ROAD_SURFACE_CODES.sidewalkPaver),
    gridSize: GRID_SIZE,
    size: SIZE,
    cellSize: CELL_SIZE,
    seaLevel: 0,
  };
};

export const yardLandUse = ({
  gridSize,
  size,
  cellSize,
}: Pick<VillageTerrainEnv, 'gridSize' | 'size' | 'cellSize'>) =>
  fullLandUse({
    gridSize,
    size,
    cellSize,
    // Code 1 = village_yard
    cells: new Uint8Array(gridSize * gridSize).fill(1),
  });

const makeVillage = (overrides?: Partial<PlannedVillage>): PlannedVillage => ({
  name: 'test_urban',
  span: {
    start: { offset: 0, line: 1, column: 1 },
    end: { offset: 0, line: 1, column: 1 },
  },
  at: [0, 0],
  radius: 28,
  safeZone: 28,
  theme: testThemes.modern_urban,
  plan: 'grid',
  center: 'none',
  dressing: 'high',
  tier: 'town',
  fortified: false,
  palette: 'concrete_glass',
  infill: false,
  plazaCenter: [0, 0],
  plazaRadius: 4,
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
  farmPlots: [],
  authoredRadius: 28,
  placement: { infillCandidates: 0, vacantLots: [] },
  anchors: [],
  blendWidth: 4,
  gradeWidth: 4,
  ...overrides,
});

export const makeCtx = (opts?: {
  readonly lanes?: readonly WorldCompiledLane[];
  readonly keepClear?: readonly PlacementBox[];
  readonly village?: Partial<PlannedVillage>;
}): DressingCtx => {
  const village = makeVillage(opts?.village);
  const lanes = opts?.lanes ?? [];
  const env = { ...makeEnv(), growth: testGrowth, kits: testKits };
  return {
    village,
    resolver: new PlacementResolver(env),
    env,
    lanes,
    roads: [],
    landUse: yardLandUse(env),
    ...createDressingClearance(
      village,
      lanes,
      dressingRoads(env, []),
      opts?.keepClear ?? [],
      [],
      testFixtures,
      testGrowth,
    ),
    masks: [],
    tally: new Map(),
    trees: {
      growth: testGrowth,
      available: ['urban_street_tree'],
      shrubs: false,
      file: 'test_urban.ashfox',
    },
  };
};
