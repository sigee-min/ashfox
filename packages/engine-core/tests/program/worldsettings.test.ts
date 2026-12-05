import assert from 'node:assert/strict';
import {
  DEFAULT_ASHFOX_SETTINGS,
  buildTerrainPbrAtlas,
  buildWorldGltfBundle,
  compileWorld,
  parseWorldSource,
} from '../../src';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { paintPlanks } from '../../src/compiler/structure/tiles/tilePalette';

const WORLD_SRC = `ashfox 1
world settings_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 1; lakes = true; } }
  region basin { landform = continent; at = (0, 0); radius = 90; elevation = 4; climate = temperate; blend = 0; }
}
`;

const product = compileWorld(parseWorldSource(WORLD_SRC, 'settings_probe.ashfox'));

// 1. uvRotateGround = false vs true alters top-face UV orientations.
const rotMesh = buildVoxelRegionMesh(product, -32, -32, 64, 1);
const unrotMesh = buildVoxelRegionMesh(product, -32, -32, 64, 1, {
  settings: { blocks: { uvRotateGround: false } },
});
assert.notDeepEqual(Array.from(rotMesh.terrain.uvs), Array.from(unrotMesh.terrain.uvs));

// 2. buildWorldGltfBundle embeds continuous water settings extras and adjusts fallback clarity alpha.
const customWater = buildWorldGltfBundle(product, {
  water: { waveHeight: 1.6, clarity: 0.4, godRayStrength: 0.8 },
});
const glb = customWater.chunks[0]?.glbBytes;
assert.ok(glb && glb.byteLength > 20);
const jsonLen = new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true);
const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen))) as {
  materials?: {
    name?: string;
    pbrMetallicRoughness?: { baseColorFactor?: number[] };
    extras?: { ashfoxWater?: { waveHeight?: number; godRayStrength?: number; style?: string } };
  }[];
};
const waterMat = gltf.materials?.find((m) => m.name === 'world_water');
if (waterMat) {
  assert.equal(waterMat.extras?.ashfoxWater?.style, undefined);
  assert.equal(waterMat.extras?.ashfoxWater?.waveHeight, 1.6);
  assert.equal(waterMat.extras?.ashfoxWater?.godRayStrength, 0.8);
  const alpha = waterMat.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 0;
  assert.ok(Math.abs(alpha - 0.87) < 0.01, `expected clarity=0.4 -> alpha ~0.87, got ${alpha}`);
}

// 3. buildTerrainPbrAtlas reflects normalStrength override & preserves default fast path.
const defAtlas = buildTerrainPbrAtlas();
assert.equal(buildTerrainPbrAtlas({ blocks: { normalStrength: 0.35 } }), defAtlas);
const strongAtlas = buildTerrainPbrAtlas({ blocks: { normalStrength: 0.7 } });
assert.notEqual(strongAtlas.normalPng.length, 0);
assert.equal(
  Buffer.from(defAtlas.normalPng).equals(Buffer.from(strongAtlas.normalPng)),
  false,
  'overriding normalStrength alters atlas normal bytes',
);

// 4. Procedural structure tile builder stays capped and honors groundContrastMax.
const calmPlanks = paintPlanks('#9b734e', 3, 0, false, DEFAULT_ASHFOX_SETTINGS.blocks);
const vividPlanks = paintPlanks('#9b734e', 3, 0, false, {
  ...DEFAULT_ASHFOX_SETTINGS.blocks,
  groundContrastMax: 0.35,
});
assert.notDeepEqual(
  calmPlanks.map((x) => x.color),
  vividPlanks.map((x) => x.color),
);

console.log('worldsettings tests ok');
