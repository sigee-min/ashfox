import '../support/waterjoins';
import { resolveTriangleWaterBody } from '../../src/export/targets/gltf/world/worldWaterBody';
import { computeFloodFloorGrid } from '../../src/compiler/world/hydroSite';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileHydrology } from '../../src/compiler/world/hydrology';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { waterSurface } from '../../src/compiler/world/waterSurface';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  fillDownsampledColumnScratch,
  type RegionDownsample,
} from '../../src/export/targets/gltf/world/worldPyramid';
import {
  columnGridIndex,
  ensureChunkColumnScratch,
  sampleVoxelColumnWater,
  WATER_FLUSH_OFFSET,
} from '../../src/export/targets/gltf/world/worldColumns';
import { sampleMarineBlend } from '../../src/export/targets/gltf/world/worldWaterHalo';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import type { GreedyMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { worldHorizonStep } from '../../src/project/world/limits';
import { decodePrimitive, parseGlb } from '../support/glb';
import {
  assertGlbWindingMatchesNormals,
  assertWindingMatchesNormals,
  findWindingConflicts,
  readMeshWorldPositions,
  unpackWaterDepth,
  windingDecoderReady,
} from '../support/winding';
import { compileWithStdLook } from '../support/look';

const quickWorld = (id: string, body: string): WorldProduct =>
  compileWithStdLook(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));

const FLAT =
  'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }';

/** A flat world whose every column has terrain `height` and raw water level `water`. */
const uniformWorld = (height: number, water: number): WorldProduct => {
  const base = quickWorld('water_flat', FLAT);
  const hf = base.heightfield;
  return {
    ...base,
    heightfield: {
      ...hf,
      heights: new Float32Array(hf.heights.length).fill(height),
      waterLevel: new Float32Array(hf.waterLevel.length).fill(water),
      riverMask: new Float32Array(hf.riverMask.length),
    },
  };
};

interface Quad {
  readonly normal: readonly [number, number, number];
  readonly ys: readonly number[];
}

const quadsOf = (buf: GreedyMeshBuffers): Quad[] => {
  const quads: Quad[] = [];
  for (let v = 0; v < buf.positions.length / 3; v += 4) {
    quads.push({
      normal: [buf.normals[v * 3]!, buf.normals[v * 3 + 1]!, buf.normals[v * 3 + 2]!],
      ys: [0, 1, 2, 3].map((k) => buf.positions[(v + k) * 3 + 1]!),
    });
  }
  return quads;
};

// Flush 7/8-block water rule: raw water more than 0.05 above the quantized top is wet, and its
// surface snaps onto the flush k + 0.88m grid (dryShoreBlockTop - 0.12m).
const runQuantizationChecks = (): void => {
  const sample = (h: number, w: number) => {
    const { height, waterLevel } = sampleVoxelColumnWater(uniformWorld(h, w), 0, 0);
    return { height, waterLevel };
  };
  assert.deepEqual(sample(5, 5.06), { height: 5, waterLevel: 5.88 }, 'film lifted to 7/8 block');
  assert.equal(sample(5, 5.3).waterLevel, 5.88, 'quantized to flush 7/8 block, never below raw');
  assert.ok(sample(5, 5.04).waterLevel < 5, 'raw water within 0.05 of the top is dry');
  const shallow = uniformWorld(5, 5.06);
  const mesh = buildVoxelRegionMesh(shallow, -32, -32, 64, 1);
  const water = quadsOf(mesh.water!);
  assert.ok(water.length > 0);
  for (const q of water.filter((w) => w.normal[1] > 0.5)) {
    for (const y of q.ys)
      assert.ok(Math.abs(y - 5.88) < 1e-4, `water surface sits at 5.88 (got ${y})`);
  }
};

