import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseWorldSource } from '../../src/project/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { WORLD_WATER_TUNING } from '../../src/settings';
import { WORLD_WATER_FRAGMENT_GLSL, WORLD_WATER_VERTEX_GLSL } from '../../src/exports/worldSdk';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { packWaterDepth } from '../../src/export/targets/gltf/world/worldBuffer';
import { sampleMarineBlend } from '../../src/export/targets/gltf/world/worldWaterHalo';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import {
  assertWindingMatchesNormals,
  evalWaterGerstner,
  readGlbWaterVertices,
  unpackWaterDepth,
  waterBufToVertices,
  type GlbWaterVertex,
} from '../support/winding';
import { assertPhysicalDrop, assertWatertightAndIdenticalCorners } from '../support/waterseam';
import { compileWithStdLook } from '../support/look';

const BODY =
  'terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 3; lakes = true; } } region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; } region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = 90; climate = tundra; blend = 12; } region coast { landform = basin; at = (50, 50); radius = 20; elevation = -10; climate = temperate; blend = 8; }';

const world: WorldProduct = compileWithStdLook(
  parseWorldSource(`ashfox 1\nworld water_river { ${BODY} }`, 'water_river.ashfox'),
);

const pts: readonly (readonly [number, number, number])[] = [
  [-2, 6, 0.5],
  [4, 3, 0.5],
];
const riverProduct: WorldProduct = {
  ...world,
  rivers: [{ id: 'gentle_r', width: 4, maxFlow: 10, points: pts }],
};
const n = 4;
const heights = new Float32Array([5, 4, 3, 2, 5, 4, 3, 2, 5, 4, 3, 2, 5, 4, 3, 2]);
const gentle = new Float32Array([
  6, 5.7, 5.4, 5.1, 6, 5.7, 5.4, 5.1, 6, 5.7, 5.4, 5.1, 6, 5.7, 5.4, 5.1,
]);
const smooth = emitWaterSurfaceFromArrays(
  riverProduct,
  heights,
  gentle,
  n,
  0,
  0,
  1,
  undefined,
  true,
)!;
assertWindingMatchesNormals(smooth, 'sloped gentle river');
let [internalRisers, slopedQuads] = [0, 0];
for (let v = 0; v < smooth.positions.length / 3; v += 4) {
  const ny = smooth.normals[v * 3 + 1]!;
  if (ny > 0.35 && ny < 0.999) slopedQuads += 1;
  const [x, z] = [smooth.positions[v * 3]!, smooth.positions[v * 3 + 2]!];
  if (Math.abs(ny) < 1e-4 && x > 0.01 && x < n - 0.01 && z > 0.01 && z < n - 0.01) {
    internalRisers += 1;
  }
}
assert.ok(slopedQuads > 0, 'smoothRivers=true emits sloped river surface quads');
assert.equal(internalRisers, 0, 'zero internal stair-step risers on gentle river drops (< 0.6m)');

// Drops >= 0.6m unify into bevel+curtain cascades with submerged plunge bottom (lo - 0.18m)
const rapidLevels = new Float32Array([
  6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75, 6, 5.25, 4.5, 3.75,
]);
const rapids = emitWaterSurfaceFromArrays(
  riverProduct,
  heights,
  rapidLevels,
  n,
  0,
  0,
  1,
  undefined,
  true,
)!;
let rapidWeirs = 0;
for (let v = 0; v < rapids.positions.length / 3; v += 4) {
  const ny = rapids.normals[v * 3 + 1]!;
  const x = rapids.positions[v * 3]!;
  if (Math.abs(ny) < 1e-4 && x > 0.01 && x < n - 0.01) rapidWeirs += 1;
}
assert.ok(rapidWeirs > 0, 'drops >= 0.6m emit unified fluid-fall cascade curtains');
assert.ok(
  rapids.cascade?.some((c, idx) => idx % 3 === 1 && c > 0.4),
  'drops >= 0.6m carry cascade fallMask',
);

const stepped = emitWaterSurfaceFromArrays(
  riverProduct,
  heights,
  gentle,
  n,
  0,
  0,
  1,
  undefined,
  false,
)!;
let steppedRisers = 0;
for (let v = 0; v < stepped.positions.length / 3; v += 4) {
  if (Math.abs(stepped.normals[v * 3 + 1]!) < 1e-4) steppedRisers += 1;
}
assert.ok(steppedRisers > 0, 'smoothRivers=false preserves discrete stepped risers');

