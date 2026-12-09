import assert from 'node:assert/strict';
import { WORLD_BIOME_IDS, type WorldProduct } from '../../src/compiler/world/contract';
import {
  columnGridIndex,
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { fillDownsampledColumnScratch } from '../../src/export/targets/gltf/world/worldPyramid';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const world = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world opening_material {
  terrain { size = 128u; chunk_size = 64u; chunk_quads = 64; seed = 9; hydrology { rivers = 0; lakes = false; } }
}`,
    'opening_material.ashfox',
  ),
);

const makeWorld = (step: number, mixed: boolean): WorldProduct => {
  const count = world.heightfield.heights.length;
  const heightfield = {
    ...world.heightfield,
    heights: new Float32Array(count).fill(3),
    biomes: new Uint8Array(count).fill(WORLD_BIOME_IDS.indexOf('tropical_rainforest')),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    riverMask: new Float32Array(count),
    waterLevel: new Float32Array(count).fill(-1e6),
    cavePortalMask: new Uint8Array(count),
  };
  for (let dz = 0; dz < step; dz += 1) {
    for (let dx = 0; dx < step; dx += 1) {
      const portal = columnGridIndex(heightfield, -step + dx + 0.5, dz + 0.5);
      const skylight = columnGridIndex(heightfield, dx + 0.5, dz + 0.5);
      if (dx === 0 && dz === 0) {
        heightfield.cavePortalMask[portal] = 1;
        heightfield.cavePortalMask[skylight] = 2;
        heightfield.riverMask[portal] = 0.2;
      } else if (mixed) {
        heightfield.roadMask[portal] = 1;
        heightfield.roadMask[skylight] = 1;
      }
    }
  }
  return { ...world, heightfield };
};

const materialAt = (columns: ChunkColumnScratch, i: number) => ({
  biome: columns.biomes[i],
  tile: columns.tiles[i],
  slot: columns.slots[i],
  key: columns.keys[i],
});

for (const step of [2, 4]) {
  for (const mixed of [false, true]) {
    const product = makeWorld(step, mixed);
    // Test the portal and skylight on opposite sides of a real chunk boundary.
    for (const [x, openingFlag] of [
      [-step, 1],
      [0, 4],
    ] as const) {
      const fine = ensureChunkColumnScratch(null, step ** 2);
      fillChunkColumnScratch(product, x, 0, 1, step, fine);
      assert.equal(fine.flags[0], openingFlag, 'the opening is off road');
      assert.notEqual(fine.slots[0], 0, 'a missing material must fail the test');
      if (openingFlag === 1) assert.notEqual(fine.tiles[0], 0);
      if (mixed) {
        assert.equal(
          fine.heights[1],
          fine.heights[0],
          'road and opening share the reference height',
        );
        assert.equal(fine.flags[1], 2);
        assert.notEqual(fine.slots[1], fine.slots[0]);
      }

      const coarse = ensureChunkColumnScratch(null, 1);
      fillDownsampledColumnScratch(
        product,
        x,
        0,
        step,
        1,
        { mode: 'ceilMax', layerM: step, baseStepM: 1 },
        coarse,
      );
      assert.equal(coarse.heights[0], Math.floor(fine.heights[0]! / step) * step);
      assert.equal(coarse.flags[0], mixed ? openingFlag | 2 : openingFlag);
      assert.deepEqual(materialAt(coarse, 0), materialAt(fine, 0));
    }
  }
}
