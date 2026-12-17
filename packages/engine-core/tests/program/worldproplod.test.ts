import { testTable, leafSpecies } from '../support/atlas';
import { leafPixels } from '../support/recipes';
import assert from 'node:assert/strict';
import * as worldScatter from '../../src/export/targets/gltf/world/worldScatter';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { buildTreeLeafBlockMaterial } from '../../src/export/targets/gltf/material/material';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { resolvePlacedPropBundle } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { emitGpuInstancedGroup } from '../../src/export/targets/gltf/world/worldScatterInst';
import { parseWorldSource } from '../../src/project/world';
import { ALL_TREE_IMPORTS, NATURAL_PROP_IMPORTS, compileTestWorld } from '../support/world';
import { testPropModels } from '../support/propbundle';

// 1. Zero legacy card/shoot/cylinder exports remain.
assert.equal('buildTreeFoliageMaterial' in worldScatter, false);
assert.equal('buildTreeLeafBlockMaterial' in worldScatter, false);

// 2. Canonical world_leaf_block material contract bound to shared 128px cluster atlas + PBR maps.
const leafMat = buildTreeLeafBlockMaterial(5, 1, 2);
assert.equal(leafMat.name, 'world_leaf_block');
assert.equal(leafMat.alphaMode, 'MASK');
assert.equal(leafMat.alphaCutoff, 0.5);
assert.equal(leafMat.doubleSided, true);
assert.equal(leafMat.pbrMetallicRoughness?.baseColorTexture?.index, 5);
assert.equal(leafMat.pbrMetallicRoughness?.metallicRoughnessTexture?.index, 1);
assert.equal(leafMat.occlusionTexture?.index, 1);
assert.equal(leafMat.normalTexture?.index, 2);

// 3. Terrain-fused Z^3 voxel block trees & cutout leaf blocks across LOD0 / LOD1 / LOD2.
const speciesAssets = [
  'english_oak',
  'scots_pine',
  'silver_birch',
  'savanna_cypress',
  'berry_bush',
  'field_hedge',
] as const;

for (const asset of speciesAssets) {
  const src = `ashfox 1
world lod_probe_${asset} {
${ALL_TREE_IMPORTS}
${NATURAL_PROP_IMPORTS}
  terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter s { asset = ${asset}; biome = any; density = 0.25; min_spacing = 9; avoid = [settlements]; }
}`;
  const prod = compileTestWorld(parseWorldSource(src, `${asset}.ashfox`));
  assert.ok(prod.scatters.length >= 2, `${asset} must place instances`);
  const lod0 = buildVoxelRegionMesh(prod, -32, -32, 64, 1);
  const lod1 = buildVoxelRegionMesh(prod, -32, -32, 64, 2, {
    downsample: { mode: 'ceilMax', layerM: 2, baseStepM: 1 },
  });
  const lod2 = buildVoxelRegionMesh(prod, -32, -32, 64, 4, {
    downsample: { mode: 'ceilMax', layerM: 4, baseStepM: 1 },
  });
  assert.ok(lod0.leaves !== null, `${asset} missing LOD0 crown leaf clusters`);
  assert.ok(lod1.leaves !== null, `${asset} missing LOD1 crown leaf clusters`);
  assert.ok(lod2.leaves !== null, `${asset} missing LOD2 crown leaf clusters (no cube fallback)`);
  const t0 = lod0.leaves.indices.length / 3;
  const t1 = lod1.leaves.indices.length / 3;
  const t2 = lod2.leaves.indices.length / 3;
  assert.ok(
    t0 > t1 && t1 >= t2 && t2 > 0,
    `${asset} expected LOD0 (${t0}) > LOD1 (${t1}) >= LOD2 (${t2}) > 0`,
  );

  // All leaf normals must be finite unit dome normals (smoothly blended, not axis-aligned cubes).
  const normals = lod0.leaves.normals;
  let nonAxisCount = 0;
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i]!;
    const ny = normals[i + 1]!;
    const nz = normals[i + 2]!;
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-4, `${asset} leaf normal unit length`);
    const maxAxis = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz));
    if (maxAxis < 0.995) nonAxisCount += 1;
  }
  assert.ok(
    nonAxisCount > (normals.length / 3) * 0.5,
    `${asset} crown normals must be blended dome normals, not axis-aligned cube normals`,
  );
}

