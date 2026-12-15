import { testLayer, testSlotCount } from '../support/atlas';
import { testAtlas, testTile, records } from '../support/atlas';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';

import { terrainAtlasSpec } from '../../src/export/targets/gltf/world/worldAtlasSpec';

const TILE_SIZES = [16, 32, 64] as const;
const PNG_KEYS = ['baseColorPng', 'metallicRoughnessPng', 'normalPng'] as const;
// Nightly includes standard files. Only the optimizer stress duration differs.
const BAKE_PAIRS = process.env.ASHFOX_TEST_TIER === 'standard' ? 2 : 15;
const firstBakes = new Map<number, readonly string[]>();

// Check physical height normalization after warm-up, not just equality between
// outputs: these four tiles exercise procedural, prop and both arch surface shapes.
const assertHeightBytes = (tilePx: (typeof TILE_SIZES)[number], png: Uint8Array): void => {
  const decoded = decodePngBytesRgba(png);
  assert.ok(decoded);
  const spec = terrainAtlasSpec(tilePx, testSlotCount);
  for (const tile of ['moss', 'prop_metal', 'arch_stone_brick', 'arch_neon_cyan']) {
    const slot = testLayer(tile);
    const x0 = (slot % spec.cols) * spec.slotPx + spec.gutterPx;
    const y0 = Math.floor(slot / spec.cols) * spec.slotPx + spec.gutterPx;
    const { height, reliefDepthM } = testTile(records[slot]!.id, tilePx);
    assert.equal(records[slot]!.recipe.value.relief, reliefDepthM, `${tile} POM depth`);
    const heightScale = 1 / reliefDepthM;
    for (let y = 0; y < tilePx; y += 1) {
      for (let x = 0; x < tilePx; x += 1) {
        const expected = Math.round(
          Math.max(0, Math.min(1, height[y * tilePx + x]! * heightScale)) * 255,
        );
        const actual: number = decoded.rgba[((y0 + y) * spec.width + x0 + x) * 4 + 3]!;
        assert.equal(actual, expected, `${tilePx}px ${tile} height (${x}, ${y})`);
      }
    }
  }
};

// Interleave the three non-default sizes on both passes of every double-bake.
// Compare every subsequent bake to the first, including across pairs, so a
// change as the optimizer warms up cannot become the next expected result.
for (let bake = 1; bake <= BAKE_PAIRS * 2; bake += 1) {
  for (const tilePx of TILE_SIZES) {
    const atlas = testAtlas({ blocks: { tilePx } });
    const hashes = PNG_KEYS.map((key) =>
      createHash('sha256').update(atlas[key].bytes).digest('hex'),
    );
    const expected = firstBakes.get(tilePx);
    if (!expected) {
      firstBakes.set(tilePx, hashes);
      continue;
    }
    for (const [index, key] of PNG_KEYS.entries()) {
      assert.equal(hashes[index], expected[index], `${tilePx}px bake ${bake}: ${key} PNG bytes`);
    }
    if (bake === BAKE_PAIRS * 2) assertHeightBytes(tilePx, atlas.metallicRoughnessPng.bytes);
  }
}

console.log(`worldatlasrepeat: ${BAKE_PAIRS * 2} interleaved bakes per tile size verified`);
