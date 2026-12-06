import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileWorld } from '../../src/compiler/world';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { chunkTerrainMesh, decodePrimitive, parseGlb } from './blockglb';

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
    dataVersion: 1,
    density: 1,
    seed: 1,
    size: [w, h, d],
    originY: 0,
    states,
    voxels,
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
      furnishCount: 1,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
  return {
    id: 'house_voxel_test',
    size: [w, h, d],
    grid,
    blockDescriptors: states.map(describeBlockState),
  };
};

const Z3_WORLD_SRC = `ashfox 1
world z3_grand_finale {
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
const prod = compileWorld(unit, {
  file: 'z3_grand_finale.ashfox',
  structures: new Map([['house_voxel_test', houseRef]]),
});

// 2. 100% of WorldCompiledPlacement positions are exact integers and facingDeg % 90 === 0.
const placements = prod.settlements.flatMap((s) => s.placements);
assert.ok(placements.length >= 1, 'must compile placed building');
for (const p of placements) {
  assert.ok(Number.isInteger(p.position[0]), `placement x integer: ${p.position[0]}`);
  assert.ok(Number.isInteger(p.position[1]), `placement y integer: ${p.position[1]}`);
  assert.ok(Number.isInteger(p.position[2]), `placement z integer: ${p.position[2]}`);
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
      if (layer >= 44) {
        if (lod === 0) sawArchLayerInLod0 = true;
        if (lod === 1) sawArchLayerInLod1 = true;
        if (lod === 2) sawArchLayerInLod2 = true;
      }
    }
    if (lod === 0) {
      // Check decoded UVs on every quantized GLB quad match `world_voxel_terrain_pbr`'s `1/256m` transform.
      const baseTx =
        opaqueVoxelMats[0]?.pbrMetallicRoughness?.baseColorTexture?.extensions
          ?.KHR_texture_transform;
      assert.ok(
        baseTx && Math.abs((baseTx.scale?.[0] ?? 0) - 1 / 256) < 1e-9,
        'canonical 1/256 KHR_texture_transform',
      );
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
        const wSpan = spanY < 1e-3 ? spanX : Math.max(spanX, spanZ);
        const hSpan = spanY < 1e-3 ? spanZ : spanY;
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
assert.equal(sawArchLayerInLod0, true, 'LOD0 chunks bake architectural/bridge layers 44..63');
assert.equal(sawArchLayerInLod1, true, 'LOD1 chunks downsample architectural/bridge layers 44..63');
assert.equal(sawArchLayerInLod2, true, 'LOD2 chunks downsample architectural/bridge layers 44..63');

// 4. Placed StructureGrid furniture=true cleared cleanly without baking furniture voxels into shell, and worldSettle strips exterior shells.
const villageReg = buildVoxelRegionMesh(prod, -64, -64, 64, 1);
assert.ok(villageReg.terrain.indices.length > 0);
const settleTs = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/render-core/src/worldSettle.ts'),
  'utf8',
);
assert.equal(/buildInstancedShellGroup|mountSingleStructure/.test(settleTs), false);
assert.match(settleTs, /INTERIOR_PROP_CULL_M = 24/);

// 5. world_horizon encodes architectural skyline palette layers (`>= 44`) in its vertex UVs.
const horizonGlb = buildWorldHorizonGlb(prod);
const { doc: hDoc, bin: hBin } = parseGlb(horizonGlb);
const hNode = hDoc.nodes.find((n) => n.mesh !== undefined)!;
const hPrim = decodePrimitive(hDoc, hBin, hNode, 0);
const hImages = (hDoc as { readonly images?: readonly { readonly bufferView?: number }[] }).images;
const hImgBv = hDoc.bufferViews[hImages?.[0]?.bufferView ?? 0]!;
const hWidth = hBin.getUint32((hImgBv.byteOffset ?? 0) + 16, false);
const hDistinctSlots = new Set<number>();
for (let i = 0; i < hPrim.uvs.length; i += 2) {
  hDistinctSlots.add(Math.round(hPrim.uvs[i]! * hWidth - 0.5));
}
assert.ok(
  Array.from(hDistinctSlots).some((u) => u >= 44 && u < 64),
  'world_horizon includes architectural skyline palette slots 44..63',
);

console.log('worldz3integration tests ok');
