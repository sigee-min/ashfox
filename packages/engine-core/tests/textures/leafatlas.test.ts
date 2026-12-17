import { leafPixels } from '../support/recipes';
import { testSurfaceCatalog } from '../support/look';
import { decodePngBytesRgba } from '../../src';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlasCustom';
import { testRecord, leafSpecies, testTile } from '../support/atlas';
import { FOLIAGE_CUTOFF, FOLIAGE_MAX_LOD } from '../../../library/sdk/spec/foliage';
import { bakeStructureTile } from '../../src/compiler/structure/mesh/atlasTiles';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

assert.equal(leafSpecies.length, 16);

// 1. Every species bakes deterministically to 128x128 with binary alpha, transparent atlas border
// margins, dilated RGB/PBR channels, valid finite outward tangent normals, AO, and roughness.
const digests = new Set<string>();
for (const species of leafSpecies) {
  const tile = testTile('leaf_' + species, 128);
  const repeat = testTile('leaf_' + species, 128);
  assert.deepEqual(tile.rgba, repeat.rgba, `${species} rgba is seed-repeatable`);
  assert.deepEqual(tile.normals, repeat.normals, `${species} normals are seed-repeatable`);
  assert.deepEqual(tile.ao, repeat.ao, `${species} ao is seed-repeatable`);
  assert.deepEqual(tile.roughness, repeat.roughness, `${species} roughness is seed-repeatable`);
  assert.equal(tile.size, 128, `${species} tile edge is 128px`);
  assert.equal(tile.rgba.length, 128 * 128 * 4);
  assert.equal(tile.ao.length, 128 * 128);
  assert.equal(tile.roughness.length, 128 * 128);
  assert.ok(
    tile.normals && tile.normals.length === 128 * 128 * 3,
    `${species} has analytic normals`,
  );

  let opaque = 0;
  let normalTiltCount = 0;
  let minAo = 1;
  let maxAo = 0;
  let minX = 128;
  let maxX = -1;
  let minY = 128;
  let maxY = -1;
  const rowMin = new Int32Array(128).fill(-1);
  const rowMax = new Int32Array(128).fill(-1);
  const colMin = new Int32Array(128).fill(-1);
  const colMax = new Int32Array(128).fill(-1);
  for (let y = 0; y < 128; y += 1) {
    for (let x = 0; x < 128; x += 1) {
      const i = y * 128 + x;
      const a = tile.rgba[i * 4 + 3]!;
      assert.ok(a === 0 || a === 255, `${species} binary alpha at (${x},${y})`);
      if (x < 8 || x >= 120 || y < 8 || y >= 120) {
        assert.equal(a, 0, `${species} clean 8px transparent margin at (${x},${y})`);
      }
      if (a === 255) {
        opaque += 1;
        minAo = Math.min(minAo, tile.ao[i]!);
        maxAo = Math.max(maxAo, tile.ao[i]!);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (rowMin[y] === -1) rowMin[y] = x;
        rowMax[y] = x;
        if (colMin[x] === -1) colMin[x] = y;
        colMax[x] = y;
      } else {
        assert.ok(
          tile.rgba[i * 4]! + tile.rgba[i * 4 + 1]! + tile.rgba[i * 4 + 2]! > 0,
          `${species} dilated RGB at (${x},${y})`,
        );
      }
      const nx = tile.normals[i * 3]!;
      const ny = tile.normals[i * 3 + 1]!;
      const nz = tile.normals[i * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 0.05, `${species} unit normal`);
      assert.ok(nz > 0.3, `${species} outward tangent normal nz=${nz}`);
      if (Math.hypot(nx, ny) > 0.05) normalTiltCount += 1;
      assert.ok(tile.ao[i]! >= 0 && tile.ao[i]! <= 1, `${species} AO in [0,1]`);
      assert.ok(tile.roughness[i]! > 0 && tile.roughness[i]! <= 1, `${species} roughness in (0,1]`);
    }
  }
  const maxFlatRun = (profile: Int32Array, extreme: number) => {
    let best = 0;
    let cur = 0;
    for (let k = 0; k < profile.length; k += 1) {
      if (profile[k]! >= 0 && Math.abs(profile[k]! - extreme) <= 1) {
        cur += 1;
        if (cur > best) best = cur;
      } else {
        cur = 0;
      }
    }
    return best;
  };
  assert.ok(
    minX >= 8 && maxX < 120 && minY >= 8 && maxY < 120,
    `${species} silhouette inset >=8px`,
  );
  assert.ok(
    maxFlatRun(rowMin, minX) <= 24 &&
      maxFlatRun(rowMax, maxX) <= 24 &&
      maxFlatRun(colMin, minY) <= 16 &&
      maxFlatRun(colMax, maxY) <= 16,
    `${species} silhouette terminates in organic leaf tips without straight clipped edges`,
  );
  for (const [cx, cy] of [
    [minX, minY],
    [maxX, minY],
    [minX, maxY],
    [maxX, maxY],
  ] as const) {
    assert.equal(
      tile.rgba[(cy * 128 + cx) * 4 + 3],
      0,
      `${species} bounding box corner (${cx},${cy}) is transparent (no square card corner)`,
    );
  }
  const cov = opaque / (128 * 128);
  assert.ok(cov >= 0.25 && cov <= 0.88, `${species} coverage ${(cov * 100).toFixed(1)}%`);
  assert.ok(normalTiltCount > 500, `${species} has non-flat leaf blade normal relief`);
  assert.ok(maxAo - minAo > 0.15, `${species} has cavity AO variation`);
  digests.add(createHash('sha256').update(tile.rgba).digest('hex'));
}
assert.equal(digests.size, leafSpecies.length, 'every species leaf cluster is distinct');

