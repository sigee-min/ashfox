import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { testLayer, testRecord, records } from '../support/atlas';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { placementBounds } from '../../src/compiler/world/footprint';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';

import {
  addSubVoxelWorld,
  getLayerLocal,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { downsampleChunkVolume } from '../../src/export/targets/gltf/world/worldVolPyramid';
import { parseWorldSource } from '../../src/project/world';
import { chunkTerrainMesh, decodePrimitive, parseGlb } from './blockglb';
import { VILLAGE_TREE_IMPORTS, testWorldKits, testWorldTrees } from '../support/world';
import { compileWithStdLook } from '../support/look';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

// 1. Hard-cut assertion: deleted legacy geometry & shell modules MUST NOT exist anywhere.
const REMOVED_LEGACY_FILES = [
  'packages/engine-core/src/export/targets/gltf/world/worldBridge.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldBridgeArch.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldBridgePart.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldPlinth.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldSettleMesh.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldArchMesh.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldFeatures.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldOverhangs.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldSubMesh.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldSubProps.ts',
];
for (const rel of REMOVED_LEGACY_FILES) {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `legacy file deleted: ${rel}`);
}

const buildTestHouseRef = (): WorldStructureRef => {
  const states = [
    'minecraft:air',
    'minecraft:stone_bricks',
    'minecraft:white_terracotta',
    'minecraft:deepslate_tiles',
    'minecraft:oak_door[facing=north,half=lower]',
    'minecraft:red_bed[facing=south,part=foot]',
  ];
  const [w, h, d] = [6, 5, 6] as const;
  const voxels = new Int32Array(w * h * d);
  for (let y = 0; y < h; y += 1) {
    for (let z = 0; z < d; z += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * d + z) * w + x;
        const edge = x === 0 || x === w - 1 || z === 0 || z === d - 1;
        if (y === 0) voxels[idx] = 1;
        else if (y === h - 1) voxels[idx] = 3;
        else if (edge) voxels[idx] = x === 2 && z === 0 && y === 1 ? 4 : 2;
        else if (x === 2 && z === 3 && y === 1) voxels[idx] = 5;
      }
    }
  }
  const grid: StructureGrid = {
    id: 'house_voxel_test',
    trim: testStructureCatalog.trim,
    dataVersion: 1,
    density: 1,
    seed: 1,
    size: [w, h, d],
    originY: 0,
    states: states.map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(w * h * d).fill(null),
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 1,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 1,
      facadeCount: 4,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
  return {
    id: 'house_voxel_test',
    size: [w, h, d],
    emissiveAliases: {},
    grid,
    blockDescriptors: states.map(cell).map(describeBlockState),
  };
};

const Z3_WORLD_SRC = `ashfox 1
world z3_grand_finale {
${VILLAGE_TREE_IMPORTS}
  import "./house.ashfox" as house_voxel_test;
  terrain { size = 128u; chunk_size = 64u; seed = 77; sea_level = 0; ocean_floor = -8; hydrology { rivers = 1; lakes = false; } }
  region main_land { landform = continent; at = (0, 0); radius = 60; elevation = 48; climate = temperate; blend = 12; }
  settlement citadel {
    at = (-28, 0);
    radius = 24;
    tier = town;
    plan = plaza_ring;
    palette = timber_stone;
    buildings { house_voxel_test as house_a; }
  }
  settlement east_post { at = (28, 0); radius = 14; }
  road main_rd { from = citadel; to = east_post; width = 5; surface = cobble; }
  bridge river_arch { on = main_rd; at = (0, 0); span = 12; width = 5; style = arch; }
}`;

const unit = parseWorldSource(Z3_WORLD_SRC, 'z3_grand_finale.ashfox');
const houseRef = buildTestHouseRef();
const prod = compileWithStdLook(unit, {
  trees: testWorldTrees(unit),
  file: 'z3_grand_finale.ashfox',
  structures: new Map([...testWorldKits(), ['house_voxel_test', houseRef]]),
});

