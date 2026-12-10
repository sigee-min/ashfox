import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { decodePrimitive, parseGlb } from './blockglb';

// Verify non-divisible chunk_size stays strictly within chunk bounds at LOD2 (stepM = 4)
const oddUnit = parseWorldSource(
  `ashfox 1
world odd_extent {
  terrain { size = 260u; chunk_size = 130u; streaming = true; seed = 11; }
  region ridge { landform = continent; at = (0, 0); radius = 110; elevation = 48; climate = temperate; }
}`,
  'odd.ashfox',
);
const oddProd = compileTestWorld(oddUnit);
const oddLod2 = buildVoxelRegionMesh(oddProd, -130, -130, 130, 4);
for (let i = 0; i < oddLod2.terrain.positions.length; i += 3) {
  const px = oddLod2.terrain.positions[i]!;
  const pz = oddLod2.terrain.positions[i + 2]!;
  assert.ok(px >= -130 - 1e-4 && px <= 1e-4, `LOD2 x=${px} exceeded chunk [-130, 0]`);
  assert.ok(pz >= -130 - 1e-4 && pz <= 1e-4, `LOD2 z=${pz} exceeded chunk [-130, 0]`);
}
const oddParsed = parseGlb(buildWorldHorizonGlb(oddProd));
const oddNode = oddParsed.doc.nodes.find((n) => n.mesh === 0)!;
const oddMesh = decodePrimitive(oddParsed.doc, oddParsed.bin, oddNode, 0);
let [oMinX, oMaxX, oMinZ, oMaxZ] = [Infinity, -Infinity, Infinity, -Infinity];
for (let i = 0; i < oddMesh.positions.length; i += 3) {
  oMinX = Math.min(oMinX, oddMesh.positions[i]!);
  oMaxX = Math.max(oMaxX, oddMesh.positions[i]!);
  oMinZ = Math.min(oMinZ, oddMesh.positions[i + 2]!);
  oMaxZ = Math.max(oMaxZ, oddMesh.positions[i + 2]!);
}
assert.ok(oMinX <= -800 && oMaxX >= 800, 'outer horizon rings extend >= 800m');
assert.ok(oMinZ <= -800 && oMaxZ >= 800, 'outer horizon rings extend >= 800m');
assert.ok(
  Math.abs((oMinX + 130) % 130) < 0.15 && Math.abs((oMaxX - 130) % 130) < 0.15,
  'horizon X extent stays chunkSize-aligned',
);
assert.ok(
  Math.abs((oMinZ + 130) % 130) < 0.15 && Math.abs((oMaxZ - 130) % 130) < 0.15,
  'horizon Z extent stays chunkSize-aligned',
);
