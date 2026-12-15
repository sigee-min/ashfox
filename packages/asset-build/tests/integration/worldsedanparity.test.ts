import assert from 'node:assert/strict';
import { parseGlbContainer } from '@ashfox/engine-core';
import type { GltfDocument } from '../../../../packages/engine-core/src/export/targets/gltf/contract';
import { assertBundleParity } from './support/bundleparity';

const SEDAN_COUNT = 48;
// Keep every 2 × 4 support footprint on the level plain in one chunk.
const SEDAN_POIS = Array.from(
  { length: SEDAN_COUNT },
  (_, i) =>
    `  poi sedan_${i} { asset = parked_sedan; at = (${14 + (i % 8) * 3}, ${9 + Math.floor(i / 8) * 4}); }`,
).join('\n');

const WORLD_WITH_SEDAN = `ashfox 1
world sedan_vale {
  import "../structures/civil/bridge_arch.ashfox" as bridge_arch;
  import "../structures/civil/bridge_timber.ashfox" as bridge_timber;
  terrain { size = 128u; chunk_size = 64u; seed = 9; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
  region plain { landform = continent; at = (24, 20); radius = 100; blend = 4; elevation = 1; climate = temperate; }
  region isle { landform = island; at = (-36, -36); radius = 26; elevation = 64; climate = temperate; blend = 4; }
${SEDAN_POIS}
}`;

assertBundleParity('sedan_vale', WORLD_WITH_SEDAN, [])
  .then((artifacts) => {
    const hasSedanGroup = artifacts.some((artifact) => {
      if (!artifact.path.endsWith('.glb')) return false;
      const doc = parseGlbContainer<GltfDocument>(artifact.bytes)?.gltf;
      const sedan = doc?.nodes?.find((node) => node.name === 'inst_parked_sedan');
      const translations = sedan?.extensions?.EXT_mesh_gpu_instancing?.attributes.TRANSLATION;
      return translations !== undefined && doc?.accessors?.[translations]?.count === SEDAN_COUNT;
    });
    assert.ok(hasSedanGroup, 'parallel parity fixture exports all 48 sedans as one group');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