// #R2-2: welded cells at distinct levels do not smooth together when smoothRivers=false; the step gets a riser.
const runStepChecks = (): void => {
  const highDry = uniformWorld(3, 0);
  const levels = new Float32Array([1, 1.25, 1, 1.25]);
  const buf = emitWaterSurfaceFromArrays(
    highDry,
    new Float32Array(4),
    levels,
    2,
    -1,
    -1,
    1,
    undefined,
    false,
  )!;
  const quads = quadsOf(buf);
  const tops = quads.filter((q) => q.normal[1] > 0.5);
  assert.equal(tops.length, 4, 'welded grid emits 1 quad per wet cell without T-junctions');
  assert.equal(tops.filter((q) => q.ys.every((y) => y === 1)).length, 2);
  assert.equal(tops.filter((q) => q.ys.every((y) => y === 1.25)).length, 2);
  const risers = quads.filter((q) => q.normal[1] === 0);
  assert.equal(risers.length, 2, 'one riser per row where the level steps down');
  for (const r of risers) {
    assert.deepEqual(r.normal, [-1, 0, 0]);
    assert.deepEqual([...r.ys].sort(), [1, 1, 1.25, 1.25]);
  }
  assertWindingMatchesNormals(buf, 'stepped water');

  // A dry neighbour whose terrain sits below the level closes the water side down to own terrain.
  const lowDry = uniformWorld(-5, -10);
  const pool = emitWaterSurfaceFromArrays(
    lowDry,
    new Float32Array([0]),
    new Float32Array([2]),
    1,
    0,
    0,
    1,
  )!;
  const walls = quadsOf(pool).filter((q) => q.normal[1] === 0);
  assert.equal(walls.length, 4);
  for (const w of walls) assert.deepEqual([...w.ys].sort(), [0, 0, 2, 2]);
  assertWindingMatchesNormals(pool, 'pool walls');
};

// Welded LOD0/LOD1 grid preserves shore depth=0 and interior depth>=3.5m without T-junctions.
const runChunkShoreChecks = (): void => {
  const dryAround = uniformWorld(3, 0);
  const n = 4;
  const deepBuf = emitWaterSurfaceFromArrays(
    dryAround,
    new Float32Array(n * n),
    new Float32Array(n * n).fill(5),
    n,
    -2,
    -2,
    1,
  )!;
  const deepTops = quadsOf(deepBuf).filter((q) => q.normal[1] > 0.5);
  assert.equal(deepTops.length, n * n, 'LOD0/LOD1 emits welded grid cells with zero T-junctions');
  const depths = (deepBuf.depth ?? []).map((d) => unpackWaterDepth(d).depth);
  assert.ok(
    depths.some((d) => d === 0),
    'dry shore corners encode depth=0',
  );
  assert.ok(
    depths.some((d) => d >= 3.5),
    'deep interior corners encode depth>=3.5',
  );
  assert.equal(deepBuf.colors.length, 0, 'water omits vertex color stream');
};

