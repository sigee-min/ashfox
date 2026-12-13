import { leafPixels } from '../support/recipes';
import { testSurfaceCatalog } from '../support/look';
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
// 2. Slots 0..5 are byte-identical to the pre-expansion 64x32 sheet (backward compatible UVs).
const LEGACY_TILE_SHA = [
  '645967051144c845',
  'b650580eeb37d71d',
  'e530a7099f95d9da',
  '3e5a1db19949f115',
  'ea257d875bb4ce16',
  '6443329ac6caa2f9',
];
LEGACY_TILE_SHA.forEach((sha, slot) => {
  const digest = createHash('sha256').update(atlasTile(slot)).digest('hex');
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

console.log('Leaf recipe and structure tile parity verified');
