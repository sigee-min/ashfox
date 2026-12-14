import { leafPixels } from '../support/recipes';
import { testSurfaceCatalog } from '../support/look';
import { decodePngBytesRgba } from '../../src';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlas';
import { testRecord } from '../support/atlas';
import { FOLIAGE_CUTOFF, FOLIAGE_MAX_LOD } from '../../../library/sdk/spec/foliage';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  LEAF_SPECIES_IDS,
  leafStructureTileId,
} from '../../src/compiler/structure/tiles/treeBlocks';
import { LEAF_TILE_PX } from '../../src/textures/surface/leaf';
import { bakeStructureTile } from '../../src/compiler/structure/mesh/tile';
import { testTile } from '../support/atlas';
const atlasTile = (slot: number) => testTile(leafStructureTileId(LEAF_SPECIES_IDS[slot]!), 16).rgba;
// Pin visible colours and coverage independently of transparent padding.
const LEGACY_TILE_SHA = [
  '91c7d883f4e5a913',
  '045a6c2e7753a898',
  'dc6938f75b2777c4',
  '2f1a51da1479ac2b',
  '18c74f79f2735bcc',
  'ca77e7b9a0fd3c2e',
];
LEGACY_TILE_SHA.forEach((sha, slot) => {
  const visible = atlasTile(slot).slice();
  for (let i = 0; i < visible.length; i += 4) if (!visible[i + 3]) visible.fill(0, i, i + 3);
  const digest = createHash('sha256').update(visible).digest('hex');
  assert.equal(digest.slice(0, 16), sha, `${LEAF_SPECIES_IDS[slot]} legacy tile unchanged`);
});

// 3. Every tile: binary alpha, ~25-30% pores, dilated pore RGB, distinct pixels.
const digests = new Set<string>();
LEAF_SPECIES_IDS.forEach((species, slot) => {
  const tile = leafPixels(species);
  assert.deepEqual(atlasTile(slot), tile, `${species} atlas slot matches the shared generator`);
  let pores = 0;
  for (let i = 0; i < tile.length; i += 4) {
    assert.ok(tile[i + 3] === 0 || tile[i + 3] === 255, `${species} alpha is binary`);
    if (tile[i + 3] === 0) {
      pores += 1;
      assert.ok(tile[i]! + tile[i + 1]! + tile[i + 2]! > 0, `${species} pore RGB is dilated`);
    }
  }
  const ratio = pores / (LEAF_TILE_PX * LEAF_TILE_PX);
  assert.ok(ratio >= 0.22 && ratio <= 0.32, `${species} pore ratio ${ratio}`);
  digests.add(createHash('sha256').update(tile).digest('hex'));
});
assert.equal(digests.size, LEAF_SPECIES_IDS.length, 'every species tile is distinct');

// 4. Structure cutout tiles replay the exact leafBlockAtlas pixels (nearest upscale, binary alpha).
for (const species of LEAF_SPECIES_IDS) {
  const tile = leafPixels(species);
  for (const size of [16, 128] as const) {
    const surf = bakeStructureTile(testSurfaceCatalog, leafStructureTileId(species), size);
    const scale = size / LEAF_TILE_PX;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const src = (Math.floor(y / scale) * LEAF_TILE_PX + Math.floor(x / scale)) * 4;
        const dst = (y * size + x) * 4;
        for (let c = 0; c < 4; c += 1) {
          assert.equal(surf.rgba[dst + c], tile[src + c], `${species}@${size} (${x},${y})[${c}]`);
        }
      }
    }
  }
}

// Seasonal palettes share the same aligned mip footprint. Compare the actual
// encoded sheet against each isolated source, including every transparent pore.
const png = decodePngBytesRgba(
  packSurfaceAtlas(
    LEAF_SPECIES_IDS.map((id) => testRecord(leafStructureTileId(id))),
    { blocks: { tilePx: 16 } },
  ).baseColorPng.bytes,
)!;
const sample = (data: Uint8Array, width: number, x: number, y: number, span: number) => {
  const sums = [0, 0, 0, 0];
  for (let j = 0; j < span; j++)
    for (let i = 0; i < span; i++)
      for (let c = 0; c < 4; c++) sums[c] = sums[c]! + data[4 * ((y + j) * width + x + i) + c]!;
  return sums;
};
for (const species of LEAF_SPECIES_IDS) {
  const source = leafPixels(species);
  const slot = LEAF_SPECIES_IDS.indexOf(species);
  const u0 = ((slot % 4) * 16 + 0.5) / png.width,
    v0 = (Math.floor(slot / 4) * 16 + 0.5) / png.height;
  const u1 = u0 + 15 / png.width,
    v1 = v0 + 15 / png.height;
  const originX = Math.floor(u0 * png.width),
    originY = Math.floor(v0 * png.height);
  for (let level = 0; level <= FOLIAGE_MAX_LOD; level++) {
    const span = 2 ** level;
    for (const u of [u0, u0 * 0.25 + u1 * 0.75, u1])
      for (const v of [v0, (v0 + v1) / 2, v1]) {
        const x = Math.floor((u * png.width) / span) * span,
          y = Math.floor((v * png.height) / span) * span;
        const actual = sample(png.rgba, png.width, x, y, span);
        assert.deepEqual(
          actual,
          sample(source, LEAF_TILE_PX, x - originX, y - originY, span),
          species,
        );
        if (level === FOLIAGE_MAX_LOD)
          assert.ok(actual[3]! >= FOLIAGE_CUTOFF * 255 * span * span, species);
      }
  }
}

console.log('leafatlas: 64x64 16-species cutout leaf atlas and structure tile parity verified');
