import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { WORLD_WATER_TUNING } from '../../src/settings';
import { WORLD_WATER_FRAGMENT_GLSL, WORLD_WATER_VERTEX_GLSL } from '../../src/exports/worldSdk';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
import { WATER_DROP_THRESHOLD } from '../../src/export/targets/gltf/world/worldWaterFlow';
import { assertWindingMatchesNormals } from '../support/winding';

const BODY =
  'terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77; erosion { hydraulic = 0.7; thermal = 0.45; } hydrology { rivers = 3; lakes = true; } } region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; } region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = 90; climate = tundra; blend = 12; } region coast { landform = basin; at = (50, 50); radius = 20; elevation = -10; climate = temperate; blend = 8; }';

const world: WorldProduct = compileWorld(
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

const assertWatertightAndIdenticalCorners = (water: WaterBuf, label: string): void => {
  const seenPos = new Set<string>();
  const edgeList: [number, number][] = [];
  const uniqPts: { x: number; y: number; z: number }[] = [];
  for (let t = 0; t + 2 < water.indices.length;) {
    const a = water.indices[t]!;
    const b = water.indices[t + 1]!;
    const c = water.indices[t + 2]!;
    const isQuad =
      t + 5 < water.indices.length && water.indices[t + 3] === a && water.indices[t + 4] === c;
    const verts = isQuad ? [a, b, c, water.indices[t + 5]!] : [a, b, c];
    t += isQuad ? 6 : 3;
    const isSurf = verts.every(
      (q) => water.normals[q * 3 + 1]! > 0.25 && (water.cascade?.[q * 3 + 1] ?? 0) <= 0.05,
    );
    if (!isSurf) continue;
    for (let e = 0; e < verts.length; e += 1)
      edgeList.push([verts[e]!, verts[(e + 1) % verts.length]!]);
    for (const q of verts) {
      const x = water.positions[q * 3]!;
      const y = water.positions[q * 3 + 1]!;
      const z = water.positions[q * 3 + 2]!;
      const k = `${Math.round(x * 1e4)}:${Math.round(y * 1e4)}:${Math.round(z * 1e4)}`;
      if (!seenPos.has(k)) {
        seenPos.add(k);
        uniqPts.push({ x, y, z });
      }
    }
  }
  // 1. Zero 3D T-junctions on wet surface edges
  for (const [va, vb] of edgeList) {
    const [ax, ay, az] = [
      water.positions[va * 3]!,
      water.positions[va * 3 + 1]!,
      water.positions[va * 3 + 2]!,
    ];
    const [bx, by, bz] = [
      water.positions[vb * 3]!,
      water.positions[vb * 3 + 1]!,
      water.positions[vb * 3 + 2]!,
    ];
    const [dx, dy, dz] = [bx - ax, by - ay, bz - az];
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (lenSq < 1e-8) continue;
    const [minX, maxX] = [Math.min(ax, bx) - 1e-3, Math.max(ax, bx) + 1e-3];
    const [minY, maxY] = [Math.min(ay, by) - 1e-3, Math.max(ay, by) + 1e-3];
    const [minZ, maxZ] = [Math.min(az, bz) - 1e-3, Math.max(az, bz) + 1e-3];
    for (const pt of uniqPts) {
      if (pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY || pt.z < minZ || pt.z > maxZ) {
        continue;
      }
      const t = ((pt.x - ax) * dx + (pt.y - ay) * dy + (pt.z - az) * dz) / lenSq;
      if (t <= 1e-4 || t >= 1 - 1e-4) continue;
      const perp = Math.hypot(pt.x - (ax + dx * t), pt.y - (ay + dy * t), pt.z - (az + dz * t));
      assert.ok(
        perp > 1e-4,
        `${label}: T-junction at (${pt.x},${pt.y},${pt.z}) on edge (${ax},${ay},${az})->(${bx},${by},${bz})`,
      );
    }
  }
  // 2. Bit-identical (Y, uv1, depth, crestMask) on shared (vx, vz) across adjacent cells in the same reach
  const edgeKey = (ax: number, az: number, bx: number, bz: number): string => {
    const ka = `${Math.round(ax * 1e4)}:${Math.round(az * 1e4)}`;
    const kb = `${Math.round(bx * 1e4)}:${Math.round(bz * 1e4)}`;
    return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
  };
  const byEdge = new Map<string, [number, number][]>();
  for (const [va, vb] of edgeList) {
    const k = edgeKey(
      water.positions[va * 3]!,
      water.positions[va * 3 + 2]!,
      water.positions[vb * 3]!,
      water.positions[vb * 3 + 2]!,
    );
    const arr = byEdge.get(k);
    if (arr) arr.push([va, vb]);
    else byEdge.set(k, [[va, vb]]);
  }
  const sameVertAttrs = (a: number, b: number, k: string): void => {
    assert.ok(
      Math.abs(water.positions[a * 3 + 1]! - water.positions[b * 3 + 1]!) < 1e-6,
      `${label}: Y mismatch at ${k}`,
    );
    assert.ok(
      Math.abs(water.uv1![a * 2]! - water.uv1![b * 2]!) < 1e-6 &&
        Math.abs(water.uv1![a * 2 + 1]! - water.uv1![b * 2 + 1]!) < 1e-6,
      `${label}: uv1 mismatch at ${k}`,
    );
    assert.ok(
      Math.abs(water.depth![a]! - water.depth![b]!) < 1e-6,
      `${label}: depth mismatch at ${k}`,
    );
    assert.ok(
      Math.abs((water.cascade?.[a * 3] ?? 0) - (water.cascade?.[b * 3] ?? 0)) < 1e-6,
      `${label}: crestMask mismatch at ${k}`,
    );
  };
  for (const [k, pairs] of byEdge) {
    for (let i = 0; i < pairs.length; i += 1) {
      for (let j = i + 1; j < pairs.length; j += 1) {
        const [a0, a1] = pairs[i]!;
        const [b0, b1] = pairs[j]!;
        const matchOrder =
          Math.abs(water.positions[a0 * 3]! - water.positions[b0 * 3]!) < 1e-4 &&
          Math.abs(water.positions[a0 * 3 + 2]! - water.positions[b0 * 3 + 2]!) < 1e-4;
        const [c0, c1] = matchOrder ? [b0, b1] : [b1, b0];
        if (
          Math.abs(water.positions[a0 * 3 + 1]! - water.positions[c0 * 3 + 1]!) >=
            WATER_DROP_THRESHOLD ||
          Math.abs(water.positions[a1 * 3 + 1]! - water.positions[c1 * 3 + 1]!) >=
            WATER_DROP_THRESHOLD
        ) {
          continue;
        }
        sameVertAttrs(a0, c0, k);
        sameVertAttrs(a1, c1, k);
      }
    }
  }
};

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
  path.join(repoRoot, 'library/sdk/unity/v6/shaders/AshfoxWorldWater.shader'),
  'utf8',
);
const godotWater = fs.readFileSync(
  path.join(repoRoot, 'library/sdk/godot/v4/shaders/ashfox_world_water.gdshader'),
  'utf8',
);
for (const [name, src] of [
  ['three', WORLD_WATER_FRAGMENT_GLSL],
  ['unity', unityWater],
  ['godot', godotWater],
] as const) {
  assert.doesNotMatch(
    src,
    /floor\s*\(\s*(?:vUv|cellUv|cell_uv|across|worldXZ)/,
    `${name} must have zero floor() barcode stripes`,
  );
  assert.doesNotMatch(src, /cascadeCore|cascade_core/, `${name} must delete opaque cascadeCore`);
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

// 6. Stitched 4x4 deep-water cells slash triangle count >=70% while guaranteeing zero T-junctions
{
  const deepWorld = compileWorld(
    parseWorldSource(
      'ashfox 1\nworld deep_sea { terrain { size = 128u; chunk_size = 64u; sea_level = 20; ocean_floor = -10; seed = 1; } }',
      'deep_sea.ashfox',
    ),
  );
  const oceanReg = buildVoxelRegionMesh(deepWorld, -64, -64, 64, 1);
  const oceanBuf = oceanReg.water!;
  const fullTris = 64 * 64 * 2;
  const actualTris = oceanBuf.indices.length / 3;
  assert.ok(
    actualTris <= fullTris * 0.3,
    `stitched 4x4 deep water tris ${actualTris} did not slash >=70% from ${fullTris}`,
  );
  assertWatertightAndIdenticalCorners(oceanBuf, 'stitched 64x64 deep ocean');
  assertWindingMatchesNormals(oceanBuf, 'stitched 64x64 deep ocean');

  // Rim lake (1m dry rim + 14x14 deep interior = mixed 1x1 shore + stitched 4x4 fans + interior quads)
  const lakeN = 16;
  const lakeH = new Float32Array(lakeN * lakeN).fill(-10);
  const lakeW = new Float32Array(lakeN * lakeN).fill(0);
  for (let i = 0; i < lakeN; i += 1) {
    for (const idx of [i, (lakeN - 1) * lakeN + i, i * lakeN, i * lakeN + (lakeN - 1)]) {
      lakeH[idx] = 4;
      lakeW[idx] = -10;
    }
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