// 2. Structure cutout tiles match the shared 128px leaf cluster generator bit-for-bit.
for (const species of leafSpecies) {
  const expected = leafPixels(species);
  const surf = bakeStructureTile(testSurfaceCatalog, 'leaf_' + species, 128);
  assert.deepEqual(surf.rgba, expected, `${species} structure tile matches shared 128px generator`);
}

// 3. Packed 128px atlas preserves mip alignment & cutoff coverage across levels 0..FOLIAGE_MAX_LOD.
const png = decodePngBytesRgba(
  packSurfaceAtlas(
    leafSpecies.map((id) => testRecord('leaf_' + id)),
    { blocks: { tilePx: 128 } },
  ).baseColorPng.bytes,
)!;
assert.equal(png.width, 512);
assert.equal(png.height, 512);

const blockSum = (data: Uint8Array, width: number, x: number, y: number, span: number) => {
  const sums = [0, 0, 0, 0];
  for (let j = 0; j < span; j += 1) {
    for (let i = 0; i < span; i += 1) {
      const off = 4 * ((y + j) * width + x + i);
      for (let c = 0; c < 4; c += 1) sums[c] = sums[c]! + data[off + c]!;
    }
  }
  return sums;
};

for (const species of leafSpecies) {
  const source = leafPixels(species);
  const slot = leafSpecies.indexOf(species);
  const originX = (slot % 4) * 128;
  const originY = Math.floor(slot / 4) * 128;
  for (let level = 0; level <= FOLIAGE_MAX_LOD; level += 1) {
    const span = 2 ** level;
    const gridN = 128 / span;
    let passed = 0;
    for (let gy = 0; gy < gridN; gy += 1) {
      for (let gx = 0; gx < gridN; gx += 1) {
        const actual = blockSum(
          png.rgba,
          png.width,
          originX + gx * span,
          originY + gy * span,
          span,
        );
        const expected = blockSum(source, 128, gx * span, gy * span, span);
        assert.deepEqual(actual, expected, `${species} mip ${level} (${gx},${gy}) has zero bleed`);
        if (gx === 0 || gx === gridN - 1 || gy === 0 || gy === gridN - 1) {
          if (span <= 8) {
            assert.equal(
              actual[3],
              0,
              `${species} mip ${level} border texel (${gx},${gy}) remains fully transparent`,
            );
          } else {
            assert.ok(
              actual[3]! < FOLIAGE_CUTOFF * 255 * span * span,
              `${species} mip ${level} border texel (${gx},${gy}) stays below cutout threshold`,
            );
          }
        }
        if (actual[3]! >= FOLIAGE_CUTOFF * 255 * span * span) passed += 1;
      }
    }
    const mipCov = passed / (gridN * gridN);
    assert.ok(
      mipCov >= 0.25 && mipCov <= 0.9,
      `${species} mip ${level} cutoff coverage ${(mipCov * 100).toFixed(1)}% stays stable`,
    );
  }
}

console.log(
  'leafatlas: 16-species 128px leaf clusters, channels, edges, and mip coverage verified',
);
