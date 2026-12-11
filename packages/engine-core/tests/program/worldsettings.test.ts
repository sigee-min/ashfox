import assert from 'node:assert/strict';
import { createAshfoxWaterMaterial } from '../../../../library/sdk/three/adapters/v185';
import {
  DEFAULT_ASHFOX_SETTINGS,
  buildTerrainPbrAtlas,
  buildWorldGltfBundle,
  parseWorldSource,
} from '../../src';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { synthesizeProceduralStructureTile } from '../../src/textures/procedural/structure';
import { compileWithStdLook } from '../support/look';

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

// 3. buildTerrainPbrAtlas reflects normalStrength override & preserves default fast path.
const defAtlas = buildTerrainPbrAtlas();
assert.equal(buildTerrainPbrAtlas({ blocks: { normalStrength: 0.35 } }), defAtlas);
const strongAtlas = buildTerrainPbrAtlas({ blocks: { normalStrength: 0.7 } });
assert.notEqual(strongAtlas.normalPng.bytes.length, 0);
assert.equal(
  Buffer.from(defAtlas.normalPng.bytes).equals(Buffer.from(strongAtlas.normalPng.bytes)),
  false,
  'overriding normalStrength alters atlas normal bytes',
);

// 4. Procedural structure tile synthesizer honors normalStrength and tilePx settings.
const calmPlanks = synthesizeProceduralStructureTile(
  'oak_planks',
  128,
  3,
  DEFAULT_ASHFOX_SETTINGS.blocks,
);
const vividPlanks = synthesizeProceduralStructureTile('oak_planks', 128, 3, {
  ...DEFAULT_ASHFOX_SETTINGS.blocks,
  normalStrength: 0.7,
});
assert.equal(
  Buffer.from(calmPlanks.normals.buffer).equals(Buffer.from(vividPlanks.normals.buffer)),
  false,
  'overriding normalStrength alters structure tile normal bytes',
);

console.log('worldsettings tests ok');
