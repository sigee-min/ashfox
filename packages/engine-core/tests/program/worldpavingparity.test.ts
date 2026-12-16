import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { WorldCompiledLane } from '../../src/compiler/world/contract';
import { distToPolyline2d } from '../../src/compiler/world/landUse';
import { gridCellIndex, type VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { buildRoadCoreLock } from '../../src/compiler/world/village/curbing';
import { reassertVillagePlazaSurface } from '../../src/compiler/world/village/lanes';
import {
  ASPHALT_SURFACE,
  COBBLE_SURFACE,
  GRAVEL_SURFACE,
  laneSurfaceOf,
  repaveStreetOrder,
  STONE_SURFACE,
} from '../../src/compiler/world/village/paving';
import { parseWorldSource } from '../../src/project/world';
import { shelter, compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import {
  compileStreetFixture,
  cloneEnv,
  makeEnv,
  makeFixtureVillage,
  paintRoadLine,
} from '../support/worldpaving';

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

const forbidSlice = (env: VillageTerrainEnv): void => {
  const fail = (): never => {
    throw new Error('Unexpected full-grid slice() on world pavement buffer');
  };
  Object.defineProperty(env.roadMask, 'slice', { value: fail, configurable: true });
  Object.defineProperty(env.roadSurface, 'slice', { value: fail, configurable: true });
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
  // Reseeded for #2604: village hash2d unified onto math/noise.ts; verified with matched WebGL2 renders.
  roadMaskSha256: '2098704a990180386565d9a3f9ab3cf1f4776f56df92e862ff99f74a85a2ecb7',
  roadSurfaceSha256: '59fc5ad7a50424a16801b6c882cfe71a94b61b3d7777379b50cbc86c4bc9118a',
};

// Byte-identical parity through the real reassertVillagePlazaSurface entry point against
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
  const lock = buildRoadCoreLock(roads, baseEnv);
  reassertVillagePlazaSurface(village, lanes, direct, lock);
  assertGoldenBuffers(
    direct.roadMask,
    direct.roadSurface,
    PRE_CHANGE_REPAVE_GOLDENS[label]!,
    label,
  );

  // Verify the diagonal-lane / locked-road intersection near the capture boundary (original mask
  // 0.89 in [0.85, 0.94), where paintStripIdx raises mask to 0.94 before restoration).
  if (cx === 0 && cz === 0) {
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

// End-to-end multi-village compilation parity (medieval + modern_urban with external highways).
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
  const files = {
    'structures/tavern.ashfox': shelter('tavern', 12, 14, 10),
    'structures/timber_house.ashfox': shelter('timber_house', 10, 12, 10),
  };
  const first = compileTestWorld(unit, files);
  // Seed 31, reseeded for #2604 after unifying village hash2d onto math/noise.ts.
  assert.equal(
    sha256Of(first.heightfield.heights),
    '58f5beb1fc072beb36522d4db915a33c051988395397285ff61f15e506e608de',
  );
  const empty = compileTestWorld({ ...unit, roads: [] }, files);
  assert.equal(
    sha256Of(empty.heightfield.heights),
    '6a421a7dcfd8f91b47079d874214e0711a0732cccd2205ada45672ac1eef00a4',
  );
  assertGoldenBuffers(
    empty.heightfield.roadMask,
    empty.heightfield.roadSurface,
    {
      roadMaskSha256: 'f4d59cde3bc2ba9aefb672d25430da9e40e1fce3f622989cb23fb6262eacfd13',
      roadSurfaceSha256: '97c7b5761f4a7ecce00cf94a36990231474827c0d8f702876431bc4050a82057',
    },
    'multi-village without roads',
  );
  const second = compileTestWorld(unit, files);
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

const makeDenseLine = (
  x0: number,
  z0: number,
  x1: number,
  z1: number,
): [number, number, number][] => {
  const steps = Math.max(1, Math.round(Math.hypot(x1 - x0, z1 - z0)));
  return Array.from({ length: steps + 1 }, (_, i) => [
    Math.round(x0 + ((x1 - x0) * i) / steps),
    12,
    Math.round(z0 + ((z1 - z0) * i) / steps),
  ]);
};

// Before indexing, each vertex's samples were checked against the entire polyline.
const repaveBaseline = (
  village: ReturnType<typeof makeFixtureVillage>['village'],
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const ordered = lanes
    .filter((l) => l.targetAlias === undefined)
    .sort((a, b) => Number(a.rank === 'avenue') - Number(b.rank === 'avenue'));
  for (const lane of ordered) {
    const surface = laneSurfaceOf(village, lane);
    const halfWidth = lane.width * 0.5;
    const reach = Math.ceil(halfWidth);
    for (const [px, , pz] of lane.points) {
      for (let dz = -reach; dz <= reach; dz += env.cellSize) {
        for (let dx = -reach; dx <= reach; dx += env.cellSize) {
          const idx = gridCellIndex(env, px + dx, pz + dz);
          if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
          if (distToPolyline2d(px + dx, pz + dz, lane.points) > halfWidth) continue;
          env.roadSurface[idx] = surface;
        }
      }
    }
  }
};

// Compare the junction at both 1 m and 2 m cells in a 64 m chunk.
for (const quads of [64, 32]) {
  const env = makeEnv(quads + 1, 64);
  env.roadMask.fill(0.94);
  env.roadSurface.fill(GRAVEL_SURFACE);
  env.roadMask[gridCellIndex(env, 0, 0)] = 0.89;
  const buildingsMask = new Uint8Array(env.roadMask.length);
  buildingsMask[gridCellIndex(env, 4, 0)] = 1;
  const { village } = makeFixtureVillage('medieval_town', 0, 0);
  const lanes: readonly WorldCompiledLane[] = [
    {
      id: 'avenue_cross',
      rank: 'avenue',
      isStepped: false,
      width: 4.5,
      points: makeDenseLine(-18, 0, 18, 0),
    },
    {
      id: 'secondary_cross',
      rank: 'secondary',
      isStepped: false,
      width: 4,
      points: makeDenseLine(0, -14, 0, 14),
    },
    {
      id: 'bent_side',
      rank: 'secondary',
      isStepped: false,
      width: 4,
      points: [...makeDenseLine(6, -16, 12, -8), [20, 12, 14]],
    },
    {
      id: 'fractional_clipped',
      rank: 'avenue',
      isStepped: false,
      width: 4.5,
      points: [
        [30.4, 12, -30.6],
        [33.6, 12, -33.2],
        [27.8, 12, -27.2],
      ],
    },
    { id: 'singleton', rank: 'secondary', isStepped: false, width: 3, points: [[16, 12, -16]] },
    { id: 'empty', rank: 'avenue', isStepped: false, width: 4, points: [] },
    {
      id: 'door_path',
      rank: 'alley',
      isStepped: false,
      width: 3,
      targetAlias: 'hall',
      points: makeDenseLine(0, -10, 0, 10),
    },
  ];
  const refEnv = cloneEnv(env);
  repaveStreetOrder(village, lanes, env, buildingsMask);
  repaveBaseline(village, lanes, refEnv, buildingsMask);
  assert.deepEqual(env.roadSurface, refEnv.roadSurface, `repave parity at ${quads} chunk quads`);
  assert.equal(env.roadSurface[gridCellIndex(env, 0, 0)], GRAVEL_SURFACE, 'mask < 0.9 preserved');
  assert.equal(
    env.roadSurface[gridCellIndex(env, 4, 0)],
    GRAVEL_SURFACE,
    'building cell preserved',
  );
  assert.equal(
    env.roadSurface[gridCellIndex(env, 0, 2)],
    STONE_SURFACE,
    'avenue takes precedence where its samples reach the crossing',
  );
  // At 2 m spacing, the avenue samples z = -3, -1, 1, 3. The in-range samples round to 0 and 2.
  assert.equal(
    env.roadSurface[gridCellIndex(env, 0, -2)],
    quads === 32 ? COBBLE_SURFACE : STONE_SURFACE,
    'secondary cobble survives at z = -2 only on the coarse grid',
  );
}

// Near-linear scaling with polyline length at fixed width (no O(P^2) full-polyline scan).
{
  const measureRepave = (
    pointCount: number,
  ): { readonly pointReads: number; readonly maskReads: number } => {
    const env = makeEnv(257, 256);
    env.roadMask.fill(0.94);
    env.roadSurface.fill(GRAVEL_SURFACE);
    const buildingsMask = new Uint8Array(env.roadMask.length);
    const { village } = makeFixtureVillage('medieval_town', 0, 0);
    let pointReads = 0;
    const points = Array.from({ length: pointCount }, (_, i) => {
      const point: [number, number, number] = [-100 + i, 12, i % 4 === 0 ? 1 : 0];
      return new Proxy(point, {
        get(target, prop, receiver) {
          if (prop === '0' || prop === '2') pointReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    });
    let maskReads = 0;
    const roadMask = new Proxy(env.roadMask, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) maskReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const lane: WorldCompiledLane = {
      id: `long_${pointCount}`,
      rank: 'avenue',
      isStepped: false,
      width: 4,
      points,
    };
    repaveStreetOrder(village, [lane], { ...env, roadMask }, buildingsMask);
    return { pointReads, maskReads };
  };

  const shortRun = measureRepave(20);
  const longRun = measureRepave(160);
  const pointRatio = longRun.pointReads / shortRun.pointReads;
  const maskRatio = longRun.maskReads / shortRun.maskReads;
  assert.ok(
    pointRatio < 12,
    `8x longer lane must scale linearly in polyline reads, got ${pointRatio.toFixed(2)}x (${shortRun.pointReads} -> ${longRun.pointReads})`,
  );
  assert.ok(
    maskRatio < 12,
    `8x longer lane must scale linearly in grid reads, got ${maskRatio.toFixed(2)}x (${shortRun.maskReads} -> ${longRun.maskReads})`,
  );
}

// The crossing lane makes the avenue's corner samples eligible even though they miss.
const measureOverlappingRepave = (
  points: WorldCompiledLane['points'],
  { width = 4, extraHitX }: { width?: number; extraHitX?: number } = {},
): number => {
  const env = makeEnv(17, 16);
  const { village } = makeFixtureVillage('medieval_town', 0, 0);
  const buildingsMask = new Uint8Array(env.roadMask.length);
  paintRoadLine(env, -3, 2, 3, 2, 1, 0.94, COBBLE_SURFACE);
  const lanes: readonly WorldCompiledLane[] = [
    {
      id: 'crossing',
      rank: 'secondary',
      width: 2,
      points: makeDenseLine(-3, 2, 3, 2),
    },
    {
      id: 'doubled_back',
      rank: 'avenue',
      width,
      points,
    },
  ];
  const refEnv = cloneEnv(env);
  repaveBaseline(village, lanes, refEnv, buildingsMask);
  let checks = 0;
  const hypot = Math.hypot;
  Math.hypot = (...values) => {
    checks += 1;
    return hypot(...values);
  };
  try {
    repaveStreetOrder(village, lanes, env, buildingsMask);
  } finally {
    Math.hypot = hypot;
  }
  const miss = gridCellIndex(env, -2, 2);
  assert.ok(env.roadMask[miss]! >= 0.9, 'crossing makes the missed corner eligible');
  assert.equal(env.roadSurface[miss], COBBLE_SURFACE, 'eligible miss keeps the crossing surface');
  assert.equal(
    env.roadSurface[gridCellIndex(env, 0, 2)],
    STONE_SURFACE,
    'avenue still repaves an eligible hit',
  );
  if (extraHitX !== undefined) {
    assert.equal(
      env.roadSurface[gridCellIndex(env, extraHitX, 2)],
      STONE_SURFACE,
      'a later sample can cover the cell after the first sample misses',
    );
  }
  assert.deepEqual(env.roadSurface, refEnv.roadSurface, 'overlapping lane matches baseline');
  assert.deepEqual(bytesOf(env.roadMask), bytesOf(refEnv.roadMask));
  return checks;
};

const diagonalPoints = (count: number): WorldCompiledLane['points'] =>
  Array.from({ length: count }, (_, i) => [i % 2, 12, i % 2]);
const shortOverlapping = measureOverlappingRepave(diagonalPoints(20));
const longOverlapping = measureOverlappingRepave(diagonalPoints(160));
assert.ok(
  shortOverlapping > 0 && longOverlapping <= shortOverlapping * 8,
  `8x more overlapping points must scale at most linearly in distance checks (${shortOverlapping} -> ${longOverlapping})`,
);

// Every avenue vertex contributes a distinct (-2, +2) sample to the same missed 1 m cell.
const fractionalPoints = (count: number): WorldCompiledLane['points'] =>
  Array.from({ length: count }, (_, i) => [(i + 1) / (8 * (count + 1)), 12, 0]);
const sparseFractional = measureOverlappingRepave(fractionalPoints(32));
const denseFractional = measureOverlappingRepave(fractionalPoints(64));
assert.ok(
  sparseFractional > 0 && denseFractional <= 2.2 * sparseFractional,
  `2x more distinct overlapping points must scale linearly in distance checks (${sparseFractional} -> ${denseFractional})`,
);

// The cell's overall bounds reach the diagonal, but each (-2, +2) sample misses.
const measureFractionalDiagonal = (count: number): number => {
  const points: WorldCompiledLane['points'] = Array.from({ length: count }, (_, i) => {
    const t = (i / (count - 1) - 0.5) * 0.25;
    return [t, 12, t];
  });
  return measureOverlappingRepave(points, { width: 5.5 });
};
const sparseDiagonal = measureFractionalDiagonal(32);
const denseDiagonal = measureFractionalDiagonal(256);
assert.ok(
  sparseDiagonal > 0 && denseDiagonal <= 10 * sparseDiagonal,
  `8x more diagonal points must scale near-linearly in distance checks (${sparseDiagonal} -> ${denseDiagonal})`,
);

// The (-1, +2) samples of the first two vertices round to the same cell. Only the second hits.
measureOverlappingRepave(
  [
    [0, 12, 0],
    [0.4, 12, -0.4],
    [0.4, 12, 0.4],
  ],
  { extraHitX: -1 },
);

// Round 5 of #1285. Every unfiltered (-2,+2) sample misses the nearly tangent avenue.
const h = 2 ** -20;
const width = 2 * (Math.sqrt(8) - h / 4);
const counts = [32, 256, 2048].map((length) => {
  const samples = Array.from({ length }, (_, i) => [i * h, i * h] as const);
  const { points } = compileStreetFixture(samples, width);
  assert.deepEqual(
    points.map(([x, , z]) => [x, z]),
    [samples[0], samples[length - 1]],
  );
  return measureOverlappingRepave(points, { width });
});
assert.ok(counts[0]! > 0 && Math.max(...counts) <= 2 * counts[0]!, counts.join(', '));
console.log('worldpavingparity: ok', counts);
