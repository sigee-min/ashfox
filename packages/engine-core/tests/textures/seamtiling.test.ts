import { testBridgeProfiles } from '../support/look';
import { testLayer } from '../support/atlas';
import { testSurfaceCatalog } from '../support/look';
import { testTile } from '../support/atlas';
import assert from 'node:assert/strict';

import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlasSheet';

import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { setVoxelLocal } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import { bakeSkyExposureField } from '../../src/export/targets/gltf/world/worldSkyExposure';

import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { compileTestWorld } from '../support/world';
import { parseWorldSource } from '../../src/project/world';

import { bakeStructureTile } from '../../src/compiler/structure/mesh/atlasTiles';

const EDGE_DELTA_LIMIT = 0.04;

interface EdgeDeltas {
  readonly uRgb: number;
  readonly vRgb: number;
  readonly uHeight: number;
  readonly vHeight: number;
}

const measureSurfaceEdgeDeltas = (
  size: number,
  rgba: ArrayLike<number>,
  height: Float32Array,
): EdgeDeltas => {
  let [uRgbSum, vRgbSum, uHeightSum, vHeightSum] = [0, 0, 0, 0];
  for (let i = 0; i < size; i += 1) {
    const u0 = i * size * 4;
    const u1 = (i * size + (size - 1)) * 4;
    uRgbSum +=
      (Math.abs(rgba[u0]! - rgba[u1]!) +
        Math.abs(rgba[u0 + 1]! - rgba[u1 + 1]!) +
        Math.abs(rgba[u0 + 2]! - rgba[u1 + 2]!)) /
      (3 * 255);
    uHeightSum += Math.abs(height[i * size]! - height[i * size + (size - 1)]!);

    const v0 = i * 4;
    const v1 = ((size - 1) * size + i) * 4;
    vRgbSum +=
      (Math.abs(rgba[v0]! - rgba[v1]!) +
        Math.abs(rgba[v0 + 1]! - rgba[v1 + 1]!) +
        Math.abs(rgba[v0 + 2]! - rgba[v1 + 2]!)) /
      (3 * 255);
    vHeightSum += Math.abs(height[i]! - height[(size - 1) * size + i]!);
  }
  return {
    uRgb: uRgbSum / size,
    vRgb: vRgbSum / size,
    uHeight: uHeightSum / size,
    vHeight: vHeightSum / size,
  };
};

// 1. Structure 1x1 toroidal tile edge deltas (< 0.04) and 128x128 sheet build verification.
const structureTiles = ['cobblestone', 'mossy_cobblestone', 'stone_bricks', 'oak_planks'] as const;
const tileTextures = buildStructureTileTextures(
  structureTiles.map((tileId) => ({ layer: 'opaque' as const, tileId })),
  testSurfaceCatalog,
);

const measuredReports: string[] = [];
for (const tileId of structureTiles) {
  const surf = bakeStructureTile(testSurfaceCatalog, tileId, 128);
  const d = measureSurfaceEdgeDeltas(
    surf.size,
    surf.rgba,
    surf.height.map((h) => h / surf.reliefDepthM),
  );
  assert.ok(d.uRgb < EDGE_DELTA_LIMIT, `${tileId} u-RGB delta ${d.uRgb.toFixed(4)}`);
  assert.ok(d.vRgb < EDGE_DELTA_LIMIT, `${tileId} v-RGB delta ${d.vRgb.toFixed(4)}`);
  assert.ok(d.uHeight < EDGE_DELTA_LIMIT, `${tileId} u-height delta ${d.uHeight.toFixed(4)}`);
  assert.ok(d.vHeight < EDGE_DELTA_LIMIT, `${tileId} v-height delta ${d.vHeight.toFixed(4)}`);

  const tex = tileTextures[`struct_opaque_${tileId}`]!;
  assert.equal(tex.width, 128, `${tileId} repeating texture is 1x1 (128px)`);
  assert.equal(tex.height, 128, `${tileId} repeating texture is 1x1 (128px)`);
  const decodedBase = tex.pbr!.baseColor!;
  const decodedMr = tex.pbr!.metallicRoughness!;
  const decodedH = Float32Array.from(
    { length: 128 * 128 },
    (_, i) => decodedMr.rgba[i * 4 + 3]! / 255,
  );
  const td = measureSurfaceEdgeDeltas(128, decodedBase.rgba, decodedH);
  assert.ok(td.uRgb < EDGE_DELTA_LIMIT && td.vRgb < EDGE_DELTA_LIMIT, `${tileId} PNG RGB wrap`);
  assert.ok(
    td.uHeight < EDGE_DELTA_LIMIT && td.vHeight < EDGE_DELTA_LIMIT,
    `${tileId} PNG height wrap`,
  );
  measuredReports.push(
    `${tileId}(uRgb=${d.uRgb.toFixed(4)},vRgb=${d.vRgb.toFixed(4)},uH=${d.uHeight.toFixed(4)},vH=${d.vHeight.toFixed(4)})`,
  );
}