// 2. Every rotated footprint starts on a voxel edge with cardinal facing.
const placements = prod.settlements.flatMap((s) => s.placements);
assert.ok(placements.length >= 1, 'must compile placed building');
for (const p of placements) {
  const { minX, minZ } = placementBounds(p);
  assert.ok(Number.isInteger(minX), `footprint minX integer: ${minX}`);
  assert.ok(Number.isInteger(p.position[1]), `placement y integer: ${p.position[1]}`);
  assert.ok(Number.isInteger(minZ), `footprint minZ integer: ${minZ}`);
  assert.equal(((p.facingDeg % 90) + 90) % 90, 0, `facing cardinal: ${p.facingDeg}`);
}

// 3. Single opaque voxel material across LOD0/1/2 (0 KHR_texture_transform material clones) & 1m unstretched UVs.
const bundle = buildWorldGltfBundle(prod);
const voxelMaterialsAcrossChunks = new Set<string>();
let sawArchLayerInLod0 = false;
let sawArchLayerInLod1 = false;
let sawArchLayerInLod2 = false;

for (const ch of bundle.chunks) {
  const { doc } = parseGlb(ch.glbBytes);
  const opaqueVoxelMats = (doc.materials ?? []).filter((m) =>
    (m.name ?? '').startsWith('world_voxel_terrain_pbr'),
  );
  assert.equal(
    opaqueVoxelMats.length,
    1,
    `chunk ${ch.cx},${ch.cz} has exactly 1 opaque terrain/arch material`,
  );
  for (const m of opaqueVoxelMats) voxelMaterialsAcrossChunks.add(m.name!);

  for (const lod of [0, 1, 2] as const) {
    const mesh = chunkTerrainMesh(ch.glbBytes, ch.cx, ch.cz, lod);
    if (!mesh) continue;
    for (let i = 1; i < mesh.uv1.length; i += 2) {
      const layer = Math.round(mesh.uv1[i]! * 255);
      if (testRecord(bundle.surfaceIds[layer]!).value.flags.architecture) {
        if (lod === 0) sawArchLayerInLod0 = true;
        if (lod === 1) sawArchLayerInLod1 = true;
        if (lod === 2) sawArchLayerInLod2 = true;
      }
    }
    if (lod === 0) {
      assert.equal(opaqueVoxelMats[0]?.extras?.ashfoxTerrainArray?.uvScale, 1 / 256);
      for (let t = 0; t + 5 < mesh.indices.length; t += 6) {
        const vs = [
          mesh.indices[t]!,
          mesh.indices[t + 1]!,
          mesh.indices[t + 2]!,
          mesh.indices[t + 3]!,
          mesh.indices[t + 4]!,
          mesh.indices[t + 5]!,
        ];
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity,
          minZ = Infinity,
          maxZ = -Infinity;
        let minU = Infinity,
          maxU = -Infinity,
          minV = Infinity,
          maxV = -Infinity;
        for (const vi of vs) {
          const px = mesh.positions[vi * 3]!;
          const py = mesh.positions[vi * 3 + 1]!;
          const pz = mesh.positions[vi * 3 + 2]!;
          minX = Math.min(minX, px);
          maxX = Math.max(maxX, px);
          minY = Math.min(minY, py);
          maxY = Math.max(maxY, py);
          minZ = Math.min(minZ, pz);
          maxZ = Math.max(maxZ, pz);
          const u = mesh.uvs[vi * 2]!;
          const v = mesh.uvs[vi * 2 + 1]!;
          minU = Math.min(minU, u);
          maxU = Math.max(maxU, u);
          minV = Math.min(minV, v);
          maxV = Math.max(maxV, v);
        }
        const spanX = maxX - minX;
        const spanY = maxY - minY;
        const spanZ = maxZ - minZ;
        const layer = Math.round(mesh.uv1[vs[0]! * 2 + 1]! * 255);
        const fit = ['lantern', 'soul_lantern'].some(
          (id) => bundle.surfaceIds[layer] === testRecord(id).id,
        );
        const wSpan = fit ? 1 : spanY < 1e-3 ? spanX : Math.max(spanX, spanZ);
        const hSpan = fit ? 1 : spanY < 1e-3 ? spanZ : spanY;
        assert.ok(
          Math.abs(maxU - minU - wSpan) < 5e-3,
          `decoded GLB U span: du=${maxU - minU} w=${wSpan}`,
        );
        assert.ok(
          Math.abs(maxV - minV - hSpan) < 5e-3,
          `decoded GLB V span: dv=${maxV - minV} h=${hSpan}`,
        );
      }
    }
  }
}

