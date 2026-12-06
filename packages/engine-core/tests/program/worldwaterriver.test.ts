import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { emitWaterSurfaceFromArrays } from '../../src/export/targets/gltf/world/worldWater';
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
assert.equal(internalRisers, 0, 'zero internal stair-step risers on gentle river drops (< 0.5m)');

// Moderate drops (0.5m - 1.2m) step down in crisp voxel-aligned weir rapids tucked 0.25m into banks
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
assert.ok(rapidWeirs > 0, 'moderate river drops (0.5m-1.2m) emit stepped weir rapids');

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
assert.ok(cliffDropRisers > 0, 'cliff drops >= 1.2m emit parabolic cascade manifolds');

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