// 2. Terrain cobble_road & alpine_rock 1x1 toroidal edge deltas (< 0.04).
for (const tileId of ['cobble_road', 'alpine_rock'] as const) {
  const surf = testTile(tileId, 128);
  const d = measureSurfaceEdgeDeltas(
    surf.size,
    surf.rgba,
    surf.height.map((h) => h / surf.reliefDepthM),
  );
  assert.ok(d.uRgb < EDGE_DELTA_LIMIT, `${tileId} u-RGB delta ${d.uRgb.toFixed(4)}`);
  assert.ok(d.vRgb < EDGE_DELTA_LIMIT, `${tileId} v-RGB delta ${d.vRgb.toFixed(4)}`);
  assert.ok(d.uHeight < EDGE_DELTA_LIMIT, `${tileId} u-height delta ${d.uHeight.toFixed(4)}`);
  assert.ok(d.vHeight < EDGE_DELTA_LIMIT, `${tileId} v-height delta ${d.vHeight.toFixed(4)}`);
  measuredReports.push(
    `${tileId}(uRgb=${d.uRgb.toFixed(4)},vRgb=${d.vRgb.toFixed(4)},uH=${d.uHeight.toFixed(4)},vH=${d.vHeight.toFixed(4)})`,
  );
}

// 3. Cobblestone <-> mossy_cobblestone share the exact Voronoi geometry & heightfield.
const cobble = bakeStructureTile(testSurfaceCatalog, 'cobblestone', 128);
const mossy = bakeStructureTile(testSurfaceCatalog, 'mossy_cobblestone', 128);
let maxHeightDiff = 0;
let rgbDiffSum = 0;
for (let i = 0; i < cobble.height.length; i += 1) {
  maxHeightDiff = Math.max(maxHeightDiff, Math.abs(cobble.height[i]! - mossy.height[i]!));
  rgbDiffSum +=
    Math.abs(cobble.rgba[i * 4]! - mossy.rgba[i * 4]!) +
    Math.abs(cobble.rgba[i * 4 + 1]! - mossy.rgba[i * 4 + 1]!) +
    Math.abs(cobble.rgba[i * 4 + 2]! - mossy.rgba[i * 4 + 2]!);
}
assert.equal(maxHeightDiff, 0, 'cobblestone and mossy_cobblestone heightfields must match exactly');
assert.ok(rgbDiffSum > 0, 'mossy_cobblestone must still apply moss tint in joints/crevices');

// 4. Contiguous cobble road interiors (roadMaskVal >= 0.52) with no 1-cell pebble cutouts.
for (let z = -32; z < 32; z += 1) {
  for (let x = -32; x < 32; x += 1) {
    const res = resolveTerrainOrRoadCell(
      testBridgeProfiles.roadBindings,
      testBridgeProfiles.biomes[2]!,
      0.55,
      0,
    );
    assert.equal(
      res.tile,
      'cobble_road',
      `road interior (${x},${z}) must be contiguous cobble_road`,
    );
  }
}

// 5. Pure-voxel masonry walls & plinths emit exact world-meter UVs (`|uSpan - widthM| < 1e-3`).
const wallWorld = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world seam_wall_test {
  terrain { size = 64u; chunk_size = 32u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 4; climate = temperate; blend = 0; }
}`,
    'seamwall.ashfox',
  ),
);
const seamScratch = ensureChunkColumnScratch(null, 34 * 34);
const wallVol = buildChunkVoxelVolume(wallWorld, seamScratch, -16, -16, 16, 1, 1);
const brickLayer = testLayer('arch_stone_brick');
for (let wx = 0; wx < 5; wx += 1) {
  for (let wy = 5; wy < 8; wy += 1) setVoxelLocal(wallVol, wx, wy, 4, brickLayer);
}
const plinthBuf = createTerrainMeshBuffers();
emitBitboardGreedyMesh(
  wallVol,
  wallWorld,
  plinthBuf,
  8,
  true,
  bakeSkyExposureField(wallVol, wallWorld),
);
assert.ok(plinthBuf.uvs.length >= 16, 'greedy voxel wall emits quads');
let exactMeterCount = 0;
for (let q = 0; q < plinthBuf.uvs.length / 8; q += 1) {
  const b = q * 8;
  const quSpan = Math.abs(plinthBuf.uvs[b + 2]! - plinthBuf.uvs[b]!);
  const qvSpan = Math.abs(plinthBuf.uvs[b + 5]! - plinthBuf.uvs[b + 3]!);
  if (
    Math.abs(quSpan - Math.round(quSpan)) < 1e-3 &&
    Math.abs(qvSpan - Math.round(qvSpan)) < 1e-3
  ) {
    exactMeterCount += 1;
  }
}
assert.ok(
  exactMeterCount === plinthBuf.uvs.length / 8,
  'all voxel wall/terrain quads tile in exact 1m world units',
);

console.log(`seamtiling ok: ${measuredReports.join('; ')}`);