// Volumetric 3D cascade chutes wind with outward normals in every direction.
const runWaterfallWindingChecks = (): void => {
  const base = uniformWorld(-5, -10);
  for (const direction of [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
    [Math.SQRT1_2, Math.SQRT1_2],
  ] as const) {
    const product: WorldProduct = {
      ...base,
      waterfalls: [
        {
          id: 'wf',
          riverId: 'r',
          top: [0.5, 10, 0.5],
          bottom: [0.5 + direction[0] * 2, 0, 0.5 + direction[1] * 2],
          width: 2,
          drop: 10,
          direction,
        },
      ],
    };
    const buf = emitWaterSurfaceFromArrays(
      product,
      new Float32Array([0]),
      new Float32Array([-1e6]),
      1,
      0,
      0,
      1,
    )!;
    assert.ok(buf.indices.length >= 60, `parabolic cascade manifold ${direction.join(',')}`);
    assert.ok(
      buf.cascade && buf.cascade.length === buf.positions.length,
      `cascade attribute present ${direction.join(',')}`,
    );
    let [maxCrest, maxFall, maxImpact] = [0, 0, 0];
    for (let i = 0; i < buf.cascade.length; i += 3) {
      maxCrest = Math.max(maxCrest, buf.cascade[i]!);
      maxFall = Math.max(maxFall, buf.cascade[i + 1]!);
      maxImpact = Math.max(maxImpact, buf.cascade[i + 2]!);
    }
    assert.ok(
      maxCrest > 0.9 && maxFall > 0.9 && maxImpact > 0.9,
      'cascade crest/fall/impact masks',
    );
    assert.deepEqual(findWindingConflicts(buf), [], `waterfall ${direction.join(',')}`);
  }
  // Greedy run-merged cliff cascades: 4 contiguous wet drop cells merge with 0 internal cheeks
  const ledgeLevels = new Float32Array([8, 8, 8, 8, 8, 8, 8, 8, 2, 2, 2, 2, 2, 2, 2, 2]);
  const ledgeHeights = new Float32Array([
    6.5, 6.5, 6.5, 6.5, 6.5, 6.5, 6.5, 6.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5,
  ]);
  const merged = emitWaterSurfaceFromArrays(base, ledgeHeights, ledgeLevels, 4, 0, 0, 1)!;
  let cheekTris = 0;
  let internalCheeks = 0;
  let impactVerts = 0;
  for (let t = 0; t < merged.indices.length; t += 3) {
    const a = merged.indices[t]!;
    const nx = Math.abs(merged.normals[a * 3]!);
    const fall = merged.cascade?.[a * 3 + 1] ?? 0;
    if (nx > 0.99 && Math.abs(merged.normals[a * 3 + 1]!) < 0.01 && fall > 0.05) {
      cheekTris += 1;
      const xPos = merged.positions[a * 3]!;
      if (xPos > 0.1 && xPos < 3.9) internalCheeks += 1;
    }
  }
  for (let i = 2; i < (merged.cascade?.length ?? 0); i += 3) {
    if (merged.cascade![i]! > 0.05) impactVerts += 1;
  }
  assert.equal(internalCheeks, 0, '0 internal cheek triangles between adjacent wet drop cells');
  assert.equal(cheekTris, 8, '4-cell merged cliff cascade emits only 2 end cheeks (4 tris each)');
  assert.ok(impactVerts > 4, 'plunge-pool boil impactMask stamps lower receiving pool');
  let minCascadeY = Infinity;
  let maxCascadeCrestY = -Infinity;
  for (let v = 0; v < merged.positions.length / 3; v += 1) {
    const crest = merged.cascade?.[v * 3] ?? 0;
    const fall = merged.cascade?.[v * 3 + 1] ?? 0;
    const y = merged.positions[v * 3 + 1]!;
    if (fall > 0.5) minCascadeY = Math.min(minCascadeY, y);
    if (crest > 0.9 && fall > 0.05 && fall < 0.5) maxCascadeCrestY = Math.max(maxCascadeCrestY, y);
  }
  assert.ok(minCascadeY <= 2 - 0.15, `cascade bottom submerged <= lo - 0.15m (got ${minCascadeY})`);
  assert.ok(Math.abs(maxCascadeCrestY - 8) < 1e-4, 'cascade crest lip meets upper water y=8');
};

// Generic self-check over every primitive kind a world bundle emits (terrain, water, risers,
// features, scatter instances, horizon, canopy).
const runBundleWindingChecks = (): void => {
  const world = quickWorld(
    'water_basin',
    'terrain { size = 128u; chunk_size = 64u; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 3; lakes = true; } } region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; } region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = 90; climate = tundra; blend = 12; }',
  );
  const bundle = buildWorldGltfBundle(world);
  let primitives = 0;
  for (const chunk of bundle.chunks) {
    primitives += assertGlbWindingMatchesNormals(chunk.glbBytes, chunk.glbPath);
  }
  primitives += assertGlbWindingMatchesNormals(bundle.horizonGlbBytes, 'world_horizon.glb');
  if (bundle.canopyGlbBytes) {
    primitives += assertGlbWindingMatchesNormals(bundle.canopyGlbBytes, 'world_canopy.glb');
  }
  assert.ok(primitives >= bundle.chunks.length, 'self-check must see every chunk primitive');
  for (const step of [1, 2, 4]) {
    assert.ok(assertWaterAboveTerrain(world, 64, step) > 0, `basin water covered at step ${step}`);
  }
};

