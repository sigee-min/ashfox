import assert from 'node:assert/strict';
import * as worldScatter from '../../src/export/targets/gltf/world/worldScatter';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import * as worldLeafDetail from '../../src/export/targets/gltf/world/worldLeafDetail';
import * as worldLeafMesh from '../../src/export/targets/gltf/world/worldLeafMesh';
import * as worldPropShapes from '../../src/export/targets/gltf/world/worldPropShapes';
import * as worldPropTrees from '../../src/export/targets/gltf/world/worldPropTrees';
import {
  buildProceduralPropLod1Bundle,
  buildProceduralPropLod2Bundle,
} from '../../src/export/targets/gltf/world/worldPropLod2';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildTreeLeafBlockMaterial } from '../../src/export/targets/gltf/world/worldScatter';
import { CHUNK_SHOOT_TEXTURE_INDICES } from '../../src/export/targets/gltf/world/worldChunk';
import { emitGpuInstancedGroup } from '../../src/export/targets/gltf/world/worldScatterInst';
import {
  buildSpeciesGrid,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
} from '../../src/export/targets/gltf/world/worldPropShapes';
import { createMulberry32 } from '../../src/math/rng';
import {
  SHOOT_ATLAS_SIZE,
  SHOOT_QUADRANT_GUTTER,
  SHOOT_QUADRANT_SIZE,
  buildBotanicalShootAtlas,
  type ShootSpecies,
} from '../../src/textures/procedural/shootAtlas';

// 1. Zero legacy box-surface leaf wallpaper or card-shell exports remain.
assert.equal('pushCoreLobeCards' in worldPropTrees, false);
assert.equal('buildBroadleafCanopy' in worldPropTrees, false);
assert.equal('buildConiferCanopy' in worldPropTrees, false);
assert.equal('buildOakLeafGrid' in worldPropTrees, false);
assert.equal('buildSpeciesCanopy' in worldPropShapes, false);
assert.equal('buildSpeciesLeafGrid' in worldPropShapes, false);
assert.equal('buildCrownRimSprigs' in worldPropTrees, false);
assert.equal('buildSpeciesRimSprigs' in worldPropShapes, false);
assert.equal('buildSpeciesBotanicalShell' in worldPropShapes, false);
assert.equal('buildCrownBotanicalShell' in worldPropTrees, false);
assert.equal('meshLeafCrownShell' in worldLeafMesh, false);
assert.equal('emitGreedyConvexEdgeStrips' in worldLeafDetail, false);
assert.equal('emitInteriorLatticeQuads' in worldLeafDetail, false);
assert.equal('emitRecessedHedgeCoreFace' in worldLeafMesh, false);
assert.equal('buildTreeFoliageMaterial' in worldScatter, false);

// 2. Single-sided world_leaf_block material contract bound directly to dedicated 512px shoot atlas.
const leafMat = buildTreeLeafBlockMaterial();
assert.equal(leafMat.doubleSided, false);
assert.equal(
  leafMat.pbrMetallicRoughness?.baseColorTexture?.index,
  CHUNK_SHOOT_TEXTURE_INDICES.baseColor,
);
assert.equal(
  leafMat.pbrMetallicRoughness?.metallicRoughnessTexture?.index,
  CHUNK_SHOOT_TEXTURE_INDICES.metallicRoughness,
);
assert.equal(leafMat.normalTexture?.index, CHUNK_SHOOT_TEXTURE_INDICES.normal);

const yRange = (pos: readonly number[]): readonly [number, number] => {
  let [minY, maxY] = [Infinity, -Infinity];
  for (let i = 1; i < pos.length; i += 3) {
    if (pos[i]! < minY) minY = pos[i]!;
    if (pos[i]! > maxY) maxY = pos[i]!;
  }
  return [minY, maxY];
};

const hasTilted3dNormals = (normals: readonly number[]): boolean => {
  for (let i = 0; i < normals.length; i += 3) {
    const nonAxis = [normals[i]!, normals[i + 1]!, normals[i + 2]!].filter(
      (v) => Math.abs(v) > 0.05 && Math.abs(v) < 0.995,
    );
    if (nonAxis.length >= 2) return true;
  }
  return false;
};

