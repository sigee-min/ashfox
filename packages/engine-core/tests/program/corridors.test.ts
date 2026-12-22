import assert from 'node:assert/strict';
import { ROAD_SURFACES } from '../../../library/sdk/spec/roadSurfaces';
import {
  assertCorridorGradeFeasibility,
  buildCorridorSamples,
  contourBiasMultiplier,
  evaluateCorridorCrossSection,
  normalizeCorridorSection,
} from '../../src/compiler/world/corridor';
import {
  CLEARANCE_DECK,
  CLEARANCE_HARD_CORE,
  CLEARANCE_PAVED,
  corridorLevelsAt,
  isCorridorFloraCleared,
  markCorridorClearanceCell,
} from '../../src/compiler/world/corridorClearance';
import { applyCorridorCivilGrading } from '../../src/compiler/world/corridorGrade';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import {
  createRoadProfile,
  indexGradeDecks,
  stampRoadProfileSegment,
} from '../../src/compiler/world/roadGrade';
import { parseWorldSource } from '../../src/project/world';
import { CAMPUS_FILES, mountainCampusSource } from '../support/spatialCampus';
import { compileTestWorld } from '../support/world';

// 1. AC #1 locked-pad segment-order regression & exact tie determinism (no height unlock, slope conflict rejected).
const n = 33 * 33;
const f32 = (v = 0) => new Float32Array(n).fill(v);
const runLockedPad = (order: readonly ('near' | 'far')[], farY = 4) => {
  const heights = f32(4);
  const roadMask = f32(1);
  const roadSurface = new Uint8Array(n).fill(ROAD_SURFACES.stone.id);
  const lockedPads = new Uint8Array(n).fill(1);
  const ctx = {
    profile: createRoadProfile(ROAD_SURFACES.asphalt.id, 6, 0.5),
    roadTiles: {} as Record<
      number,
      { code: number; tile: string; verge?: 'curb' | 'drain' | 'none' }
    >,
    curbProfile: { height: 0.18, cells: {} as Record<number, number>, sections: {} },
    gradeTerrain: true,
    surfaceIndex: ROAD_SURFACES.asphalt.id,
    seaLevel: 0,
    heights,
    baseHeights: f32(4),
    roadMask,
    roadSurface,
    roadDist: f32(Infinity),
    roadSegIdx: new Int32Array(n).fill(-1),
    roadCoreY: f32(),
    riverMask: f32(),
    waterLevel: f32(-1e6),
    lockedPads,
    blocked: () => false,
    generation: 1,
    tags: new Uint32Array(n),
    decksAt: indexGradeDecks([]),
    gridSize: 33,
    size: 16,
    cellSize: 0.5,
  };
  const cell = 16 * 33 + 16; // world (0, 0)
  for (const tag of order) {
    const isNear = tag === 'near';
    const z = isNear ? 1 : 2;
    const y = isNear ? 4 : farY;
    const seg = isNear ? 1 : 2;
    const surface = isNear ? ROAD_SURFACES.cobble.id : ROAD_SURFACES.asphalt.id;
    const profile = createRoadProfile(surface, 6, 0.5);
    const tile = isNear ? 'near_tile' : 'far_tile';
    const section = {
      surfaceClass: (isNear ? 'cobble' : 'asphalt') as 'cobble' | 'asphalt',
      customCore: true,
      code: surface,
      width: 6,
      wear: 0,
      lanes: [{ use: 'drive' as const, width: 6, offset: 0, surface: tile }],
      edge: { kind: 'curb' as const, height: isNear ? 0.2 : 0.35, surface: tile },
    };
    stampRoadProfileSegment([-4, y, z], [4, y, z], seg, {
      ...ctx,
      profile,
      section,
      surfaceIndex: surface,
    });
  }
  return {
    surface: roadSurface[cell]!,
    tile: ctx.roadTiles[cell]?.tile,
    dist: ctx.roadDist[cell]!,
    seg: ctx.roadSegIdx[cell]!,
    height: heights[cell]!,
  };
};
for (const order of [
  ['near', 'far'],
  ['far', 'near'],
] as const) {
  const r = runLockedPad(order);
  assert.deepEqual(
    [r.surface, r.tile, r.dist, r.seg, r.height],
    [ROAD_SURFACES.cobble.id, 'near_tile', 1, 1, 4],
    order.join(),
  );
}
const conflict = runLockedPad(['far', 'near'], 6);
assert.deepEqual(
  [conflict.surface, conflict.tile, conflict.dist, conflict.height],
  [ROAD_SURFACES.cobble.id, 'near_tile', 1, 4],
);

// 2. Direct vs generated cross-section parity + contour bias monotonicity + grade_mode feasibility bounds.
const sec = normalizeCorridorSection(ROAD_SURFACES.asphalt.id, 6, 0.5);
assert.deepEqual(
  evaluateCorridorCrossSection(0, 10, sec, 0, undefined, undefined, 0, 0, 10),
  evaluateCorridorCrossSection(
    0,
    10,
    createRoadProfile(ROAD_SURFACES.asphalt.id, 6, 0.5),
    0,
    undefined,
    undefined,
    0,
    0,
    10,
  ),
);
assert.ok(contourBiasMultiplier(1, 3, 5) > contourBiasMultiplier(0, 3, 5));
const badModes: readonly [Parameters<typeof assertCorridorGradeFeasibility>[0], RegExp][] = [
  [
    {
      corridorId: 'c',
      gradeMode: 'cut',
      samples: buildCorridorSamples([
        [0, 0, 0],
        [4, 0, 0],
      ]),
      rawElevationAt: () => 8,
      maxSlope: 0.4,
    },
    /cut depth/,
  ],
  [
    {
      corridorId: 'f',
      gradeMode: 'fill',
      samples: buildCorridorSamples([
        [0, 10, 0],
        [4, 10, 0],
      ]),
      rawElevationAt: () => 2,
      maxSlope: 0.4,
    },
    /fill height/,
  ],
  [
    {
      corridorId: 's',
      gradeMode: 'stairs',
      samples: buildCorridorSamples([
        [0, 0, 0],
        [2, 2, 0],
      ]),
      rawElevationAt: () => 0,
      maxSlope: 1,
    },
    /stair riser/,
  ],
  [
    {
      corridorId: 'b',
      gradeMode: 'bridge',
      samples: buildCorridorSamples([
        [0, 5, 0],
        [4, 5, 0],
      ]),
      rawElevationAt: () => 4,
      maxSlope: 0.3,
      bridgeSpanM: 10,
      bridgeHeadroomM: 1,
    },
    /headroom/,
  ],
];
for (const [inp, re] of badModes) assert.throws(() => assertCorridorGradeFeasibility(inp), re);