const WATER_QUANTUM = 0.88;

/** Every upward water quad sits at least one flush step above each wet terrain column it covers. */
const assertWaterAboveTerrain = (world: WorldProduct, span: number, step: number): number => {
  const half = world.heightfield.size * 0.5;
  let checked = 0;
  for (let oz = -half; oz < half; oz += span) {
    for (let ox = -half; ox < half; ox += span) {
      const water = buildVoxelRegionMesh(world, ox, oz, span, step).water;
      if (!water) continue;
      for (let t = 0; t + 2 < water.indices.length; t += 3) {
        const [i0, i1, i2] = [water.indices[t]!, water.indices[t + 1]!, water.indices[t + 2]!];
        if (
          water.normals[i0 * 3 + 1]! <= 0.5 ||
          water.normals[i1 * 3 + 1]! <= 0.5 ||
          water.normals[i2 * 3 + 1]! <= 0.5
        ) {
          continue;
        }
        const xs = [i0, i1, i2].map((k) => water.positions[k * 3]!);
        const zs = [i0, i1, i2].map((k) => water.positions[k * 3 + 2]!);
        const y = water.positions[i0 * 3 + 1]!;
        const xStart = Math.floor((Math.min(...xs) + 0.36 - ox) / step) * step + ox + step * 0.5;
        const xEnd = Math.max(...xs) - 0.36;
        const zStart = Math.floor((Math.min(...zs) + 0.36 - oz) / step) * step + oz + step * 0.5;
        const zEnd = Math.max(...zs) - 0.36;
        const isFlat = water.normals[i0 * 3 + 1]! > 0.999;
        const minClear = isFlat ? WATER_QUANTUM : 0.25;
        for (let cz = zStart; cz <= zEnd + 1e-4; cz += step) {
          for (let cx = xStart; cx <= xEnd + 1e-4; cx += step) {
            const col = sampleVoxelColumnWater(world, cx, cz);
            if (col.waterLevel < col.height) continue;
            assert.ok(
              y >= col.height + minClear - 1e-4,
              `water y=${y} over terrain ${col.height} at ${cx},${cz}`,
            );
            checked += 1;
          }
        }
      }
    }
  }
  return checked;
};

const runNarrowRiverDepthChecks = (): void => {
  const base = quickWorld(
    'narrow_river_depth',
    'terrain { size = 64u; chunk_size = 64u; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 0; }',
  );
  const riverProduct: WorldProduct = {
    ...base,
    rivers: [
      {
        id: 'r1',
        width: 2,
        maxFlow: 12,
        points: [
          [2, 12, 0.5],
          [2, 9, 3.5],
        ],
      },
    ],
  };
  const n = 4;
  // Dry banks at x=0, x=3 (height 14); sloped incised river at x=1, x=2.
  const heights = new Float32Array([14, 10, 10, 14, 14, 9, 9, 14, 14, 8, 8, 14, 14, 7, 7, 14]);
  const waterTops = new Float32Array([
    -1e6, 11.5, 11.5, -1e6, -1e6, 10.75, 10.75, -1e6, -1e6, 10.0, 10.0, -1e6, -1e6, 9.25, 9.25,
    -1e6,
  ]);
  const buf = emitWaterSurfaceFromArrays(riverProduct, heights, waterTops, n, 0, 0, 1)!;
  const depths = (buf.depth ?? []).map((d) => unpackWaterDepth(d).depth);
  let interiorDepths = 0;
  let bankDepths = 0;
  for (let v = 0; v < buf.positions.length / 3; v += 1) {
    if (buf.normals[v * 3 + 1]! < 0.35) continue;
    const vx = buf.positions[v * 3]!;
    const vz = buf.positions[v * 3 + 2]!;
    if (Math.abs(vx - 2) < 1e-4 && vz >= 1 && vz <= 3) {
      assert.ok(
        depths[v]! >= 0.35,
        `interior narrow river vertex (${vx},${vz}) depth=${depths[v]} < 0.35`,
      );
      interiorDepths += 1;
    } else if (Math.abs(vx - 0.75) < 1e-4 || Math.abs(vx - 3.25) < 1e-4) {
      assert.ok(
        depths[v]! >= 0.35,
        `narrow river bank vertex (${vx},${vz}) depth=${depths[v]} < 0.35`,
      );
      bankDepths += 1;
    }
  }
  assert.ok(interiorDepths > 0 && bankDepths > 0);
};