const cliffLevels = new Float32Array([
  6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3, 6.5, 6.5, 3, 3,
]);
const cliff = emitWaterSurfaceFromArrays(
  riverProduct,
  new Float32Array(n * n).fill(2),
  cliffLevels,
  n,
  0,
  0,
  1,
  undefined,
  true,
)!;
let cliffDropRisers = 0;
for (let i = 0; i < (cliff.cascade?.length ?? 0); i += 3) {
  if (cliff.cascade![i]! > 0.5 && cliff.cascade![i + 1]! > 0.4) cliffDropRisers += 1;
}
assert.ok(cliffDropRisers > 0, 'cliff drops >= 0.6m emit bevel + flush cascade manifolds');

const ds = { mode: 'ceilMax' as const, layerM: 2, baseStepM: 1 };
const hf = world.heightfield;
const seamZ = -hf.size * 0.5 + hf.chunkSize;
const regAt = (ox: number, oz: number) =>
  buildVoxelRegionMesh(world, ox, oz, hf.chunkSize, 2, { downsample: ds });
const seamEdges = (water: NonNullable<ReturnType<typeof regAt>['water']>) => {
  const bySeg = new Map<string, [number, number][]>();
  for (let t = 0; t + 2 < water.indices.length; t += 3) {
    const idx = [water.indices[t]!, water.indices[t + 1]!, water.indices[t + 2]!] as const;
    if (idx.every((v) => water.normals[v * 3 + 1]! < 0.25)) continue;
    for (let e = 0; e < 3; e += 1) {
      const [va, vb] = [idx[e]!, idx[(e + 1) % 3]!];
      const [za, zb] = [water.positions[va * 3 + 2]!, water.positions[vb * 3 + 2]!];
      if (Math.abs(za - seamZ) > 1e-4 || Math.abs(zb - seamZ) > 1e-4) continue;
      const [xa, xb] = [water.positions[va * 3]!, water.positions[vb * 3]!];
      if (Math.abs(xa - xb) <= 1e-4) continue;
      const [ya, yb] = [water.positions[va * 3 + 1]!, water.positions[vb * 3 + 1]!];
      const [x0, y0, x1, y1] = xa < xb ? [xa, ya, xb, yb] : [xb, yb, xa, ya];
      const key = `${Math.round(x0 * 100)}:${Math.round(x1 * 100)}`;
      bySeg.set(key, [...(bySeg.get(key) ?? []), [y0, y1]]);
    }
  }
  return bySeg;
};
let sharedChecked = 0;
for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
  const ox = -hf.size * 0.5 + cx * hf.chunkSize;
  const [top, bot] = [regAt(ox, seamZ - hf.chunkSize), regAt(ox, seamZ)];
  if (!top.water || !bot.water) continue;
  const [aMap, bMap] = [seamEdges(top.water), seamEdges(bot.water)];
  for (const [k, lys] of aMap) {
    const rys = bMap.get(k);
    if (!rys) continue;
    for (const [ly0, ly1] of lys) {
      if (assertPhysicalDrop(world, k, seamZ, lys, rys)) break;
      assert.ok(
        rys.some(([ry0, ry1]) => Math.abs(ly0 - ry0) < 1e-4 && Math.abs(ly1 - ry1) < 1e-4),
        `LOD1 water seam crack at z=${seamZ} (${k})`,
      );
      sharedChecked += 1;
    }
  }
}
assert.ok(sharedChecked > 0, 'verified LOD1 chunk boundary shared river vertices');

type WaterBuf = NonNullable<ReturnType<typeof emitWaterSurfaceFromArrays>>;
// Verify LOD0 (stepM=1) and LOD1 (stepM=2) watertightness & Corner-SSOT on compiled world chunks
for (const [step, downsample] of [
  [1, undefined],
  [2, ds],
] as const) {
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const reg = buildVoxelRegionMesh(
        world,
        -hf.size * 0.5 + cx * hf.chunkSize,
        -hf.size * 0.5 + cz * hf.chunkSize,
        hf.chunkSize,
        step,
        downsample ? { downsample } : {},
      );
      if (reg.water)
        assertWatertightAndIdenticalCorners(reg.water, `LOD${step} chunk(${cx},${cz})`);
    }
  }
}

