import assert from 'node:assert/strict';
import { WORLD_BIOME_IDS, type WorldProduct } from '../../src/compiler/world/contract';
import type { TerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import {
  columnGridIndex,
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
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
        heightfield.biomes[skylight] = WORLD_BIOME_IDS.indexOf('snow_peak');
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

const topFacesAt = ({ positions, normals, uv1 }: TerrainMeshBuffers, x: number, z: number) => {
  assert.ok(uv1, 'terrain faces carry atlas layers');
  const faces = [];
  for (let i = 0; i < positions.length; i += 12) {
    if (normals[i + 1] !== 1) continue;
    const xs = [positions[i]!, positions[i + 3]!, positions[i + 6]!, positions[i + 9]!];
    const zs = [positions[i + 2]!, positions[i + 5]!, positions[i + 8]!, positions[i + 11]!];
    if (x <= Math.min(...xs) || x >= Math.max(...xs)) continue;
    if (z <= Math.min(...zs) || z >= Math.max(...zs)) continue;
    faces.push({
      height: positions[i + 1],
      layer: Math.round(uv1[(i / 3) * 2 + 1]! * 255),
    });
  }
  return faces;
};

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
      assert.notEqual(fine.tiles[0], fine.tiles[1], 'opening and neighboring tiles differ');
      if (mixed) {
        assert.equal(
          fine.heights[1],
          fine.heights[0],
          'road and opening share the reference height',
        );
        assert.equal(fine.flags[1], 2);
        assert.notEqual(fine.slots[1], fine.slots[0]);
      }

      const downsample = { mode: 'ceilMax', layerM: step, baseStepM: 1 } as const;
      const coarse = ensureChunkColumnScratch(null, 1);
      fillDownsampledColumnScratch(product, x, 0, step, 1, downsample, coarse);
      const openingHeight = Math.floor(fine.heights[0]! / step) * step;
      assert.equal(coarse.heights[0], openingHeight);
      assert.equal(coarse.flags[0], mixed ? openingFlag | 2 : openingFlag);
      assert.deepEqual(materialAt(coarse, 0), materialAt(fine, 0));

      // A whole 64 m chunk at an exact 2:1 or 4:1 ratio takes the fine-volume pooling path.
      const chunkX = x < 0 ? -product.heightfield.chunkSize : 0;
      const { terrain } = buildVoxelRegionMesh(
        product,
        chunkX,
        0,
        product.heightfield.chunkSize,
        step,
        {
          downsample,
        },
      );
      assert.deepEqual(
        topFacesAt(terrain, x + step / 2, step / 2),
        [{ height: openingHeight, layer: fine.tiles[0] }],
        `${step} m opening flag ${openingFlag}, mixed=${mixed}`,
      );
    }
  }
}