const runOceanSkirtChecks = async (): Promise<void> => {
  await Promise.all([waitForMeshoptEncoder(), windingDecoderReady]);
  const oceanWorld = quickWorld(
    'water_ocean_skirt',
    'terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; edge = ocean; seed = 77; hydrology { rivers = 1; lakes = false; } } region island { landform = basin; at = (0, 0); radius = 38; elevation = 24; climate = temperate; blend = 12; }',
  );
  const bundle = buildWorldGltfBundle(oceanWorld);
  const positions = readMeshWorldPositions(bundle.horizonGlbBytes, '_water');
  let maxRadius = 0;
  for (let i = 0; i < positions.length; i += 3) {
    maxRadius = Math.max(maxRadius, Math.hypot(positions[i]!, positions[i + 2]!));
  }
  assert.ok(maxRadius >= 3500, `infinite ocean skirt extends >=3500m (got ${maxRadius})`);
  assertGlbWindingMatchesNormals(bundle.horizonGlbBytes, 'ocean_world_horizon.glb');
};

const runConfluenceStopChecks = (): void => {
  const n = 65;
  const heights = new Float32Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const mainDist = Math.abs(x - 32);
      const tribDist = z <= 32 ? Math.abs(x - z) : Math.abs(x - 32);
      const carve =
        Math.max(0, 6 - mainDist) * 0.45 + (z <= 32 ? Math.max(0, 5 - tribDist) * 0.4 : 0);
      heights[z * n + x] = 48 - z * 0.45 - carve;
    }
  }
  const hydro = compileHydrology(
    heights,
    new Float32Array(n * n).fill(1.2),
    n,
    64,
    1,
    0,
    { rivers: 2, lakes: 0 },
    'landlocked',
    new Uint8Array(n * n),
  );
  assert.equal(hydro.rivers.length, 2, `expected 2 rivers, got ${hydro.rivers.length}`);
  const [mainRiver, tribRiver] = hydro.rivers as [
    (typeof hydro.rivers)[number],
    (typeof hydro.rivers)[number],
  ];
  const tribEnd = tribRiver.points[tribRiver.points.length - 1]!;
  const minDist = Math.min(
    ...mainRiver.points.map((p) => Math.hypot(p[0] - tribEnd[0], p[2] - tribEnd[2])),
  );
  assert.ok(minDist <= 4, `tributary ended ${minDist}m from main channel instead of confluence`);
  assert.ok(
    tribEnd[2] <= 12,
    `tributary continued past z=0 confluence to z=${tribEnd[2]} instead of stopping`,
  );
};

runQuantizationChecks();
runStepChecks();
runChunkShoreChecks();
runWaterfallWindingChecks();
runNarrowRiverDepthChecks();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runOceanSkirtChecks();
if (Array.isArray(bucket)) bucket.push(pending);
else pending.catch((e) => (console.error(e), (process.exitCode = 1)));
runConfluenceStopChecks();
runBundleWindingChecks();