// 3. Zero gap between upper water edges and cascade top lips + submerged bottom <= lo - 0.15m
{
  const upperSurfVerts: { x: number; y: number; z: number }[] = [];
  const crestLipVerts: { x: number; y: number; z: number }[] = [];
  let minBotY = Infinity;
  for (let v = 0; v < cliff.positions.length / 3; v += 1) {
    const [x, y, z] = [
      cliff.positions[v * 3]!,
      cliff.positions[v * 3 + 1]!,
      cliff.positions[v * 3 + 2]!,
    ];
    const crest = cliff.cascade?.[v * 3] ?? 0;
    const fall = cliff.cascade?.[v * 3 + 1] ?? 0;
    if (cliff.normals[v * 3 + 1]! > 0.5 && fall <= 0.05 && crest > 0.9) {
      upperSurfVerts.push({ x, y, z });
    }
    if (crest > 0.9 && fall > 0.05 && fall < 0.25) crestLipVerts.push({ x, y, z });
    if (fall > 0.9 && (cliff.cascade?.[v * 3 + 2] ?? 0) > 0.9) minBotY = Math.min(minBotY, y);
  }
  assert.ok(crestLipVerts.length > 0 && upperSurfVerts.length > 0);
  for (const lip of crestLipVerts) {
    const bestGap = Math.min(
      ...upperSurfVerts.map((s) => Math.hypot(s.x - lip.x, s.y - lip.y, s.z - lip.z)),
    );
    assert.ok(bestGap < 0.03, `cascade top lip gap ${bestGap}m at (${lip.x},${lip.y},${lip.z})`);
  }
  assert.ok(minBotY <= 3 - 0.15, `cascade bottom ${minBotY} > lo - 0.15m (2.85)`);
}

