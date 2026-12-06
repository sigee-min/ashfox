import assert from 'node:assert/strict';
import { decodePngBase64Rgba } from '../../src/audit/raster/pngDecode';
import { buildStructureTileTextures } from '../../src/compiler/structure/mesh/atlas';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { atlasTileUvRect } from '../../src/export/targets/gltf/world/worldAtlas';
import { emitVillagePlinthGeometry } from '../../src/export/targets/gltf/world/worldPlinth';
import { resolveTerrainOrRoadCell } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { synthesizeProceduralTerrainTile } from '../../src/textures/procedural';
import { synthesizeProceduralStructureTile } from '../../src/textures/procedural/structure';

const EDGE_DELTA_LIMIT = 0.04;

interface EdgeDeltas {
  readonly uRgb: number;
  readonly vRgb: number;
  readonly uHeight: number;
  readonly vHeight: number;
}

const measureSurfaceEdgeDeltas = (
  size: number,
  rgba: Uint8Array,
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
  2,
  7,
);

const measuredReports: string[] = [];
for (const tileId of structureTiles) {
  const surf = synthesizeProceduralStructureTile(tileId, 128, 7);
  const d = measureSurfaceEdgeDeltas(surf.size, surf.rgba, surf.height);
  assert.ok(d.uRgb < EDGE_DELTA_LIMIT, `${tileId} u-RGB delta ${d.uRgb.toFixed(4)}`);
  assert.ok(d.vRgb < EDGE_DELTA_LIMIT, `${tileId} v-RGB delta ${d.vRgb.toFixed(4)}`);
  assert.ok(d.uHeight < EDGE_DELTA_LIMIT, `${tileId} u-height delta ${d.uHeight.toFixed(4)}`);
  assert.ok(d.vHeight < EDGE_DELTA_LIMIT, `${tileId} v-height delta ${d.vHeight.toFixed(4)}`);

  const tex = tileTextures[`struct_opaque_${tileId}`]!;
  assert.equal(tex.width, 128, `${tileId} repeating texture is 1x1 (128px)`);
  assert.equal(tex.height, 128, `${tileId} repeating texture is 1x1 (128px)`);
  const decodedBase = decodePngBase64Rgba(tex.pbr!.baseColorPngBase64!)!;
  const decodedMr = decodePngBase64Rgba(tex.pbr!.metallicRoughnessPngBase64!)!;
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
  const surf = synthesizeProceduralTerrainTile(tileId, 128);
  const d = measureSurfaceEdgeDeltas(surf.size, surf.rgba, surf.height);
  assert.ok(d.uRgb < EDGE_DELTA_LIMIT, `${tileId} u-RGB delta ${d.uRgb.toFixed(4)}`);
  assert.ok(d.vRgb < EDGE_DELTA_LIMIT, `${tileId} v-RGB delta ${d.vRgb.toFixed(4)}`);
  assert.ok(d.uHeight < EDGE_DELTA_LIMIT, `${tileId} u-height delta ${d.uHeight.toFixed(4)}`);
  assert.ok(d.vHeight < EDGE_DELTA_LIMIT, `${tileId} v-height delta ${d.vHeight.toFixed(4)}`);
  measuredReports.push(
    `${tileId}(uRgb=${d.uRgb.toFixed(4)},vRgb=${d.vRgb.toFixed(4)},uH=${d.uHeight.toFixed(4)},vH=${d.vHeight.toFixed(4)})`,
  );
}

// 3. Cobblestone <-> mossy_cobblestone share the exact Voronoi geometry & heightfield.
const cobble = synthesizeProceduralStructureTile('cobblestone', 128, 7);
const mossy = synthesizeProceduralStructureTile('mossy_cobblestone', 128, 7);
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
    const res = resolveTerrainOrRoadCell(2, 0.55, 0, { wx: x, wz: z, y: 8, seed: 42 });
    assert.equal(
      res.tile,
      'cobble_road',
      `road interior (${x},${z}) must be contiguous cobble_road`,
    );
  }
}

// 5. Village plinths emit full integer-period horizontal UVs [u0..u1] and 1m top-anchored courses.
const plinthBuf = createTerrainMeshBuffers();
emitVillagePlinthGeometry(
  {
    alias: 'house_plinth',
    center: [0, 0],
    footprint: [4.3, 3.4],
    facingDeg: 0,
    topY: 12,
    bottomY: 9.4,
    cornerBottoms: [9.4, 9.4, 10.6, 10.6],
  },
  plinthBuf,
  -32,
  -32,
  64,
);
assert.ok(plinthBuf.uvs.length >= 16, 'plinth emits quads');
const [ru0, rv0, ru1, rv1] = atlasTileUvRect('cobble_road');
const uSpan = ru1 - ru0;
const vSpan = rv1 - rv0;
let fullCourseCount = 0;
for (let q = 0; q < plinthBuf.uvs.length / 8; q += 1) {
  const b = q * 8;
  const qu0 = plinthBuf.uvs[b]!;
  const qu1 = plinthBuf.uvs[b + 4]!;
  assert.ok(Math.abs(qu0 - ru0) < 1e-6, `plinth quad ${q} starts at u0`);
  assert.ok(Math.abs(qu1 - ru1) < 1e-6, `plinth quad ${q} ends at full-period u1`);
  assert.ok(Math.abs(qu1 - qu0 - uSpan) < 1e-6, `plinth quad ${q} spans full integer U period`);
  const vMax = Math.max(
    plinthBuf.uvs[b + 1]!,
    plinthBuf.uvs[b + 3]!,
    plinthBuf.uvs[b + 5]!,
    plinthBuf.uvs[b + 7]!,
  );
  const vMin = Math.min(
    plinthBuf.uvs[b + 1]!,
    plinthBuf.uvs[b + 3]!,
    plinthBuf.uvs[b + 5]!,
    plinthBuf.uvs[b + 7]!,
  );
  if (Math.abs(vMax - vMin - vSpan) < 1e-6) fullCourseCount += 1;
}
assert.ok(fullCourseCount > 0, 'plinth wall upper courses span full 1m V period');

console.log(`seamtiling ok: ${measuredReports.join('; ')}`);
