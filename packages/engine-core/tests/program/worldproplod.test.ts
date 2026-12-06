import assert from 'node:assert/strict';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { createMulberry32 } from '../../src/math/rng';
import {
  buildSpeciesLeafGrid,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
  type VoxelGrid,
} from '../../src/export/targets/gltf/world/worldPropShapes';
import * as worldPropTrees from '../../src/export/targets/gltf/world/worldPropTrees';
import * as worldPropShapes from '../../src/export/targets/gltf/world/worldPropShapes';
import {
  buildProceduralPropLod1Bundle,
  buildProceduralPropLod2Bundle,
} from '../../src/export/targets/gltf/world/worldPropLod2';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildTreeLeafBlockMaterial } from '../../src/export/targets/gltf/world/worldScatter';
import { emitGpuInstancedGroup } from '../../src/export/targets/gltf/world/worldScatterInst';
import * as worldScatter from '../../src/export/targets/gltf/world/worldScatter';

const countUnmergedVoxelFaces = (grid: VoxelGrid): number => {
  let count = 0;
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ] as const;
  for (const k of grid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    for (const [dx, dy, dz] of dirs) {
      if (dy === -1 && y === 0) continue;
      if (!grid.cells.has(voxelKey(x + dx, y + dy, z + dz))) count += 1;
    }
  }
  return count;
};

// 1. Zero legacy outer card-shell or sprig exports remain.
assert.equal('pushCoreLobeCards' in worldPropTrees, false);
assert.equal('buildBroadleafCanopy' in worldPropTrees, false);
assert.equal('buildConiferCanopy' in worldPropTrees, false);
assert.equal('buildSpeciesCanopy' in worldPropShapes, false);
assert.equal('buildCrownRimSprigs' in worldPropTrees, false);
assert.equal('buildSpeciesRimSprigs' in worldPropShapes, false);
assert.equal('buildSpeciesBotanicalShell' in worldPropShapes, false);
assert.equal('buildCrownBotanicalShell' in worldPropTrees, false);
assert.equal('buildTreeFoliageMaterial' in worldScatter, false);

// 2. Single-sided world_leaf_block material contract.
assert.equal(buildTreeLeafBlockMaterial().doubleSided, false);

const yRange = (pos: readonly number[]): readonly [number, number] => {
  let [minY, maxY] = [Infinity, -Infinity];
  for (let i = 1; i < pos.length; i += 3) {
    if (pos[i]! < minY) minY = pos[i]!;
    if (pos[i]! > maxY) maxY = pos[i]!;
  }
  return [minY, maxY];
};

// 3. Clean 1.0m tree block counts (~22-40 blocks/tree) and pine tiered pyramid tapering to 1x1x1m apex.
for (const treeAsset of ['oak_tree', 'birch_tree', 'pine_tree'] as const) {
  const grid = buildSpeciesLeafGrid(
    treeAsset,
    createMulberry32(hashString(treeAsset) ^ 0x9e3779b9),
  )!;
  assert.equal(grid.size, 1.0, `${treeAsset} leaf grid unified onto 1.0m blocks`);
  assert.ok(
    grid.cells.size >= 22 && grid.cells.size <= 40,
    `${treeAsset} block count ${grid.cells.size} outside [22, 40]`,
  );
}
{
  const pineGrid = buildSpeciesLeafGrid(
    'pine_tree',
    createMulberry32(hashString('pine_tree') ^ 0x9e3779b9),
  )!;
  let maxY = -Infinity;
  for (const k of pineGrid.cells.keys()) maxY = Math.max(maxY, decodeVoxelY(k));
  const apexCells = [...pineGrid.cells.keys()].filter((k) => decodeVoxelY(k) === maxY);
  assert.equal(apexCells.length, 1, 'pine_tree tapers cleanly to a 1x1x1m crown apex');
  assert.ok(maxY >= 14, `pine_tree apex y=${maxY} >= 14`);
}