// 4. Translucent cascade alpha (0.50..0.70) and zero floor() barcode stripes across all 3 shaders
assert.ok(
  WORLD_WATER_TUNING.cascadeCoreAlphaMin >= 0.5 && WORLD_WATER_TUNING.cascadeCoreAlphaMax <= 0.7,
  'cascade alpha must be translucent (0.50..0.70)',
);
assert.match(WORLD_WATER_VERTEX_GLSL, /_water_depth/);
assert.match(WORLD_WATER_VERTEX_GLSL, /_water_cascade\.x/);
const repoRoot = path.resolve(__dirname, '../../../..');
const unityWater = fs.readFileSync(
  path.join(repoRoot, 'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader'),
  'utf8',
);
const godotWater = fs.readFileSync(
  path.join(repoRoot, 'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader'),
  'utf8',
);
for (const [name, src] of [
  ['three_frag', WORLD_WATER_FRAGMENT_GLSL],
  ['three_vert', WORLD_WATER_VERTEX_GLSL],
  ['unity', unityWater],
  ['godot', godotWater],
] as const) {
  assert.doesNotMatch(src, /sqrt\s*\(\s*9\.81/, `${name} must use precomputed Gerstner constants`);
  assert.doesNotMatch(src, /cascadeCore|cascade_core/, `${name} must delete opaque cascadeCore`);
  if (name === 'three_vert') continue;
  assert.doesNotMatch(
    src,
    /floor\s*\(\s*(?:vUv|cellUv|cell_uv|across|worldXZ)/,
    `${name} must have zero floor() barcode stripes`,
  );
}

// 5. Parallel nearby waterfall chutes (2m apart, same elevations) both emit independently regardless of order
{
  const wfA: WorldProduct['waterfalls'][number] = {
    id: 'wf_a',
    riverId: 'r_a',
    top: [2, 10, 2],
    bottom: [2, 2, 4],
    width: 1,
    drop: 8,
    direction: [0, 1],
  };
  const wfB: WorldProduct['waterfalls'][number] = {
    id: 'wf_b',
    riverId: 'r_b',
    top: [4, 10, 2],
    bottom: [4, 2, 4],
    width: 1,
    drop: 8,
    direction: [0, 1],
  };
  const countNearX = (b: WaterBuf, targetX: number): number => {
    let count = 0;
    for (let v = 0; v < b.positions.length / 3; v += 1) {
      if (Math.abs(b.positions[v * 3]! - targetX) <= 0.6) count += 1;
    }
    return count;
  };
  const dryH = new Float32Array(64).fill(0);
  const dryW = new Float32Array(64).fill(-1e6);
  const fwd = emitWaterSurfaceFromArrays(
    { ...world, waterfalls: [wfA, wfB] },
    dryH,
    dryW,
    8,
    0,
    0,
    1,
  )!;
  const rev = emitWaterSurfaceFromArrays(
    { ...world, waterfalls: [wfB, wfA] },
    dryH,
    dryW,
    8,
    0,
    0,
    1,
  )!;
  assert.ok(
    countNearX(fwd, 2) >= 20 && countNearX(fwd, 4) >= 20,
    'parallel chutes emit both falls',
  );
  assert.equal(
    fwd.indices.length,
    rev.indices.length,
    'parallel chutes emit identically in either order',
  );
}

// 6. Simulated-Gerstner seam gate (t=0.73s, uWaveHeight=1.5): <=1e-4m intra-chunk & inter-chunk seams
{
  const key3 = (v: GlbWaterVertex) =>
    `${Math.round(v.x * 1e4)}:${Math.round(v.y * 1e4)}:${Math.round(v.z * 1e4)}`;
  const dist3 = (a: readonly [number, number, number], b: readonly [number, number, number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const checkIntra = (
    verts: readonly (GlbWaterVertex & { w: readonly [number, number, number] })[],
    lbl: string,
  ) => {
    const seen = new Map<string, readonly [number, number, number]>();
    for (const v of verts) {
      if (v.cascY > 0.25) continue;
      const pk = key3(v);
      const prev = seen.get(pk);
      if (prev) assert.ok(dist3(prev, v.w) <= 1e-4, `intra-chunk Gerstner seam at ${lbl} ${pk}`);
      else seen.set(pk, v.w);
    }
  };
  const bundle = buildWorldGltfBundle(world);
  const byChunk = new Map(
    bundle.chunks.map((c) => [
      `${c.cx}_${c.cz}`,
      readGlbWaterVertices(c.glbBytes).map((v) => ({ ...v, w: evalWaterGerstner(v) })),
    ]),
  );
  for (const [k, verts] of byChunk) checkIntra(verts, k);
  let interChecked = 0;
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx + 1 < hf.chunksPerAxis; cx += 1) {
      const seamX = -hf.size * 0.5 + (cx + 1) * hf.chunkSize;
      const bMap = new Map(
        (byChunk.get(`${cx + 1}_${cz}`) ?? [])
          .filter((v) => Math.abs(v.x - seamX) <= 0.3)
          .map((v) => [key3(v), v.w] as const),
      );
      for (const a of byChunk.get(`${cx}_${cz}`) ?? []) {
        if (Math.abs(a.x - seamX) > 1e-4 || a.cascY > 0.25) continue;
        const match = bMap.get(key3(a));
        assert.ok(match && dist3(a.w, match) <= 1e-4, `inter-chunk Gerstner gap at ${a.x},${a.z}`);
        interChecked += 1;
      }
    }
  }
  const mouthProd: WorldProduct = {
    ...world,
    rivers: [
      {
        id: 'mouth',
        width: 2,
        maxFlow: 8,
        points: [
          [0.5, 6, 0.5],
          [0.5, 5.88, 1.5],
        ],
      },
    ],
  };
  const mBuf = emitWaterSurfaceFromArrays(
    mouthProd,
    new Float32Array(9).fill(4),
    new Float32Array([6.1, 6.1, 5.88, 5.88, 5.88, 5.88, 5.5, 5.88, 5.88]),
    3,
    0,
    0,
    1,
  )!;
  const mouthVerts = waterBufToVertices(mBuf).map((v) => ({ ...v, w: evalWaterGerstner(v) }));
  checkIntra(mouthVerts, 'river-mouth-to-lake');
  assertWatertightAndIdenticalCorners(mBuf, 'river-mouth-to-lake');
  assert.equal(mBuf.colors.length, 0, 'water skips vertex colors');
  assert.ok(interChecked > 0, 'verified inter-chunk Gerstner border vertices');
}

// 7. Estuarine river-to-sea marine ∈ [0,1] regime + river chop & ocean swell seam parity
{
  const est = compileWithStdLook(
    parseWorldSource(
      'ashfox 1\nworld est { terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; edge = ocean; seed = 77; hydrology { rivers = 2; lakes = false; } } region isl { landform = basin; at = (0, 0); radius = 38; elevation = 24; climate = temperate; blend = 12; } }',
      'est.ashfox',
    ),
  );
  const estVerts = buildWorldGltfBundle(est).chunks.flatMap((c) =>
    readGlbWaterVertices(c.glbBytes),
  );
  const riverVerts = estVerts.filter((v) => v.y > 4 && Math.hypot(v.fx, v.fz) > 0.1);
  const seaVerts = estVerts.filter((v) => v.y < 1.2 && v.depth > 0.1 && Math.hypot(v.x, v.z) > 52);
  const midVerts = estVerts.filter((v) => v.marine > 0.05 && v.marine < 0.95);
  assert.ok(
    riverVerts.length > 0 && seaVerts.length > 0 && midVerts.length > 0,
    'estuary regimes present',
  );
  assert.ok(
    riverVerts.every((v) => v.marine < 0.02),
    'upstream rivers remain freshwater (marine=0)',
  );
  assert.ok(
    seaVerts.every((v) => v.marine > 0.98),
    'open ocean stays pure marine (marine=1)',
  );
  assert.ok(smooth.colors.length === 0 && cliff.colors.length === 0, 'water omits color arrays');
  assert.ok(
    unpackWaterDepth(Math.fround(packWaterDepth(600, 1))).marine > 0.99,
    '600m float32 marine intact',
  );
  assert.match(
    unityWater,
    /cascadeMask\.x[\s\S]*\(1\.0 - crest\)/,
    'unity suppresses chop on cascades',
  );
  assert.match(
    godotWater,
    /cascadeMask\.x[\s\S]*\(1\.0 - crest\)/,
    'godot suppresses chop on cascades',
  );
  const twoLakes: WorldProduct = {
    ...world,
    lakes: [
      { id: 'lo', center: [-30, 0], radius: 26, waterLevel: 5.88, cellCount: 1600 },
      { id: 'hi', center: [30, 0], radius: 26, waterLevel: 20.88, cellCount: 1600 },
    ],
  };
  const hf2 = twoLakes.heightfield;
  const g2 = hf2.gridSize;
  const h2 = new Float32Array(hf2.heights);
  const w2 = new Float32Array(hf2.waterLevel);
  const r2 = new Float32Array(hf2.riverMask);
  for (let iz = 0; iz < g2; iz += 1) {
    const wz = -hf2.size * 0.5 + iz * hf2.cellSize;
    for (let ix = 0; ix < g2; ix += 1) {
      const wx = -hf2.size * 0.5 + ix * hf2.cellSize;
      const i = iz * g2 + ix;
      r2[i] = 0;
      if (Math.hypot(wx + 30, wz) <= 26) [h2[i], w2[i]] = [2.88, 5.88];
      else if (Math.hypot(wx - 30, wz) <= 26) [h2[i], w2[i]] = [17.88, 20.88];
      else [h2[i], w2[i]] = [30, -1e6];
    }
  }
  const prod2: WorldProduct = {
    ...twoLakes,
    heightfield: { ...hf2, heights: h2, waterLevel: w2, riverMask: r2 },
  };
  assert.ok(sampleMarineBlend(prod2, -30, 0, 5.88, false) > 0.98, 'lower large lake gets marine=1');
  assert.ok(
    sampleMarineBlend(prod2, 30, 0, 20.88, false) > 0.98,
    'elevated large lake gets marine=1',
  );
}
// 8. Stitched 4x4 deep-water cells slash triangle count >=70% with zero T-junctions
{
  const deepWorld = compileWithStdLook(
    parseWorldSource(
      'ashfox 1\nworld deep_sea { terrain { size = 128u; chunk_size = 64u; sea_level = 20; ocean_floor = -10; seed = 1; } }',
      'deep_sea.ashfox',
    ),
  );
  const oceanBuf = buildVoxelRegionMesh(deepWorld, -64, -64, 64, 1).water!;
  assert.ok(oceanBuf.indices.length / 3 <= 64 * 64 * 2 * 0.3);
  assertWatertightAndIdenticalCorners(oceanBuf, 'stitched 64x64 deep ocean');
  assertWindingMatchesNormals(oceanBuf, 'stitched 64x64 deep ocean');
  const [lakeN, lakeH, lakeW] = [
    16,
    new Float32Array(256).fill(-10),
    new Float32Array(256).fill(0),
  ];
  for (let i = 0; i < lakeN; i += 1) {
    for (const idx of [i, 15 * lakeN + i, i * lakeN, i * lakeN + 15])
      [lakeH[idx], lakeW[idx]] = [4, -10];
  }
  const lakeBuf = emitWaterSurfaceFromArrays(
    { ...world, waterfalls: [], rivers: [], bridges: [] },
    lakeH,
    lakeW,
    lakeN,
    -8,
    -8,
    1,
  )!;
  assertWatertightAndIdenticalCorners(lakeBuf, 'stitched 16x16 rim lake');
  assertWindingMatchesNormals(lakeBuf, 'stitched 16x16 rim lake');
}