assert.equal(
  voxelMaterialsAcrossChunks.size,
  1,
  '1 canonical world_voxel_terrain_pbr material across world',
);
assert.equal(sawArchLayerInLod0, true, 'LOD0 chunks bake architectural/bridge layers');
assert.equal(sawArchLayerInLod1, true, 'LOD1 chunks downsample architectural/bridge layers');
assert.equal(sawArchLayerInLod2, true, 'LOD2 chunks downsample architectural/bridge layers');

// 4. Placed StructureGrid furniture=true cleared cleanly without baking furniture voxels into shell, and worldSettle strips exterior shells.
const villageReg = buildVoxelRegionMesh(prod, -64, -64, 64, 1);
assert.ok(villageReg.terrain.indices.length > 0);
const settleTs = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/render-core/src/worldSettle.ts'),
  'utf8',
);
assert.equal(/buildInstancedShellGroup|mountSingleStructure/.test(settleTs), false);
assert.match(settleTs, /INTERIOR_PROP_CULL_M = 64/);

// 5. world_horizon encodes architectural skyline palette layers in its vertex UVs.
const horizonGlb = buildWorldHorizonGlb(prod);
const { doc: hDoc, bin: hBin } = parseGlb(horizonGlb);
const hNode = hDoc.nodes.find((n) => n.mesh === 0)!;
const hPrim = decodePrimitive(hDoc, hBin, hNode, 0);
const hImages = (hDoc as { readonly images?: readonly { readonly bufferView?: number }[] }).images;
const hImgBv = hDoc.bufferViews[hImages?.[0]?.bufferView ?? 0]!;
const hWidth = hBin.getUint32((hImgBv.byteOffset ?? 0) + 16, false);
const hDistinctSlots = new Set<number>();
for (let i = 0; i < hPrim.uvs.length; i += 2) {
  hDistinctSlots.add(Math.round(hPrim.uvs[i]! * hWidth - 0.5));
}
assert.ok(
  Array.from(hDistinctSlots).some((u) => records[u]?.value.flags.architecture),
  'world_horizon includes architectural skyline palette slots',
);