// 3. Branch-radiating 3D V-folded shoots across LOD0 / LOD1 / LOD2 with strict tri reduction.
for (const asset of [
  'oak_tree',
  'pine_tree',
  'birch_tree',
  'palm_tree',
  'berry_shrub',
  'village_hedge',
]) {
  const b0 = buildProceduralPropBundle(asset);
  const b1 = buildProceduralPropLod1Bundle(asset);
  const b2 = buildProceduralPropLod2Bundle(asset);
  assert.ok(b0.leafBlocks !== null, `${asset} missing LOD0 3D shoot shell`);
  assert.ok(b1.leafBlocks !== null, `${asset} missing LOD1 V-bough shell`);
  assert.ok(b2.leafBlocks !== null, `${asset} missing LOD2 crossed bough fans`);
  assert.equal('foliage' in b0, false, `${asset} must not emit legacy outer foliage cards`);

  const [t0, t1, t2] = [
    b0.leafBlocks.indices.length / 3,
    b1.leafBlocks.indices.length / 3,
    b2.leafBlocks.indices.length / 3,
  ];
  assert.ok(t0 >= 180 && t0 <= 1100, `${asset} LOD0 leaf tris ${t0} outside [180, 1100]`);
  assert.ok(t1 >= 80 && t1 <= 260, `${asset} LOD1 leaf tris ${t1} outside [80, 260]`);
  assert.ok(t2 >= 16 && t2 <= 24, `${asset} LOD2 leaf tris ${t2} outside [16, 24]`);
  assert.ok(t0 > t1 && t1 > t2, `${asset} expected LOD0 (${t0}) > LOD1 (${t1}) > LOD2 (${t2})`);

  const [tot0, tot1, tot2] = [
    b0.trunk.indices.length / 3 + t0,
    b1.trunk.indices.length / 3 + t1,
    b2.trunk.indices.length / 3 + t2,
  ];
  assert.ok(
    tot0 > tot1 && tot1 > tot2,
    `${asset} total tris expected LOD0 (${tot0}) > LOD1 (${tot1}) > LOD2 (${tot2})`,
  );

  // Grounded trunk at y = 0 and crown-outward tilted normals (zero flat axis-aligned box wallpaper).
  const [trunkMinY] = yRange(b0.trunk.positions);
  assert.ok(Math.abs(trunkMinY) < 1e-4, `${asset} trunk not grounded at y=0 (${trunkMinY})`);
  assert.ok(
    hasTilted3dNormals(b0.leafBlocks.normals),
    `${asset} LOD0 leaf shoots must use radial 3D crown-outward normals`,
  );

  const [minY0, maxY0] = yRange(b0.leafBlocks.positions);
  const [minY1, maxY1] = yRange(b1.leafBlocks.positions);
  const [minY2, maxY2] = yRange(b2.leafBlocks.positions);
  if (asset === 'oak_tree' || asset === 'birch_tree' || asset === 'palm_tree') {
    assert.ok(minY0 >= 2.8, `${asset} local crown base ${minY0.toFixed(2)}m < 2.8m headroom`);
  }
  if (asset === 'pine_tree') {
    assert.ok(maxY0 >= 10.0, `pine_tree spire maxY ${maxY0.toFixed(2)}m must be >= 10m`);
  }
  assert.ok(
    Math.abs(maxY1 - maxY0) <= 2.4 && Math.abs(minY1 - minY0) <= 1.2,
    `${asset} LOD1 Y [${minY1.toFixed(2)},${maxY1.toFixed(2)}] drifted from LOD0 [${minY0.toFixed(2)},${maxY0.toFixed(2)}]`,
  );
  assert.ok(
    Math.abs(maxY2 - maxY0) <= 3.6 && Math.abs(minY2 - minY0) <= 2.5,
    `${asset} LOD2 Y [${minY2.toFixed(2)},${maxY2.toFixed(2)}] drifted from LOD0 [${minY0.toFixed(2)},${maxY0.toFixed(2)}]`,
  );
}

