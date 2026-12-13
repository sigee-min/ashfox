import { appendOuterHorizonRings } from '../../src/export/targets/gltf/world/worldLodRing';
import { appendOceanExtension } from '../../src/export/targets/gltf/world/worldOceanMesh';
import { oceanColumn } from '../../src/export/targets/gltf/world/worldOceanBed';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { isWetColumn, WATER_FLUSH_OFFSET } from '../../src/export/targets/gltf/world/worldColumns';
import { unpackWaterDepth } from '../support/winding';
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

const ocean = (chunkSize: number, seaLevel: number, oceanFloor: number) => ({
  ...oddProd,
  source: { ...oddProd.source, terrain: { ...oddProd.source.terrain, edge: 'ocean' as const } },
  heightfield: {
    ...oddProd.heightfield,
    size: 20 * chunkSize,
    chunkSize,
    chunksPerAxis: 20,
    seaLevel,
    oceanFloor,
  },
});
const waterBuffers = () => ({
  ...createTerrainMeshBuffers(),
  colors: [],
  depth: [] as number[],
  cascade: [] as number[],
});

for (const [sea, floor, wet] of [
  [0.75, 0.6, true],
  [-0.25, -0.4, true],
  [0, -1, true],
  [0, 1, false],
] as const) {
  const product = ocean(4, sea, floor);
  const water = waterBuffers();
  appendOuterHorizonRings(product, { positions: [], entries: [], normals: [], indices: [], water });
  const { height, waterLevel } = oceanColumn(product, 106, 2);
  assert.equal(isWetColumn(height, waterLevel), wet);
  const threshold = height + WATER_FLUSH_OFFSET - 1e-4;
  assert.equal(isWetColumn(height, threshold - 1e-6), false);
  assert.equal(isWetColumn(height, threshold + 1e-6), true);
  const i = water.positions.findIndex(
    (x, j) => j % 3 === 0 && x === 104 && water.positions[j + 2] === 0,
  );
  assert.equal(i >= 0, wet);
  if (wet) {
    assert.ok(Math.abs(water.positions[i + 1]! - waterLevel) < 1e-5);
    assert.ok(
      Math.abs(unpackWaterDepth(water.depth[i / 3]!).depth - (waterLevel - height)) < 1 / 64,
    );
  }
}

for (const chunk of [3.3, 4]) {
  const water = waterBuffers();
  appendOceanExtension(ocean(chunk, 0, -10), water);
  const p = Float32Array.from(water.positions);
  const rays = 4 * 64;
  assert.equal(p.length, rays * 6);
  assert.equal(water.indices.length, rays * 6);
  const knots = new Set<string>();
  for (let i = 0; i < rays; i++) {
    const a = i * 2,
      b = (a + 2) % (2 * rays);
    knots.add([p[3 * a], p[3 * a + 2]].join(','));
    assert.deepEqual(water.indices.slice(i * 6, i * 6 + 6), [a, a + 1, b + 1, a, b + 1, b]);
  }
  assert.equal(knots.size, rays);
  for (let j = 0; j < water.indices.length; j += 3) {
    const a = water.indices[j]! * 3,
      b = water.indices[j + 1]! * 3,
      c = water.indices[j + 2]! * 3;
    const area =
      (p[b + 2]! - p[a + 2]!) * (p[c]! - p[a]!) - (p[b]! - p[a]!) * (p[c + 2]! - p[a + 2]!);
    assert.ok(area > 0);
  }
}
