import { testSlotCount } from '../support/atlas';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { compileShowcaseWorld } from '../support/showworld';
import { parseGlbJson, sha256 } from '../support/worldgltf';
import { showcaseEntryNames } from '../support/showcasecache';

const source = sourceTable(testSurfaceCatalog);
const testLayers = source.layers;

const compileSurfaceChunk = (id: string) => {
  const world = compileShowcaseWorld(id);
  const center = Math.floor(world.heightfield.chunksPerAxis / 2);
  return buildWorldChunkArtifact(world, center, center);
};

const assertShowcaseSurfaceTable = (id: string): void => {
  const { glbBytes: first, surfaceIds } = compileSurfaceChunk(id);
  const json = parseGlbJson(first) as {
    materials: {
      extras?: {
        ashfoxTerrainArray?: {
          layerCount: number;
          pomDepthM: readonly number[];
          layers: typeof testLayers;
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
  assert.equal(table.layerCount, surfaceIds.length);
  assert.ok(surfaceIds.length > 0 && surfaceIds.length < testSlotCount);
  assert.deepEqual(surfaceIds, [...new Set(surfaceIds)].sort());
  const slots = surfaceIds.map(source.index);
  const expected = slots.map((slot) => {
    const layer = testLayers[slot]!;
    const borderLayer = slots.indexOf(layer.borderLayer);
    if (layer.borderLayer >= 0) assert.ok(borderLayer >= 0);
    return { ...layer, borderLayer };
  });
  assert.deepEqual(table.layers, expected);
  assert.deepEqual(
    table.pomDepthM,
    slots.map((slot) => source.pomDepthM[slot]),
  );
  assert.equal(sha256(first), sha256(compileSurfaceChunk(id).glbBytes), `${id}: deterministic GLB`);
};

for (const id of showcaseEntryNames('worlds')) assertShowcaseSurfaceTable(id);
