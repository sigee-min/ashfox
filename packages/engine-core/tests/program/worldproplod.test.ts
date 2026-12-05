import assert from 'node:assert/strict';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { buildProceduralPropLod2Bundle } from '../../src/export/targets/gltf/world/worldPropLod2';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { appendChunkScatterNodes } from '../../src/export/targets/gltf/world/worldScatter';

for (const asset of ['oak_tree', 'pine_tree', 'birch_tree', 'palm_tree', 'berry_shrub']) {
  const b = buildProceduralPropBundle(asset);
  assert.ok(b.foliage !== null, `${asset} missing canopy`);
  const lod2 = buildProceduralPropLod2Bundle(asset);
  assert.ok(lod2.foliage !== null, `${asset} missing LOD2 canopy`);
  assert.ok(
    lod2.foliage.indices.length < b.foliage.indices.length,
    `${asset} LOD2 crown (${lod2.foliage.indices.length}) must be smaller than LOD0 (${b.foliage.indices.length})`,
  );
}

const oak = buildProceduralPropBundle('oak_tree');
const oakNormals = oak.foliage!.normals;
let upDotCount = 0;
for (let i = 0; i < oakNormals.length; i += 3) {
  const len = Math.hypot(oakNormals[i]!, oakNormals[i + 1]!, oakNormals[i + 2]!);
  assert.ok(Math.abs(len - 1) < 1e-3, 'oak foliage normal is unit length');
  if (oakNormals[i + 1]! > -0.2) upDotCount += 1;
}
assert.ok(upDotCount > oakNormals.length / 4, 'broadleaf spherical normals bias outward/upward');

const lodWriter = new GltfBinaryWriter(false);
const lodMeshes: GltfMesh[] = [];
const lodNodes: GltfNode[] = [];
const lodChildren: number[] = [];
const testInstances = [{ asset: 'oak_tree', position: [0, 0, 0] as const, rotationY: 0, scale: 1 }];
appendChunkScatterNodes(
  testInstances,
  lodWriter,
  lodMeshes,
  lodNodes,
  lodChildren,
  0,
  () => 1,
  true,
);
assert.ok(lodNodes[0]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.equal(lodNodes[0]!.extensions?.MSFT_lod?.ids[0], 1);
assert.equal(lodNodes[1]!.name, 'inst_oak_tree_LOD2');
assert.ok(lodNodes[1]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
console.log('worldproplod: spherical canopy normals and GPU-instanced LOD2 MSFT_lod verified');
