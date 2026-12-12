import assert from 'node:assert/strict';
import {
  ATLAS_SLOT_COUNT,
  ATLAS_POM_DEPTH_M,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { WORLD_SURFACE_LAYERS } from '../../src/export/targets/gltf/world/worldSurfaceLayers';
import { compileShowcaseWorld } from './showworld';
import { parseGlbJson, sha256 } from './worldgltf';

const compileSurfaceChunk = (id: string): Uint8Array => {
  const world = compileShowcaseWorld(id);
  const center = Math.floor(world.heightfield.chunksPerAxis / 2);
  return buildWorldChunkArtifact(world, center, center).glbBytes;
};

export const assertShowcaseSurfaceTable = (id: string): void => {
  const first = compileSurfaceChunk(id);
  const json = parseGlbJson(first) as {
    materials: {
      extras?: {
        ashfoxTerrainArray?: {
          layerCount: number;
          pomDepthM: readonly number[];
          layers: typeof WORLD_SURFACE_LAYERS;
        };
      };
    }[];
  };
  const tables = json.materials.flatMap((m) =>
    m.extras?.ashfoxTerrainArray ? [m.extras.ashfoxTerrainArray] : [],
  );
  assert.equal(tables.length, 1, `${id}: one terrain material owns the table`);
  const table = tables[0]!;
  assert.equal(table.layers.length, table.layerCount);
  assert.equal(table.layerCount, ATLAS_SLOT_COUNT);
  assert.deepEqual(table.layers, WORLD_SURFACE_LAYERS);
  assert.deepEqual(table.pomDepthM, ATLAS_POM_DEPTH_M);
  assert.equal(sha256(first), sha256(compileSurfaceChunk(id)), `${id}: deterministic GLB`);
};
