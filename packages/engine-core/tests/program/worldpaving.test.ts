import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { SourceSpan } from '../../src/project/source/contract';
import type {
  CivilRegime,
  WorldCompiledLane,
  WorldCompiledRoad,
} from '../../src/compiler/world/contract';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
} from '../../src/compiler/world/village/contract';
import { buildRoadCoreLock } from '../../src/compiler/world/village/curbing';
import { reassertVillagePlazaSurface } from '../../src/compiler/world/village/lanes';
import {
  ASPHALT_SURFACE,
  COBBLE_SURFACE,
  STONE_SURFACE,
  keepRoadway,
} from '../../src/compiler/world/village/paving';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';

const DUMMY_SPAN: SourceSpan = {
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 0, line: 1, column: 1 },
};

const bytesOf = (view: ArrayBufferView): Uint8Array =>
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

const sha256Of = (view: ArrayBufferView): string =>
  createHash('sha256').update(bytesOf(view)).digest('hex');

interface GoldenBufferDigests {
  readonly roadMaskSha256: string;
  readonly roadSurfaceSha256: string;
}

const assertGoldenBuffers = (
  roadMask: Float32Array,
  roadSurface: Uint8Array,
  golden: GoldenBufferDigests,
  label: string,
): void => {
  assert.equal(
    sha256Of(roadMask),
    golden.roadMaskSha256,
    `${label}: roadMask must be byte-identical to pre-change full-grid output`,
  );
  assert.equal(
    sha256Of(roadSurface),
    golden.roadSurfaceSha256,
    `${label}: roadSurface must be byte-identical to pre-change full-grid output`,
  );
};