for (const [height, raw, sea, expected, site] of [
  [0, -1e6, 0, -1e6, 0.88],
  [0.25, -1e6, 0.25, -1e6, 1.88],
  [1, 1.05, 0, -1e6, -1e6],
  [5, 5.05, 0, 5.88, 5.88],
  [5, 5.88009, 0, 5.88, 5.88],
  [5, 5.88011, 0, 6.88, 6.88],
] as const) {
  const world = uniformWorld(height, raw);
  assert.equal(sampleVoxelColumnWater(world, 0, 0).waterLevel, expected);
  const floor = computeFloodFloorGrid(
    new Float32Array([height]),
    new Float32Array([raw]),
    new Float32Array(1),
    sea,
    1,
    1,
  );
  assert.equal(floor[0], site === -1e6 ? site : Math.fround(site + 1.25));
}

for (const nested of [false, true]) {
  const n = 65;
  const radius = nested ? 7 : 24;
  const heights = new Float32Array(n * n).fill(30);
  for (let z = 0; z < n; z++)
    for (let x = 0; x < n; x++) {
      const distance = Math.max(Math.abs(x - 32), Math.abs(z - 32));
      if (distance === radius || (nested && distance <= 2)) heights[z * n + x] = 10;
    }
  for (let z = 0; z < 32 - radius; z++) heights[z * n + 32] = 20;
  const result = compileHydrology(
    heights,
    new Float32Array(n * n),
    n,
    64,
    1,
    0,
    { lakes: 1, rivers: 0 },
    'landlocked',
    new Uint8Array(n * n),
  );
  assert.equal(result.lakes.length, nested ? 2 : 1);
  const outer = result.lakes[0]!;
  assert.equal(outer.waterLevel, Math.fround(19.88));
  assert.equal(outer.waterLevel, result.waterLevel[(32 - radius) * n + 32]);
  if (nested) assert.equal(result.lakes[1]!.waterLevel, Math.fround(29.88));
  if (!nested) continue;
  const base = quickWorld('nested', FLAT);
  const water = base.water[0]!;
  const product = {
    ...base,
    lakes: result.lakes,
    water: [water, { ...water, id: outer.id, clarity: 0.123 }],
  };
  const y = outer.waterLevel;
  const mesh = {
    positions: [0, y, -7, 1, y, -7, 0, y, -6.9],
    indices: [0, 1, 2],
    colors: [],
    uvs: [],
    normals: [],
  };
  assert.equal(resolveTriangleWaterBody(mesh, product, 0, 1, 2, false, 3), 1);
}