// 6 & 7. Large 128m chunk fallback preserves LOD1/LOD2 architecture & maps >64m offsets via vol.stepM.
const assertLargeChunkAndStepCoords = (): void => {
  const src128 = `ashfox 1
world z3_chunk128 {
${VILLAGE_TREE_IMPORTS}
  import "./house.ashfox" as house_voxel_test;
  terrain { size = 128u; chunk_size = 128u; seed = 11; sea_level = -8; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region land { landform = continent; at = (0, 0); radius = 90; elevation = 12; climate = temperate; blend = 0; }
  settlement far_keep {
    at = (40, 0);
    radius = 16;
    tier = village;
    buildings { house_voxel_test as far_house; }
  }
}`;
  const unit128 = parseWorldSource(src128, 'z3_chunk128.ashfox');
  const prod128 = compileWithStdLook(unit128, {
    trees: testWorldTrees(unit128),
    file: 'z3_chunk128.ashfox',
    structures: new Map([...testWorldKits(), ['house_voxel_test', houseRef]]),
  });
  const b128 = buildWorldGltfBundle(prod128);
  assert.equal(b128.chunks.length, 1);
  for (const lod of [1, 2] as const) {
    const m = chunkTerrainMesh(b128.chunks[0]!.glbBytes, 0, 0, lod)!;
    let farArchVerts = 0;
    for (let i = 0; i < m.uv1.length / 2; i += 1) {
      const layer = Math.round(m.uv1[i * 2 + 1]! * 255);
      const vx = m.positions[i * 3]!;
      if (testRecord(b128.surfaceIds[layer]!).value.flags.architecture && vx >= 24 && vx <= 58)
        farArchVerts += 1;
    }
    assert.ok(farArchVerts > 0, `128m chunk LOD${lod} preserves far architecture at >64m offset`);
  }
  const step2Reg = buildVoxelRegionMesh(prod128, -64, -64, 128, 2);
  let [hitsAtTarget, doubledHits] = [0, 0];
  for (let i = 0; i < (step2Reg.terrain.uv1?.length ?? 0) / 2; i += 1) {
    const layer = Math.round(step2Reg.terrain.uv1![i * 2 + 1]! * 255);
    if (!records[layer]!.value.flags.architecture) continue;
    const vx = step2Reg.terrain.positions[i * 3]!;
    if (vx >= 24 && vx <= 58) hitsAtTarget += 1;
    if (vx > 65) doubledHits += 1;
  }
  assert.ok(hitsAtTarget > 0, 'stepM=2 maps structure >64m from origin to exact world coords');
  assert.equal(doubledHits, 0, 'stepM=2 must not double world offsets');
};
assertLargeChunkAndStepCoords();

// 8. Sub-voxel slabs/stairs contribute occupancy & material to pooled LOD1/LOD2 pyramid cells.
const assertSubVoxelPyramidPooling = (): void => {
  const flatSrc = `ashfox 1
world z3_sub_pool {
  terrain { size = 64u; chunk_size = 64u; seed = 5; sea_level = -8; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 64; elevation = 8; climate = temperate; blend = 0; }
}`;
  const flatProd = compileWithStdLook(parseWorldSource(flatSrc, 'z3_sub_pool.ashfox'));
  const sc0 = ensureChunkColumnScratch(null, 66 * 66);
  fillChunkColumnScratch(flatProd, -32, -32, 1, 64, sc0);
  const vol0 = buildChunkVoxelVolume(flatProd, sc0, -32, -32, 64, 1, 1);
  stampWorldArchBlocks(vol0, flatProd);
  const roofLayer = testLayer('arch_roof_clay');
  const kinds = ['slab', 'stair', 'wall', 'fence'] as const;
  for (let z = 0; z < 4; z += 1) {
    for (let x = 0; x < 4; x += 1) {
      addSubVoxelWorld(vol0, x, 4, z, kinds[z]!, roofLayer, 0, 'bottom');
    }
  }
  assert.equal(vol0.subVoxels.length, 16);
  for (const factor of [2, 4] as const) {
    const n = 64 / factor;
    const scLod = ensureChunkColumnScratch(null, (n + 2) * (n + 2));
    fillChunkColumnScratch(flatProd, -32, -32, factor, n, scLod);
    const pooled = downsampleChunkVolume(vol0, scLod, flatProd, factor);
    const lx = Math.floor((0 - pooled.originX) / pooled.stepM);
    const lz = Math.floor((0 - pooled.originZ) / pooled.stepM);
    const ly = Math.floor((4 - pooled.minY) / pooled.stepY);
    assert.equal(
      getLayerLocal(pooled, lx, ly, lz),
      roofLayer,
      `LOD factor=${factor} pools subVoxels`,
    );
  }
};
assertSubVoxelPyramidPooling();

console.log('worldz3integration tests ok');
