import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  LEAF_ATLAS_COLS,
  LEAF_ATLAS_H,
  LEAF_ATLAS_ROWS,
  LEAF_ATLAS_W,
  LEAF_SPECIES_IDS,
  LEAF_TILE_PX,
  buildLeafBlockAtlas,
  rasterizeLeafSpeciesTile,
} from '../../src/textures/procedural/leafBlockAtlas';
import { leafStructureTileId } from '../../src/textures/procedural/leafStructureTiles';
import { synthesizeProceduralStructureTile } from '../../src/textures/procedural/structure';

// 1. 64x64 sheet: 4x4 grid of 16x16 tiles, one slot per canonical species.
assert.equal(LEAF_ATLAS_COLS * LEAF_TILE_PX, 64);
assert.equal(LEAF_ATLAS_ROWS * LEAF_TILE_PX, 64);
assert.equal(LEAF_SPECIES_IDS.length, LEAF_ATLAS_COLS * LEAF_ATLAS_ROWS);
assert.deepEqual(LEAF_SPECIES_IDS.slice(0, 6), [
  'oak',
  'birch',
  'conifer',
  'palm',
  'shrub',
  'berry',
]);
const atlas = buildLeafBlockAtlas();
assert.equal(atlas.width, LEAF_ATLAS_W);
assert.equal(atlas.height, LEAF_ATLAS_H);
assert.deepEqual(buildLeafBlockAtlas().rgba, atlas.rgba, 'atlas is deterministic');

const atlasTile = (slot: number): Uint8Array => {
  const out = new Uint8Array(LEAF_TILE_PX * LEAF_TILE_PX * 4);
  const [ox, oy] = [
    (slot % LEAF_ATLAS_COLS) * LEAF_TILE_PX,
    Math.floor(slot / LEAF_ATLAS_COLS) * LEAF_TILE_PX,
  ];
  for (let y = 0; y < LEAF_TILE_PX; y += 1) {
    const src = ((oy + y) * LEAF_ATLAS_W + ox) * 4;
    out.set(atlas.rgba.subarray(src, src + LEAF_TILE_PX * 4), y * LEAF_TILE_PX * 4);
  }
  return out;
};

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
  const tile = rasterizeLeafSpeciesTile(species);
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
  const tile = rasterizeLeafSpeciesTile(species);
  for (const size of [16, 128] as const) {
    const surf = synthesizeProceduralStructureTile(leafStructureTileId(species), size, 5);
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

console.log('leafatlas: 64x64 16-species cutout leaf atlas and structure tile parity verified');