// Coarse water downsampling modes, sea-level horizon water & deterministic horizon GLB.
{
  const w = compileWithStdLook(
    parseWorldSource(
      'ashfox 1\nworld coarse_water { terrain { size = 128u; chunk_size = 64u; chunk_quads = 64; seed = 9; } region basin { landform = basin; at = (0, 0); radius = 60; elevation = -12; climate = temperate; } }',
      'coarse_water.ashfox',
    ),
  );
  const dry = -1e6,
    bed = -12,
    step = worldHorizonStep(w.heightfield.size),
    origin = -step,
    side = 3;
  const cases = [
    { rows: [], winner: dry },
    { rows: [1], winner: 1 },
    { rows: [9, 9, 3, 3, 3, 3, 3, 3], winner: 3 },
    { rows: [2, 2, 2, 2, 5, 5, 5, 5], winner: 5 },
    { rows: [5, 5, 5, 5, 2, 2, 2, 2], winner: 5 },
    { rows: [], winner: dry },
    { rows: [], winner: dry },
    { rows: [], winner: dry },
    { rows: [], winner: dry },
  ] as const;
  const cellOrigin = (i: number) =>
    [origin + (i % side) * step, origin + Math.floor(i / side) * step] as const;
  const hf = {
    ...w.heightfield,
    heights: new Float32Array(w.heightfield.heights.length).fill(bed),
    waterLevel: new Float32Array(w.heightfield.waterLevel.length).fill(dry),
  };
  for (const [i, { rows }] of cases.entries()) {
    if (!rows.length) continue;
    const [ox, oz] = cellOrigin(i);
    for (let z = 0; z < step; z += 1)
      for (let x = 0; x < step; x += 1)
        hf.waterLevel[columnGridIndex(hf, ox + x + 0.5, oz + z + 0.5)] =
          rows[z % rows.length]! + 0.5;
  }
  const prod = { ...w, heightfield: hf };
  const resolved = (win: number) => (win === dry ? dry : win + WATER_FLUSH_OFFSET);
  for (const mode of ['min', 'ceilMax'] as const) {
    const ds: RegionDownsample = { baseStepM: 1, layerM: step, mode },
      single = ensureChunkColumnScratch(null, 1),
      sc = ensureChunkColumnScratch(null, side * side);
    fillDownsampledColumnScratch(prod, origin, origin, step, side, ds, sc);
    for (const [i, { winner }] of cases.entries()) {
      const [x, z] = cellOrigin(i),
        wl = Math.fround(resolved(winner));
      fillDownsampledColumnScratch(prod, x, z, step, 1, ds, single);
      assert.ok(single.waterTops[0] === wl && sc.waterTops[i] === wl);
    }
  }
  for (const seaLevel of [0.25, -1.75, 0, -2]) {
    const exp = Math.ceil(seaLevel) + WATER_FLUSH_OFFSET;
    const ocean = {
      ...w,
      source: { ...w.source, terrain: { ...w.source.terrain, edge: 'ocean' as const, seaLevel } },
      heightfield: {
        ...hf,
        seaLevel,
        waterLevel: new Float32Array(hf.waterLevel.length).fill(seaLevel + WATER_FLUSH_OFFSET),
      },
    };
    assert.ok(
      waterSurface(dry, bed, seaLevel) === exp &&
        sampleVoxelColumnWater(ocean, -63.5, -63.5).waterLevel === exp &&
        sampleMarineBlend(ocean, -63.5, -63.5, exp + 0.5, false) === 1,
    );
    const { doc, bin } = parseGlb(buildWorldHorizonGlb(ocean)),
      node = doc.nodes.find((n) => n.name === `${ocean.id}_horizon_water`)!;
    let outer = 0;
    for (const i of doc.meshes[node.mesh!]!.primitives.keys()) {
      const { positions, normals } = decodePrimitive(doc, bin, node, i);
      for (let j = 0; j < positions.length; j += 3) {
        if (normals[j + 1]! < 0.99) continue;
        if (Math.abs(positions[j]!) > 64) outer++;
        assert.ok(Math.abs(positions[j + 1]! - exp) < 0.005);
      }
    }
    assert.ok(outer > 0);
    const empty = {
      ...ocean,
      heightfield: {
        ...ocean.heightfield,
        waterLevel: new Float32Array(hf.waterLevel.length).fill(dry),
      },
    };
    assert.ok(
      sampleVoxelColumnWater(empty, -63.5, -63.5).waterLevel === dry &&
        sampleMarineBlend(empty, -63.5, -63.5, exp, false) === 0 &&
        waterSurface(7.4, bed, null) === 7.88,
    );
  }
  const cold = { ...prod },
    bytes = buildWorldHorizonGlb(cold);
  assert.deepEqual(buildWorldHorizonGlb(cold), bytes);
  assert.deepEqual(buildWorldHorizonGlb({ ...prod }), bytes);
  const { doc, bin } = parseGlb(bytes),
    wNode = doc.nodes.find((n) => n.name === `${prod.id}_horizon_water`)!;
  const levels = new Set<number>();
  for (let i = 0; i < doc.meshes[wNode.mesh!]!.primitives.length; i += 1) {
    const { positions, normals } = decodePrimitive(doc, bin, wNode, i);
    for (let j = 0; j < positions.length; j += 3)
      if (
        normals[j + 1]! > 0.99 &&
        Math.abs(positions[j]!) < step * 3 &&
        Math.abs(positions[j + 2]!) < step * 3
      )
        levels.add(Math.round(positions[j + 1]! * 100) / 100);
  }
  assert.deepEqual(
    [...levels].sort((a, b) => a - b),
    [1.88, 2.88, 3.88, 5.88, 9.88],
  );
}
