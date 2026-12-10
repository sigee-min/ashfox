import assert from 'node:assert/strict';
import * as worldScatter from '../../src/export/targets/gltf/world/worldScatter';
import * as worldPropShapes from '../../src/export/targets/gltf/world/worldPropShapes';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { buildTreeLeafBlockMaterial } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { emitGpuInstancedGroup } from '../../src/export/targets/gltf/world/worldScatterInst';
import {
  LEAF_ATLAS_COLS,
  LEAF_ATLAS_H,
  LEAF_ATLAS_ROWS,
  LEAF_ATLAS_W,
  LEAF_SPECIES_IDS,
  LEAF_TILE_PX,
  buildLeafBlockAtlas,
  type LeafBlockSpecies,
} from '../../src/textures/procedural/leafBlockAtlas';
import { parseWorldSource } from '../../src/project/world';
import { ALL_TREE_IMPORTS, compileTestWorld } from '../support/world';

// 1. Zero legacy card/shoot/cylinder exports remain.
assert.equal('buildSpeciesCanopy' in worldPropShapes, false);
assert.equal('buildSpeciesLeafGrid' in worldPropShapes, false);
assert.equal('buildSpeciesRimSprigs' in worldPropShapes, false);
assert.equal('buildSpeciesBotanicalShell' in worldPropShapes, false);
assert.equal('buildSpeciesGrid' in worldPropShapes, false);
assert.equal('buildTreeFoliageMaterial' in worldScatter, false);
assert.equal('buildTreeLeafBlockMaterial' in worldScatter, false);

// 2. Canonical world_leaf_block material contract bound directly to single 16x16 cutout leaf atlas.
const leafMat = buildTreeLeafBlockMaterial(4);
assert.equal(leafMat.name, 'world_leaf_block');
assert.equal(leafMat.alphaMode, 'MASK');
assert.equal(leafMat.alphaCutoff, 0.5);
assert.equal(leafMat.doubleSided, false);
assert.equal(leafMat.pbrMetallicRoughness?.baseColorTexture?.index, 4);
assert.equal(leafMat.pbrMetallicRoughness?.metallicRoughnessTexture, undefined);
assert.equal(leafMat.normalTexture, undefined);

// 3. Terrain-fused Z^3 voxel block trees & cutout leaf blocks across LOD0 / LOD1 / LOD2.
const speciesAssets = [
  'english_oak',
  'scots_pine',
  'silver_birch',
  'savanna_cypress',
  'berry_shrub',
  'village_hedge',
] as const;