const oak = buildProceduralPropBundle('oak_tree');
for (const stream of [oak.trunk.normals, oak.leafBlocks!.normals]) {
  for (let i = 0; i < stream.length; i += 3) {
    const len = Math.hypot(stream[i]!, stream[i + 1]!, stream[i + 2]!);
    assert.ok(Math.abs(len - 1) < 1e-3, 'oak normal is unit length');
  }
}

const lodWriter = new GltfBinaryWriter();
const lodMeshes: GltfMesh[] = [];
const lodNodes: GltfNode[] = [];
const tierChildren: [number[], number[], number[]] = [[], [], []];
const testInstances = [{ asset: 'oak_tree', position: [0, 0, 0] as const, rotationY: 0, scale: 1 }];
emitGpuInstancedGroup('oak_tree', testInstances, lodWriter, lodMeshes, lodNodes, tierChildren, 0, {
  leafBlock: () => 1,
});
assert.equal(tierChildren[0].length, 2, 'LOD0 emits scatter_solid + leaf_shell instanced nodes');
assert.equal(tierChildren[1].length, 2, 'LOD1 emits scatter_solid + leaf_shell instanced nodes');
assert.equal(tierChildren[2].length, 2, 'LOD2 emits scatter_solid + leaf_shell instanced nodes');
assert.ok(lodNodes[tierChildren[0][0]!]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.equal(lodNodes[tierChildren[0][0]!]!.extras?.ashfoxRole, 'scatter_solid');
assert.equal(lodNodes[tierChildren[0][1]!]!.extras?.ashfoxRole, 'leaf_shell');
assert.equal(lodNodes[tierChildren[0][1]!]!.extras?.ashfoxCastShadow, false);
assert.equal(lodNodes[tierChildren[1][0]!]!.name, 'inst_oak_tree_LOD1');
assert.equal(lodNodes[tierChildren[2][0]!]!.name, 'inst_oak_tree_LOD2');
assert.equal(lodNodes[tierChildren[2][0]!]!.extras?.ashfoxCastShadow, false);
assert.equal(lodNodes[tierChildren[2][1]!]!.extras?.ashfoxRole, 'leaf_shell');
assert.equal(lodNodes[tierChildren[2][1]!]!.extras?.ashfoxCastShadow, false);
assert.ok(lodNodes[tierChildren[1][0]!]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.ok(lodNodes[tierChildren[2][0]!]!.extensions?.EXT_mesh_gpu_instancing !== undefined);

// 4. Dedicated 512x512 2x2 Botanical Shoot Atlas: 4 distinct species quadrants with PBR + non-overlapping palettes.
const shootAtlas = buildBotanicalShootAtlas();
assert.equal(shootAtlas.width, SHOOT_ATLAS_SIZE);
assert.equal(shootAtlas.height, SHOOT_ATLAS_SIZE);
assert.equal(shootAtlas.quadrantSize, SHOOT_QUADRANT_SIZE);
assert.equal(shootAtlas.gutterPx, SHOOT_QUADRANT_GUTTER);
const quadStats = {} as Record<
  ShootSpecies,
  { rMean: number; gMean: number; bMean: number; cov: number }
>;
const SHOOT_SPECIES_ORDER: readonly ShootSpecies[] = ['oak', 'birch', 'conifer', 'boxwood'];
for (let qIdx = 0; qIdx < SHOOT_SPECIES_ORDER.length; qIdx += 1) {
  const sp = SHOOT_SPECIES_ORDER[qIdx]!;
  const [qx, qy] = [(qIdx % 2) * SHOOT_QUADRANT_SIZE, Math.floor(qIdx / 2) * SHOOT_QUADRANT_SIZE];
  let [rSum, gSum, bSum, opaque, normRelief] = [0, 0, 0, 0, 0];
  for (let y = 0; y < SHOOT_QUADRANT_SIZE; y += 1) {
    for (let x = 0; x < SHOOT_QUADRANT_SIZE; x += 1) {
      const off = ((qy + y) * SHOOT_ATLAS_SIZE + (qx + x)) * 4;
      normRelief = Math.max(
        normRelief,
        Math.hypot(
          shootAtlas.normalRgba[off]! / 255 - 0.5,
          shootAtlas.normalRgba[off + 1]! / 255 - 0.5,
        ),
      );
      if (shootAtlas.baseRgba[off + 3]! >= 128) {
        rSum += shootAtlas.baseRgba[off]!;
        gSum += shootAtlas.baseRgba[off + 1]!;
        bSum += shootAtlas.baseRgba[off + 2]!;
        opaque += 1;
      }
    }
  }
  const cov = opaque / (SHOOT_QUADRANT_SIZE * SHOOT_QUADRANT_SIZE);
  assert.ok(cov >= 0.3 && cov <= 0.94, `${sp} shoot coverage ${(cov * 100).toFixed(1)}%`);
  assert.ok(normRelief >= 0.08, `${sp} shoot normal relief ${normRelief.toFixed(3)} >= 0.08`);
  let [bledPx, mip1Survive, mip1Total] = [0, 0, 0];
  for (let y = 0; y < SHOOT_QUADRANT_SIZE; y += 2) {
    for (let x = 0; x < SHOOT_QUADRANT_SIZE; x += 2) {
      let aSum = 0;
      for (const [dx, dy] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ] as const) {
        const off = ((qy + y + dy) * SHOOT_ATLAS_SIZE + (qx + x + dx)) * 4;
        const a = shootAtlas.baseRgba[off + 3]!;
        aSum += a;
        if (a < 128 && shootAtlas.baseRgba[off + 1]! >= 32) bledPx += 1;
      }
      if (aSum / 4 >= 128) mip1Survive += 1;
      mip1Total += 1;
    }
  }
  assert.ok(bledPx > 2000, `${sp} transparent pixels must carry dilated non-black RGB`);
  assert.ok(
    mip1Survive / mip1Total >= cov * 0.92,
    `${sp} mip1 alpha coverage ${((mip1Survive / mip1Total) * 100).toFixed(1)}% must retain >=92% of mip0 ${(cov * 100).toFixed(1)}%`,
  );
  quadStats[sp] = { rMean: rSum / opaque, gMean: gSum / opaque, bMean: bSum / opaque, cov };
}
assert.ok(quadStats.birch.rMean > quadStats.oak.rMean + 20, 'birch golden-lime brighter than oak');
assert.ok(quadStats.oak.rMean > quadStats.conifer.rMean + 10, 'oak warmer than boreal conifer');
assert.ok(
  quadStats.conifer.bMean / quadStats.conifer.gMean >
    quadStats.birch.bMean / quadStats.birch.gMean + 0.15,
  'conifer cooler blue-spruce hue than sunlit birch chartreuse',
);

// 5. Zero floating trunk gaps or detached root cells (100% 6-face connectivity from y=0).
const dirs6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;
for (const asset of [
  'oak_tree',
  'pine_tree',
  'birch_tree',
  'palm_tree',
  'dead_tree',
  'berry_shrub',
]) {
  for (let s = 1; s <= 4; s += 1) {
    const grid = buildSpeciesGrid(asset, createMulberry32(hashString(`${asset}:${s}`)));
    const seen = new Set<number>();
    const queue: [number, number, number][] = [];
    for (const k of grid.cells.keys()) {
      if (decodeVoxelY(k) === 0) {
        seen.add(k);
        queue.push([decodeVoxelX(k), 0, decodeVoxelZ(k)]);
      }
    }
    for (let i = 0; i < queue.length; i += 1) {
      const [cx, cy, cz] = queue[i]!;
      for (const [dx, dy, dz] of dirs6) {
        const nk = voxelKey(cx + dx, cy + dy, cz + dz);
        if (grid.cells.has(nk) && !seen.has(nk)) {
          seen.add(nk);
          queue.push([cx + dx, cy + dy, cz + dz]);
        }
      }
    }
    assert.equal(seen.size, grid.cells.size, `${asset}#${s} has floating disconnected voxels`);
    const minCells =
      asset === 'berry_shrub' ? 4 : asset === 'palm_tree' ? 14 : asset === 'dead_tree' ? 20 : 18;
    assert.ok(grid.cells.size >= minCells, `${asset}#${s} missing trunk`);
    if (asset !== 'dead_tree')
      assert.ok(buildProceduralPropBundle(asset).leafBlocks !== null, `${asset}`);
  }
}
console.log('worldproplod: branch-radiating 3D V-shoots and LOD0/1/2 budgets verified');
