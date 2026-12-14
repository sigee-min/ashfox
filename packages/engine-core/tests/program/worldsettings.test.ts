import { testSurfaceCatalog } from '../support/look';
import { testAtlas } from '../support/atlas';

import { horizonDrawBudget } from '../../src/audit/world/horizonBudget';
import assert from 'node:assert/strict';
import { createAshfoxWaterMaterial } from '../../../../packages/library/sdk/three/adapters/v185';
import { DEFAULT_ASHFOX_SETTINGS, buildWorldGltfBundle, parseWorldSource } from '../../src';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';

import { bakeStructureTile } from '../../src/compiler/structure/mesh/tileBake';
import { compileWithStdLook } from '../support/look';
import { readGlbWaterVertices } from '../support/winding';

const WORLD_SRC = `ashfox 1
world settings_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 1; lakes = true; } }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 4; climate = temperate; blend = 0; }
}
`;

const product = compileWithStdLook(parseWorldSource(WORLD_SRC, 'settings_probe.ashfox'));

// 1. Default ground tiles stay world-aligned cleanly (single canonical UV orientation).
const baseMesh = buildVoxelRegionMesh(product, -32, -32, 64, 1);
assert.ok(baseMesh.terrain.uvs.length > 0);

// 2. buildWorldGltfBundle emits slim ashfoxWater extras ({ bodyIndex, flowSpeed }) and preserves
// godRayStrength & underwaterClarity through manifest water[] into Three.js uniforms.
const customWater = buildWorldGltfBundle(product, {
  water: { clarity: 0.4, godRayStrength: 1.35, underwaterClarity: 0.42 },
});
const glb = customWater.chunks[0]?.glbBytes;
assert.ok(glb && glb.byteLength > 20);
const jsonLen = new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true);
const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
  materials?: {
    name?: string;
    pbrMetallicRoughness?: { baseColorFactor?: number[] };
    extras?: { ashfoxWater?: Record<string, unknown> };
  }[];
};
const waterMat = gltf.materials?.find((m) => m.name === 'world_water');
if (waterMat) {
  assert.deepEqual(
    Object.keys(waterMat.extras?.ashfoxWater ?? {}).sort(),
    ['bodyIndex', 'flowSpeed'],
    'GLB ashfoxWater extras stay slim',
  );
  assert.equal(typeof waterMat.extras?.ashfoxWater?.bodyIndex, 'number');
  assert.equal(typeof waterMat.extras?.ashfoxWater?.flowSpeed, 'number');
  const alpha = waterMat.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 0;
  assert.ok(Math.abs(alpha - 0.87) < 0.01, `expected clarity=0.4 -> alpha ~0.87, got ${alpha}`);
}
const manifest = readWorldManifest(JSON.parse(customWater.manifestJson));
assert.ok(manifest.water && manifest.water.length > 0, 'manifest emits water[]');
for (const body of manifest.water!) {
  assert.equal(body.godRayStrength, 1.35, 'manifest preserves godRayStrength override');
  assert.equal(body.underwaterClarity, 0.42, 'manifest preserves underwaterClarity override');
}
const threeMat = createAshfoxWaterMaterial(new Set(), waterMat?.extras?.ashfoxWater, {
  resolved: manifest.water![0]!,
});
assert.equal(threeMat.uniforms.uGodRayStrength!.value, 1.35);
assert.equal(threeMat.uniforms.uUnderwaterClarity!.value, 0.42);
threeMat.dispose();

// 3. testAtlas reflects normalStrength override & matches explicit defaults.
const defAtlas = testAtlas();
assert.deepEqual(testAtlas({ blocks: { normalStrength: 0.35 } }), defAtlas);
const strongAtlas = testAtlas({ blocks: { normalStrength: 0.7 } });
assert.notEqual(strongAtlas.normalPng.bytes.length, 0);
assert.equal(
  Buffer.from(defAtlas.normalPng.bytes).equals(Buffer.from(strongAtlas.normalPng.bytes)),
  false,
  'overriding normalStrength alters atlas normal bytes',
);

// 4. Procedural structure tile synthesizer honors normalStrength and tilePx settings.
const calmPlanks = bakeStructureTile(
  testSurfaceCatalog,
  'oak_planks',
  128,
  DEFAULT_ASHFOX_SETTINGS.blocks,
);
const vividPlanks = bakeStructureTile(testSurfaceCatalog, 'oak_planks', 128, {
  ...DEFAULT_ASHFOX_SETTINGS.blocks,
  normalStrength: 0.7,
});
assert.equal(
  Buffer.from(calmPlanks.normals.buffer).equals(Buffer.from(vividPlanks.normals.buffer)),
  false,
  'overriding normalStrength alters structure tile normal bytes',
);

// 5. Water bodies sharing one resolved look merge into one water primitive per chunk LOD.
const makeWaterMergeWorld = (extra = ''): string => `ashfox 1
world merge_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 2; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 28; elevation = 24; climate = tundra; blend = 10; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}
`;