const makeEnv = (gridSize: number, size: number): VillageTerrainEnv => {
  const cells = gridSize * gridSize;
  const heights = new Float32Array(cells).fill(12);
  return {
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

const cloneEnv = (env: VillageTerrainEnv): VillageTerrainEnv => ({
  ...env,
  heights: Float32Array.from(env.heights),
  baseHeights: Float32Array.from(env.baseHeights),
  riverMask: Float32Array.from(env.riverMask),
  waterLevel: Float32Array.from(env.waterLevel),
  lockedPads: Uint8Array.from(env.lockedPads),
  roadMask: Float32Array.from(env.roadMask),
  roadSurface: Uint8Array.from(env.roadSurface),
});

const paintRoadLine = (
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
  regime: CivilRegime,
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

const makeFixtureVillage = (
  regime: CivilRegime,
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
    regime,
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

const forbidSlice = (env: VillageTerrainEnv): void => {
  const fail = (): never => {
    throw new Error('Unexpected full-grid slice() on world pavement buffer');
  };
  Object.defineProperty(env.roadMask, 'slice', { value: fail, configurable: true });
  Object.defineProperty(env.roadSurface, 'slice', { value: fail, configurable: true });
};

const trackPavementAccess = (
  env: VillageTerrainEnv,
): {
  readonly tracked: VillageTerrainEnv;
  readonly stats: { reads: number; writes: number; maxDistSq: number };
} => {
  const stats = { reads: 0, writes: 0, maxDistSq: 0 };
  const recordIdx = (prop: string | symbol): void => {
    if (typeof prop !== 'string') return;
    const idx = Number(prop);
    if (!Number.isInteger(idx) || idx < 0) return;
    const gx = idx % env.gridSize;
    const gz = (idx - gx) / env.gridSize;
    const half = (env.gridSize - 1) * 0.5;
    stats.maxDistSq = Math.max(stats.maxDistSq, (gx - half) ** 2 + (gz - half) ** 2);
  };
  const wrap = <T extends Float32Array | Uint8Array>(arr: T): T =>
    new Proxy(arr, {
      get(target, prop, receiver) {
        if (prop === 'slice') {
          return () => {
            throw new Error('Unexpected full-grid slice() on world pavement buffer');
          };
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.reads += 1;
          recordIdx(prop);
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.writes += 1;
          recordIdx(prop);
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
  return {
    tracked: { ...env, roadMask: wrap(env.roadMask), roadSurface: wrap(env.roadSurface) },
    stats,
  };
};

// Frozen pre-change full-grid golden digests captured from origin/main before bounded keepRoadway.
const PRE_CHANGE_REPAVE_GOLDENS: Readonly<Record<string, GoldenBufferDigests>> = {
  'medieval-center': {
    roadMaskSha256: '544fb7b37e98d89f5811df72c3b995455b992b8a1af3d3894fbd5638c9d0e912',
    roadSurfaceSha256: '73ffe8e171b2a7e188b8c2a3c8b1d836f1c2d7008f89ec13e8b75dcf6d17c7e9',
  },
  'modern-center': {
    roadMaskSha256: '631a4f6e45e5075219fafa2ab3c78381182e62550d52659ef1d6268107d4612a',
    roadSurfaceSha256: 'dc2a5f16f258df413264616a75f3c3f31e262eb5a4192e290c202207e5c28732',
  },
  'medieval-corner-clipped': {
    roadMaskSha256: 'fd1cdae875d3573ba821658141564085413188c8eb0a2bcf8ccca04a30ca7698',
    roadSurfaceSha256: '2206d4689e3c153e02aed26eb6c4b6d819a8055b99d1ffea390306857f28b5bd',
  },
  'modern-corner-clipped': {
    roadMaskSha256: 'c58ff65dfe09f3e567aabb42a86106b629b3c5f09a0df3013e8fcdd94250eb6a',
    roadSurfaceSha256: 'ec5388db263a356e436012b22ce8d43f700cb2e90c1bd3f9584593b52cbc602f',
  },
};

const PRE_CHANGE_MULTI_VILLAGE_GOLDEN: GoldenBufferDigests = {
  roadMaskSha256: 'aca72e5d238b3ea85382ecbfeb953abc3acc6ea8637ddb542b952d6d398c479c',
  roadSurfaceSha256: 'e4204a563bc5d035f4db9b65599e8f113c4ef94fbefac976248f59018db8870b',
};

// 1. Bounded local access & zero full-grid slice() on a large world (257x257 = 66,049 cells).
for (const regime of ['medieval_town', 'modern_urban'] as const) {
  const baseEnv = makeEnv(257, 256);
  // Incoming local highway crossing the settlement at (0, 0) + distant road far away at (110, 110).
  const roadSurf = regime === 'modern_urban' ? ASPHALT_SURFACE : COBBLE_SURFACE;
  paintRoadLine(baseEnv, -24, 2, 24, 2, 2, 0.96, roadSurf);
  paintRoadLine(baseEnv, 96, 96, 120, 120, 2, 0.96, roadSurf);
  const { village, lanes, roads } = makeFixtureVillage(regime, 0, 0);
  const lock = buildRoadCoreLock(roads, baseEnv);

  const { tracked, stats } = trackPavementAccess(cloneEnv(baseEnv));
  const saved = keepRoadway(tracked, village, lanes);
  const captureReads = stats.reads;
  assert.ok(
    captureReads > 0 && captureReads < baseEnv.roadMask.length * 0.05,
    `${regime}: capture reads (${captureReads}) must scale with local footprint, not world area (${baseEnv.roadMask.length})`,
  );
  // Distant road at (110, 110) is > 130m from (0, 0); local capture must stay strictly local.
  assert.ok(
    Math.sqrt(stats.maxDistSq) < 40,
    `${regime}: capture touched cells too far from settlement (dist=${Math.sqrt(stats.maxDistSq).toFixed(1)})`,
  );

  // Overwrite cells locally and restore both without lock and with lock.
  stats.reads = 0;
  stats.writes = 0;
  const centerIdx = gridCellIndex(tracked, 0, 2);
  tracked.roadSurface[centerIdx] = URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  tracked.roadMask[centerIdx] = 0.5;
  saved.restore();
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(tracked.roadMask[centerIdx], 0.5, 'unlocked restore preserves roadMask');
  const unlockedWrites = stats.writes;
  assert.ok(
    unlockedWrites < 400,
    `${regime}: unlocked restore writes (${unlockedWrites}) must scale with local paved cells`,
  );

  stats.writes = 0;
  saved.restore(lock);
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(
    tracked.roadMask[centerIdx],
    Math.fround(0.96),
    'locked restore recovers original roadMask',
  );
  assert.ok(
    stats.writes < 400,
    `${regime}: locked restore writes (${stats.writes}) must scale with local locked paved cells`,
  );

  // Distant road cells must remain untouched and intact.
  const distantIdx = gridCellIndex(tracked, 110, 110);
  assert.equal(tracked.roadMask[distantIdx], Math.fround(0.96));
  assert.equal(tracked.roadSurface[distantIdx], roadSurf);
}

// 2. Byte-identical parity through the real reassertVillagePlazaSurface entry point against
// frozen pre-change full-grid golden buffers across medieval, modern_urban, and edge-clipped
// fixtures, including a diagonal lane intersecting a locked external road with original masks
// in [0.85, 0.94) near the capture boundary.
for (const [label, regime, cx, cz] of [
  ['medieval-center', 'medieval_town', 0, 0],
  ['modern-center', 'modern_urban', 0, 0],
  ['medieval-corner-clipped', 'medieval_town', 124, 124],
  ['modern-corner-clipped', 'modern_urban', -124, -124],
] as const) {
  const baseEnv = makeEnv(257, 256);
  const roadSurf = regime === 'modern_urban' ? ASPHALT_SURFACE : COBBLE_SURFACE;
  paintRoadLine(baseEnv, cx - 6, cz - 14, cx + 6, cz + 14, 1, 0.92, STONE_SURFACE);
  paintRoadLine(baseEnv, cx - 20, cz + 2, cx + 20, cz + 2, 2, 0.96, roadSurf);
  paintRoadLine(baseEnv, cx + 12, cz - 20, cx + 20, cz - 12, 2, 0.89, COBBLE_SURFACE);
  const { village, lanes, roads } = makeFixtureVillage(regime, cx, cz);

  const direct = cloneEnv(baseEnv);
  forbidSlice(direct);
  reassertVillagePlazaSurface(village, lanes, direct, roads);
  assertGoldenBuffers(
    direct.roadMask,
    direct.roadSurface,
    PRE_CHANGE_REPAVE_GOLDENS[label]!,
    label,
  );

  // Verify the diagonal-lane / locked-road intersection near the capture boundary (original mask
  // 0.89 in [0.85, 0.94), where paintStripIdx raises mask to 0.94 before restoration).
  if (cx === 0 && cz === 0) {
    const lock = buildRoadCoreLock(roads, baseEnv);
    const diagIdx = gridCellIndex(direct, cx + 17, cz - 15);
    assert.equal(lock[diagIdx], 1, `${label}: diagonal boundary cell must be road-core locked`);
    assert.equal(
      baseEnv.roadMask[diagIdx],
      Math.fround(0.89),
      `${label}: diagonal boundary cell starts in [0.85, 0.94)`,
    );
    assert.equal(
      direct.roadSurface[diagIdx],
      COBBLE_SURFACE,
      `${label}: diagonal boundary road surface restored`,
    );
    assert.equal(
      direct.roadMask[diagIdx],
      Math.fround(regime === 'modern_urban' ? 0.94 : 0.89),
      regime === 'modern_urban'
        ? `${label}: modern_urban strip stamp raises [0.85, 0.94) mask to 0.94`
        : `${label}: non-modern locked restore reverts [0.85, 0.94) mask from 0.94 back to 0.89`,
    );
  }
}

// 3. Empty-grid boundary safety: zero gridSize returns a safe no-op restore.
{
  const emptyEnv = makeEnv(0, 0);
  const { village, lanes } = makeFixtureVillage('medieval_town', 0, 0);
  const saved = keepRoadway(emptyEnv, village, lanes);
  saved.restore();
  saved.restore(new Uint8Array(0));
}

// 4. End-to-end multi-village compilation parity (medieval + modern_urban with external highways).
{
  const src = `ashfox 1
world paving_parity {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 256u; chunk_size = 64u; seed = 31; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 40; climate = temperate; blend = 16; }
  settlement old_town {
    at = (-48, -24);
    plan = crossroads;
    center = well;
    dressing = low;
    buildings { tavern as inn; timber_house; }
  }
  settlement metro_hub {
    at = (48, 24);
    radius = 44;
    tier = village;
    plan = grid;
    palette = concrete_glass;
    dressing = low;
    buildings { timber_house as tower; }
  }
  road trade_link { from = old_town; to = metro_hub; width = 6; max_slope = 0.3; surface = cobble; }
}`;
  const unit = parseWorldSource(src, 'paving_parity.ashfox');
  const sizes = { tavern: [12, 14, 10] as const, timber_house: [10, 12, 10] as const };
  const first = compileTestWorld(unit, sizes);
  const second = compileTestWorld(unit, sizes);
  assertGoldenBuffers(
    first.heightfield.roadMask,
    first.heightfield.roadSurface,
    PRE_CHANGE_MULTI_VILLAGE_GOLDEN,
    'multi-village compileTestWorld',
  );
  assert.equal(
    Buffer.compare(bytesOf(first.heightfield.roadMask), bytesOf(second.heightfield.roadMask)),
    0,
    'multi-village roadMask must be deterministic',
  );
  assert.equal(
    Buffer.compare(bytesOf(first.heightfield.roadSurface), bytesOf(second.heightfield.roadSurface)),
    0,
    'multi-village roadSurface must be deterministic',
  );
  assert.ok(
    first.heightfield.roadMask.some((v) => v >= 0.9),
    'multi-village world has paved roadways',
  );
}

console.log('worldpaving: ok');
