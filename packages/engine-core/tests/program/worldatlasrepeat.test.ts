import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildTerrainPbrAtlas } from '../../src/export/targets/gltf/world/worldAtlas';

const TILE_SIZES = [16, 32, 64] as const;
const PNG_KEYS = ['baseColorPng', 'metallicRoughnessPng', 'normalPng'] as const;
const BAKE_PAIRS = 15;
const firstBakes = new Map<number, readonly string[]>();

// Interleave the three non-default sizes on both passes of every double-bake.
// Compare every subsequent bake to the first, including across pairs, so a
// change as the optimizer warms up cannot become the next expected result.
for (let bake = 1; bake <= BAKE_PAIRS * 2; bake += 1) {
  for (const tilePx of TILE_SIZES) {
    const atlas = buildTerrainPbrAtlas({ blocks: { tilePx } });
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
  }
}

console.log(`worldatlasrepeat: ${BAKE_PAIRS * 2} interleaved bakes per tile size verified`);