const readChunkWaterPrims = (glbBytes: Uint8Array, meshName = 'c_0_0_lod0_water') => {
  const len = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength).getUint32(
    12,
    true,
  );
  const doc = JSON.parse(new TextDecoder().decode(glbBytes.subarray(20, 20 + len))) as {
    materials?: {
      name?: string;
      extras?: { ashfoxWater?: { bodyIndex?: number } };
    }[];
    meshes?: { name?: string; primitives: { material?: number }[] }[];
  };
  const mesh = doc.meshes?.find((m) => m.name === meshName);
  assert.ok(mesh, `expected water mesh ${meshName}`);
  return mesh.primitives.map((p) => {
    const mat = doc.materials?.[p.material ?? -1];
    return { name: mat?.name, bodyIndex: mat?.extras?.ashfoxWater?.bodyIndex };
  });
};

// Control: 3 bodies with 3 distinct looks emit 3 distinct surface primitives in the same chunk.
const distinctProd = compileWithStdLook(
  parseWorldSource(makeWaterMergeWorld('  water river_2 { preset = swamp; }\n'), 'merge.ashfox'),
);
assert.equal(distinctProd.water.length, 3, 'merge fixture has river_1, river_2, sea');
const distinctGlb = buildWorldGltfBundle(distinctProd).chunks[0]!.glbBytes;
const distinctSurfaceBodies = readChunkWaterPrims(distinctGlb)
  .filter((p) => p.name === 'world_water')
  .map((p) => p.bodyIndex);
assert.deepEqual(distinctSurfaceBodies, [0, 1, 2], '3 distinct looks emit 3 surface draws');

// Partial merge: river_1 and river_2 share alpine_stream while sea keeps open_ocean -> 2 surface draws.
const sharedRiversProd = compileWithStdLook(
  parseWorldSource(makeWaterMergeWorld(), 'merge.ashfox'),
);
const sharedRiversGlb = buildWorldGltfBundle(sharedRiversProd).chunks[0]!.glbBytes;
const sharedRiverSurfaceBodies = readChunkWaterPrims(sharedRiversGlb)
  .filter((p) => p.name === 'world_water')
  .map((p) => p.bodyIndex);
assert.deepEqual(
  sharedRiverSurfaceBodies,
  [0, 2],
  'river_1 and river_2 sharing one look merge into one surface draw alongside sea',
);
const sharedRiverCascadeBodies = readChunkWaterPrims(sharedRiversGlb)
  .filter((p) => p.name === 'world_water_cascade')
  .map((p) => p.bodyIndex);
assert.deepEqual(
  sharedRiverCascadeBodies,
  [0],
  'river_1 and river_2 sharing one look also merge cascade draws',
);
assert.ok(
  readGlbWaterVertices(sharedRiversGlb, '_LOD2_water').length > 0,
  'multi-look chunk without cascade geometry still preserves _WATER_CASCADE vertex attribute',
);

// Full merge: all 3 water bodies share one resolved look -> 1 surface primitive across the chunk.
const unifiedLookProd = compileWithStdLook(
  parseWorldSource(makeWaterMergeWorld('  water { preset = deep_ocean; }\n'), 'merge.ashfox'),
);
assert.equal(unifiedLookProd.water.length, 3);
const unifiedBundle = buildWorldGltfBundle(unifiedLookProd);
const unifiedLookGlb = unifiedBundle.chunks[0]!.glbBytes;
const unifiedManifest = readWorldManifest(JSON.parse(unifiedBundle.manifestJson));
assert.equal(
  horizonDrawBudget(unifiedLookProd, unifiedManifest),
  3,
  'one look gets one surface slot and one cascade slot',
);
assert.equal(
  unifiedBundle.horizonDrawCalls,
  3,
  'three bodies with one look share a horizon surface draw and a cascade draw',
);
const unifiedSurfaceBodies = readChunkWaterPrims(unifiedLookGlb)
  .filter((p) => p.name === 'world_water')
  .map((p) => p.bodyIndex);
assert.deepEqual(
  unifiedSurfaceBodies,
  [0],
  'chunk with several water bodies sharing one look emits one water surface primitive',
);
assert.ok(readGlbWaterVertices(unifiedLookGlb).length > 0);

const pausedWorld = compileWithStdLook(
  parseWorldSource(
    makeWaterMergeWorld(
      '  water { preset = deep_ocean; }\n  water river_2 { flow_speed_scale = 2; }\n',
    ),
    'merge.ashfox',
  ),
);
const pausedBundle = buildWorldGltfBundle(pausedWorld, { water: { flowSpeed: 0 } });
const pausedManifest = readWorldManifest(JSON.parse(pausedBundle.manifestJson));
assert.equal(pausedManifest.waterFlowSpeed, 0);
assert.equal(horizonDrawBudget(pausedWorld, pausedManifest), 5, 'pausing keeps two manifest looks');
assert.equal(
  pausedBundle.horizonDrawCalls,
  5,
  'paused water keeps surface and cascade draws for both looks',
);

console.log('worldsettings tests ok');