// 4. GPU instancing for custom village/POI props stays clean and solid-only.
const lodWriter = new GltfBinaryWriter();
const lodMeshes: GltfMesh[] = [];
const lodNodes: GltfNode[] = [];
const tierChildren: [number[], number[], number[]] = [[], [], []];
const testInstances = [
  {
    asset: 'village_well' as const,
    position: [0, 0, 0] as const,
    rotationY: 0,
    scale: 1,
  },
];
const unitBounds = { center: [0, 0, 0] as const, halfExtent: [1, 1, 1] as const };
emitGpuInstancedGroup(
  ['village_well', testInstances, resolvePlacedPropBundle(testInstances[0]!, testPropModels())],
  lodWriter,
  lodMeshes,
  lodNodes,
  tierChildren,
  [unitBounds, unitBounds, unitBounds],
  {
    surface: testTable,
    solid: 0,
    emissive: -1,
  },
);
assert.equal(tierChildren[0].length, 1);
assert.equal(tierChildren[1].length, 1);
assert.equal(tierChildren[2].length, 1);
assert.ok(lodNodes[tierChildren[0][0]!]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.equal(lodNodes[tierChildren[0][0]!]!.extras?.ashfoxRole, 'scatter_solid');
assert.equal(lodNodes[tierChildren[1][0]!]!.name, 'inst_village_well_LOD1');
assert.equal(lodNodes[tierChildren[2][0]!]!.name, 'inst_village_well_LOD2');
assert.equal(lodNodes[tierChildren[2][0]!]!.extras?.ashfoxCastShadow, false);

// Per-species coverage and colour.
const stats = {} as Record<
  string,
  { rMean: number; gMean: number; bMean: number; cov: number; redPx: number }
>;

for (let i = 0; i < leafSpecies.length; i += 1) {
  const sp = leafSpecies[i]!;
  const pixels = leafPixels(sp);
  let [rSum, gSum, bSum, opaque, bled, redPx] = [0, 0, 0, 0, 0, 0];
  assert.equal(pixels.length, 128 * 128 * 4);
  for (let off = 0; off < pixels.length; off += 4) {
    const [r, g, b, a] = [pixels[off]!, pixels[off + 1]!, pixels[off + 2]!, pixels[off + 3]!];
    assert.ok(a === 0 || a === 255, `${sp} alpha must be binary {0, 255}, got ${a}`);
    if (a === 255) {
      rSum += r;
      gSum += g;
      bSum += b;
      opaque += 1;
      if (r > g + 60) redPx += 1;
    } else if (r + g + b >= 24) {
      bled += 1;
    }
  }
  const total = pixels.length / 4;
  const cov = opaque / total;
  assert.ok(
    cov >= 0.25 && cov <= 0.88,
    `${sp} opaque coverage ${(cov * 100).toFixed(1)}% in [25%, 88%]`,
  );
  assert.equal(bled, total - opaque, `${sp} every transparent pixel must carry dilated RGB`);
  stats[sp] = {
    rMean: rSum / opaque,
    gMean: gSum / opaque,
    bMean: bSum / opaque,
    cov,
    redPx,
  };
}

assert.ok(stats.birch!.rMean > stats.oak!.rMean + 25, 'birch golden-lime brighter than oak');
assert.ok(stats.oak!.rMean > stats.conifer!.rMean + 15, 'oak warmer than boreal conifer');
assert.ok(
  stats.conifer!.bMean / stats.conifer!.gMean > stats.birch!.bMean / stats.birch!.gMean + 0.2,
  'conifer cooler blue-spruce hue than birch',
);
assert.ok(stats.berry!.redPx >= 200, 'berry leaf cluster must feature crimson berry clusters');

console.log(
  'worldproplod: crown-lobe clusters across LOD0/1/2, dome normals, and 128px species atlas verified',
);