// 4. 3-layer volumetric LOD0 (opaque core + greedy shell + edge/interior lattice),
//    4-tri/face LOD1 (opaque core + greedy shell only), and 2-tri/face opaque-only LOD2.
for (const asset of [
  'oak_tree',
  'pine_tree',
  'birch_tree',
  'palm_tree',
  'berry_shrub',
  'village_hedge',
]) {
  const b = buildProceduralPropBundle(asset);
  assert.ok(b.leafBlocks !== null, `${asset} missing LOD0 leafBlocks shell`);
  assert.equal('foliage' in b, false, `${asset} must not emit legacy outer foliage cards`);

  if (asset !== 'berry_shrub' && asset !== 'village_hedge') {
    for (const part of [b.leafBlocks]) {
      let minCrownY = Infinity;
      for (let i = 1; i < part.positions.length; i += 3) {
        if (part.positions[i]! < minCrownY) minCrownY = part.positions[i]!;
      }
      assert.ok(minCrownY >= 3.4, `${asset} local crown base ${minCrownY.toFixed(2)}m < 3.4m`);
    }
  }

  const lod1 = buildProceduralPropLod1Bundle(asset);
  assert.ok(lod1.leafBlocks !== null, `${asset} missing LOD1 greedy leafBlocks shell`);
  assert.ok(
    lod1.leafBlocks.indices.length < b.leafBlocks.indices.length,
    `${asset} LOD1 leafBlocks (${lod1.leafBlocks.indices.length}) must be lighter than LOD0 (${b.leafBlocks.indices.length})`,
  );

  const lod1Grid = buildSpeciesLeafGrid(
    asset,
    createMulberry32(hashString(asset) ^ 0x9e3779b9),
    1.0,
  )!;
  const rawFaces = countUnmergedVoxelFaces(lod1Grid);
  const mergedQuads = lod1.leafBlocks.indices.length / 6;
  const reduction = 1 - mergedQuads / rawFaces;
  assert.ok(
    mergedQuads <= rawFaces &&
      (asset !== 'village_hedge' || reduction >= 0.2) &&
      (asset !== 'oak_tree' && asset !== 'pine_tree' ? true : mergedQuads < rawFaces),
    `${asset} LOD1 greedy reduction ${(reduction * 100).toFixed(1)}% (${mergedQuads}/${rawFaces}) invalid`,
  );
  assert.ok(
    lod1.leafBlocks.indices.length <= b.leafBlocks.indices.length * 0.5,
    `${asset} LOD1 must shed >= 50% of LOD0 2.5D edge/lattice indices`,
  );

  const lod2 = buildProceduralPropLod2Bundle(asset);
  assert.equal(lod2.leafBlocks, null, `${asset} LOD2 must emit 0 cutout leafBlocks draws`);
  assert.ok(lod2.trunk.uv1 !== undefined, `${asset} LOD2 opaque hull keeps sway uv1`);
  assert.ok(
    lod2.trunk.indices.length < b.trunk.indices.length + b.leafBlocks.indices.length,
    `${asset} LOD2 total indices must be smaller than LOD0`,
  );

  const [minY0, maxY0] = yRange(b.leafBlocks.positions);
  const [minY1, maxY1] = yRange(lod1.leafBlocks.positions);
  const [minY2, maxY2] = yRange(lod2.trunk.positions);
  const lod2Voxel =
    asset === 'berry_shrub' || asset === 'village_hedge' ? 1.0 : asset === 'palm_tree' ? 1.5 : 2.0;
  assert.ok(
    Math.abs(minY1 - minY0) <= 1.0 + 1e-4 && Math.abs(maxY1 - maxY0) <= 1.0 + 1e-4,
    `${asset} LOD1 Y [${minY1},${maxY1}] drifted from LOD0 [${minY0},${maxY0}]`,
  );
  assert.ok(
    minY2 <= minY0 + lod2Voxel && Math.abs(maxY2 - maxY0) <= lod2Voxel + 1e-4,
    `${asset} LOD2 Y [${minY2},${maxY2}] drifted from LOD0 [${minY0},${maxY0}]`,
  );
}

const oak = buildProceduralPropBundle('oak_tree');
const oakNormals = oak.leafBlocks!.normals;
for (let i = 0; i < oakNormals.length; i += 3) {
  const len = Math.hypot(oakNormals[i]!, oakNormals[i + 1]!, oakNormals[i + 2]!);
  assert.ok(Math.abs(len - 1) < 1e-3, 'oak leaf-block normal is unit length');
}

const lodWriter = new GltfBinaryWriter();
const lodMeshes: GltfMesh[] = [];
const lodNodes: GltfNode[] = [];
const lodChildren: number[] = [];
const testInstances = [{ asset: 'oak_tree', position: [0, 0, 0] as const, rotationY: 0, scale: 1 }];
emitGpuInstancedGroup('oak_tree', testInstances, lodWriter, lodMeshes, lodNodes, lodChildren, 0, {
  leafBlock: () => 1,
});
assert.ok(lodNodes[0]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.deepEqual(lodNodes[0]!.extensions?.MSFT_lod?.ids, [1, 2]);
assert.equal(lodNodes[1]!.name, 'inst_oak_tree_LOD1');
assert.equal(lodNodes[2]!.name, 'inst_oak_tree_LOD2');
assert.ok(lodNodes[1]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.ok(lodNodes[2]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
console.log('worldproplod: 1x1x1m volumetric 3-layer foliage and LOD0/1/2 verified');
