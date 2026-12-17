import { testThemes } from './look';
import { compileVillageLanes } from '../../src/compiler/world/village/lanes';
import { testStructureCatalog } from './look';
import type { SourceSpan } from '../../src/project/source/contract';
import type { WorldCompiledLane, WorldCompiledRoad } from '../../src/compiler/world/contract';
import type { Xz, VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type StreetNode,
} from '../../src/compiler/world/village/contract';
import { surfaceIndexOf } from '../../src/compiler/world/roadCore';

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const COBBLE_SURFACE = surfaceIndexOf('cobble');
const STONE_SURFACE = surfaceIndexOf('stone');

const DUMMY_SPAN: SourceSpan = {
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
};

export const makeEnv = (gridSize: number, size: number): VillageTerrainEnv => {
  const cells = gridSize * gridSize;
  const heights = new Float32Array(cells).fill(12);
  return {
    chunkSize: 32,
    heights,
    baseHeights: Float32Array.from(heights),
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
    gridSize,
    size,
    cellSize: gridSize > 1 ? size / (gridSize - 1) : 1,
    seaLevel: 0,
  };
};

export const cloneEnv = (env: VillageTerrainEnv): VillageTerrainEnv => ({
  ...env,
  heights: Float32Array.from(env.heights),
  baseHeights: Float32Array.from(env.baseHeights),
  riverMask: Float32Array.from(env.riverMask),
  waterLevel: Float32Array.from(env.waterLevel),
  lockedPads: Uint8Array.from(env.lockedPads),
  roadMask: Float32Array.from(env.roadMask),
  roadSurface: Uint8Array.from(env.roadSurface),
});

export const paintRoadLine = (
  env: VillageTerrainEnv,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  halfWidth: number,
  maskVal: number,
  surface: number,
): void => {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) * 2));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    const cx = x0 + (x1 - x0) * t;
    const cz = z0 + (z1 - z0) * t;
    for (let dz = -halfWidth; dz <= halfWidth; dz += 1) {
      for (let dx = -halfWidth; dx <= halfWidth; dx += 1) {
        const idx = gridCellIndex(env, cx + dx, cz + dz);
        env.roadMask[idx] = maskVal;
        env.roadSurface[idx] = surface;
      }
    }
  }
};

const makeStreetGraph = (
  cx: number,
  cz: number,
  surface: number,
): { readonly nodes: readonly StreetNode[]; readonly edges: readonly StreetEdge[] } => {
  const arms = [
    ['north', 'ns_n', 'avenue', 5, cx, cz - 14],
    ['south', 'ns_s', 'avenue', 5, cx, cz + 14],
    ['east', 'ew_e', 'secondary', 4, cx + 14, cz],
    ['west', 'ew_w', 'secondary', 4, cx - 14, cz],
    ['northeast', 'diag_ne', 'secondary', 4, cx + 16, cz - 16],
  ] as const;
  const nodes: StreetNode[] = [
    { id: 'plaza', pos: [cx, cz], elevation: 12, kind: 'plaza' },
    ...arms.map(([id, , , , x, z]) => ({
      id,
      pos: [x, z] as const,
      elevation: 12,
      kind: 'gate' as const,
    })),
  ];
  const edges: StreetEdge[] = arms.map(([toId, id, rank, width, x, z]) => ({
    id,
    fromId: 'plaza',
    toId,
    rank,
    width,
    points: [
      [cx, cz],
      [x, z],
    ],
    surface,
    isStepped: false,
  }));
  return { nodes, edges };
};

const makeFixtureLanes = (
  regime: keyof typeof testThemes,
  cx: number,
  cz: number,
  edges: readonly StreetEdge[],
): readonly WorldCompiledLane[] => [
  ...edges.map((e) => ({
    id: e.id,
    rank: e.rank,
    isStepped: false,
    width: e.width,
    ...(regime === 'modern_urban' ? { sidewalkWidthM: 1.5, curbHeightM: 0.18 } : {}),
    points: e.points.map(([x, z]) => [x, 12, z] as const),
  })),
  {
    id: 'door_hall',
    rank: 'alley',
    isStepped: false,
    width: 2.4,
    targetAlias: 'hall',
    points: [
      [cx, 12, cz + 8],
      [cx + 4, 12, cz + 8],
    ],
  },
];

export const makeFixtureVillage = (
  regime: keyof typeof testThemes,
  cx: number,
  cz: number,
): {
  readonly village: PlannedVillage;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
} => {
  const surface = regime === 'modern_urban' ? ASPHALT_SURFACE : STONE_SURFACE;
  const graph = makeStreetGraph(cx, cz, surface);
  const village: PlannedVillage = {
    name: `test_${regime}`,
    span: DUMMY_SPAN,
    at: [cx, cz],
    radius: 22,
    safeZone: 26,
    theme: testThemes[regime],
    plan: regime === 'modern_urban' ? 'grid' : 'crossroads',
    center: regime === 'modern_urban' ? 'none' : 'well',
    dressing: 'low',
    tier: 'village',
    fortified: false,
    palette: regime === 'modern_urban' ? 'concrete_glass' : 'timber_stone',
    infill: false,
    plazaCenter: [cx, cz],
    plazaRadius: 7,
    plazaElevation: 12,
    mainAxisDeg: 0,
    streetGraph: { ...graph, perimeter: [], gates: [], vistaAxisDeg: 0, waterEdgePoints: [] },
    parcels: [],
    entries: [
      {
        placement: {
          settlement: `test_${regime}`,
          structure: 'tavern',
          building: testStructureCatalog.building([]),
          alias: 'hall',
          position: [cx + 9, 12, cz + 8],
          facingDeg: 270,
          padElevation: 12,
          maxClearanceDelta: 0,
          footprint: [8, 8],
          doorThreshold: [cx + 4, cz + 8],
        },
        doorThreshold: [cx + 4, cz + 8],
        span: DUMMY_SPAN,
      },
    ],
    retainingWalls: [],
    quays: [],
    farmPlots: [],
    authoredRadius: 22,
    placement: { infillCandidates: 0, vacantLots: [] },
    anchors: [],
    blendWidth: 4,
    gradeWidth: 4,
  };
  const lanes = makeFixtureLanes(regime, cx, cz, graph.edges);
  const roads: WorldCompiledRoad[] = [
    {
      name: 'highway',
      kind: 'road',
      width: 5,
      surface: regime === 'modern_urban' ? 'asphalt' : 'cobble',
      maxSlopeLimit: 0.3,
      actualMaxSlope: 0,
      points: [
        [cx - 24, 12, cz + 2],
        [cx, 12, cz + 2],
        [cx + 24, 12, cz + 2],
      ],
    },
    {
      name: 'diag_cross',
      kind: 'road',
      width: 4,
      surface: 'cobble',
      maxSlopeLimit: 0.3,
      actualMaxSlope: 0,
      points: [
        [cx + 12, 12, cz - 20],
        [cx + 16, 12, cz - 16],
        [cx + 20, 12, cz - 12],
      ],
    },
  ];
  return { village, lanes, roads };
};

export const compileStreetFixture = (
  points: readonly Xz[],
  width: number,
  env = makeEnv(33, 32),
) => {
  const { village } = makeFixtureVillage('medieval_town', 0, 0);
  const edge = { ...village.streetGraph.edges[0]!, surface: COBBLE_SURFACE, width, points };
  return compileVillageLanes(
    {
      ...village,
      entries: [],
      plazaCenter: [-200, -200],
      streetGraph: { ...village.streetGraph, edges: [edge] },
    },
    env,
    'street.ashfox',
  ).lanes[0]!;
};