for (const asset of speciesAssets) {
  const src = `ashfox 1
world lod_probe_${asset} {
${ALL_TREE_IMPORTS}
  terrain { size = 64u; chunk_size = 64u; seed = 13; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter s { asset = ${asset}; biome = any; density = 0.25; min_spacing = 9; avoid = []; }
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
  assert.ok(lod0.leaves !== null, `${asset} missing LOD0 voxel leaf blocks`);
  assert.ok(lod1.leaves !== null, `${asset} missing LOD1 downsampled leaf blocks`);
  const t0 = lod0.leaves.indices.length / 3;
  const t1 = lod1.leaves.indices.length / 3;
  const t2 = lod2.leaves ? lod2.leaves.indices.length / 3 : 0;
  assert.ok(t0 > t1 && t1 >= t2, `${asset} expected LOD0 (${t0}) > LOD1 (${t1}) >= LOD2 (${t2})`);

  // All leaf normals must be strict axis-aligned unit voxel normals.
  const normals = lod0.leaves.normals;
  for (let i = 0; i < normals.length; i += 3) {
    const nx = normals[i]!;
    const ny = normals[i + 1]!;
    const nz = normals[i + 2]!;
    const len = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(len - 1) < 1e-4, `${asset} leaf normal unit length`);
    const axisCount = [nx, ny, nz].filter((v) => Math.abs(v) > 0.5).length;
    assert.equal(axisCount, 1, `${asset} leaf normal must be axis-aligned`);
  }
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
emitGpuInstancedGroup('village_well', testInstances, lodWriter, lodMeshes, lodNodes, tierChildren, {
  solid: 0,
  emissive: -1,
});
assert.equal(tierChildren[0].length, 1);
assert.equal(tierChildren[1].length, 1);
assert.equal(tierChildren[2].length, 1);
assert.ok(lodNodes[tierChildren[0][0]!]!.extensions?.EXT_mesh_gpu_instancing !== undefined);
assert.equal(lodNodes[tierChildren[0][0]!]!.extras?.ashfoxRole, 'scatter_solid');
assert.equal(lodNodes[tierChildren[1][0]!]!.name, 'inst_village_well_LOD1');
assert.equal(lodNodes[tierChildren[2][0]!]!.name, 'inst_village_well_LOD2');
assert.equal(lodNodes[tierChildren[2][0]!]!.extras?.ashfoxCastShadow, false);

// 5. Crisp 64x64 (4x4 of 16x16, 16 species slots) pixel-art cutout leaf block atlas verification.
const leafAtlas = buildLeafBlockAtlas();
assert.equal(leafAtlas.width, LEAF_ATLAS_W);
assert.equal(leafAtlas.height, LEAF_ATLAS_H);
assert.equal(leafAtlas.tilePx, LEAF_TILE_PX);
assert.equal(leafAtlas.cols, LEAF_ATLAS_COLS);
assert.equal(leafAtlas.rows, LEAF_ATLAS_ROWS);

const stats = {} as Record<
  LeafBlockSpecies,
  { rMean: number; gMean: number; bMean: number; cov: number; redPx: number }
>;

for (let i = 0; i < LEAF_SPECIES_IDS.length; i += 1) {
  const sp = LEAF_SPECIES_IDS[i]!;
  const ox = (i % LEAF_ATLAS_COLS) * LEAF_TILE_PX;
  const oy = Math.floor(i / LEAF_ATLAS_COLS) * LEAF_TILE_PX;
  let [rSum, gSum, bSum, opaque, bled, redPx] = [0, 0, 0, 0, 0, 0];
  for (let y = 0; y < LEAF_TILE_PX; y += 1) {
    for (let x = 0; x < LEAF_TILE_PX; x += 1) {
      const off = ((oy + y) * LEAF_ATLAS_W + (ox + x)) * 4;
      const [r, g, b, a] = [
        leafAtlas.rgba[off]!,
        leafAtlas.rgba[off + 1]!,
        leafAtlas.rgba[off + 2]!,
        leafAtlas.rgba[off + 3]!,
      ];
      assert.ok(a === 0 || a === 255, `${sp} alpha must be binary {0, 255}, got ${a}`);
      if (a === 255) {
        rSum += r;
        gSum += g;
        bSum += b;
        opaque += 1;
        if (r > g + 60) redPx += 1;
      } else if (g >= 24) {
        bled += 1;
      }
    }
  }
  const total = LEAF_TILE_PX * LEAF_TILE_PX;
  const cov = opaque / total;
  assert.ok(
    cov >= 0.64 && cov <= 0.8,
    `${sp} opaque coverage ${(cov * 100).toFixed(1)}% in [64%, 80%]`,
  );
  assert.equal(bled, total - opaque, `${sp} every transparent pore must carry dilated RGB`);
  stats[sp] = {
    rMean: rSum / opaque,
    gMean: gSum / opaque,
    bMean: bSum / opaque,
    cov,
    redPx,
  };
}

assert.ok(stats.birch.rMean > stats.oak.rMean + 25, 'birch golden-lime brighter than oak');
assert.ok(stats.oak.rMean > stats.conifer.rMean + 15, 'oak warmer than boreal conifer');
assert.ok(
  stats.conifer.bMean / stats.conifer.gMean > stats.birch.bMean / stats.birch.gMean + 0.2,
  'conifer cooler blue-spruce hue than birch',
);
assert.ok(stats.berry.redPx >= 12, 'berry leaf tile must feature crimson berry pixel clusters');

console.log(
  'worldproplod: Z3 voxel block trees, LOD0/1/2 leaf blocks, and 16x16 cutout leaf atlas verified',
);