// 3. Normal compile path consumes S1 road options; S3/S4 (incl. settlement contour_bias) still fail at source.
const compileCampus = (opts: Parameters<typeof mountainCampusSource>[0]) =>
  compileTestWorld(parseWorldSource(mountainCampusSource(opts), 'campus.ashfox'), CAMPUS_FILES);
const flat = compileCampus({
  roadExtra: 'contour_bias = 0; grade_mode = retaining; clearance_mask = [flora];',
});
const contoured = compileCampus({
  roadExtra: 'contour_bias = 1; grade_mode = cut; clearance_mask = [flora];',
});
assert.ok(flat.roads.length > 0 && contoured.roads.length > 0);
assert.throws(
  () => compileCampus({ roadExtra: 'grade_mode = bridge;' }),
  /requires a declared bridge/,
);
const [lo, hi] = [0, 0.95].map((b) =>
  compileCampus({
    roadExtra: 'contour_bias = 0;',
    flatten: `contour_bias = ${b}; subdivision = grid; spacing = 1m; setbacks = (1, 1, 2); parcel_area = (40, 360); frontage_bounds = (5, 36); uses = [civic, plaza, dwelling];`,
  }),
);
const bias = (w: typeof lo) => w!.source.settlements[0]?.recipe?.contourBias;
const th = lo!.settlements[0]?.theme;
assert.deepEqual([bias(lo), bias(hi)], [0, 0.95]);
assert.ok(th?.subdivision === 'grid' && th.uses?.includes('plaza'));
assert.notDeepEqual(lo!.roads[0]?.points, contoured.roads[0]?.points);
assert.deepEqual(lo!.roads[0]?.points, hi!.roads[0]?.points);
const mixedS3 = compileTestWorld(
  parseWorldSource(
    mountainCampusSource({
      roadExtra: 'contour_bias = 0.5;',
      flatten: 'contour_bias = 0.6; subdivision = obb; axis_weights = (1.4, 1);',
    }).replace(
      'avoid = [settlements, roads, water, cliffs];',
      'avoid = [settlements];\n    corridor_band = (2, 16);',
    ),
    'mixed_s3.ashfox',
  ),
  CAMPUS_FILES,
);
const hf3 = mixedS3.heightfield;
assert.ok(
  mixedS3.scatters.length > 0 &&
    mixedS3.scatters.every(
      (s) =>
        !isCorridorFloraCleared(hf3.roadMask, worldGridIndex(hf3, s.position[0], s.position[2])),
    ),
);
assert.ok(
  mixedS3.scatters.every(({ position: [x, , z] }) =>
    (mixedS3.settlements[0]!.village?.parcels ?? []).every(
      (l) => Math.hypot(x - l.center[0], z - l.center[1]) >= Math.min(l.width, l.depth) * 0.45,
    ),
  ),
);

// 4. Two crossing levels stay separated + spiky hillside S2 civil filter preserves hard core & exterior.
const grid = { gridSize: 33, size: 32, cellSize: 1 };
const base = new Float32Array(grid.gridSize * grid.gridSize);
const mask = new Float32Array(base.length);
for (let gz = 0; gz < 33; gz++) {
  for (let gx = 0; gx < 33; gx++) {
    base[gz * 33 + gx] = 10 + 0.2 * (gx - 16) + ((gx + gz) & 1 ? 1.5 : -1.5);
  }
}
const core = 16 * 33 + 16;
mask[core] = 1;
markCorridorClearanceCell(mask, core, CLEARANCE_PAVED | CLEARANCE_HARD_CORE, 10, 'road:a', [
  'flora',
]);
markCorridorClearanceCell(mask, core, CLEARANCE_DECK, 18, 'bridge:b');
assert.equal(isCorridorFloraCleared(mask, core), true);
assert.deepEqual(
  corridorLevelsAt(mask, core).map((e) => e.level),
  [10, 18],
);
const req = {
  id: 'a',
  width: 2,
  noiseDamp: 0.9,
  smoothRadius: 3,
  falloffRadius: 5,
  retainingThreshold: 2,
  edgeBlend: 'quintic' as const,
  points: [
    [-10, 10, 0],
    [10, 10, 0],
  ] as const,
};
assert.deepEqual(
  applyCorridorCivilGrading(base, grid, mask, [{ ...req, noiseDamp: 0 }]).heights,
  base,
);
const smooth = applyCorridorCivilGrading(base, grid, mask, [req]);
assert.equal(smooth.heights[core], base[core]);
assert.equal(smooth.heights[0], base[0]);
assert.ok(smooth.touched[19 * 33 + 16] === 1);
console.log('corridors tests ok');
