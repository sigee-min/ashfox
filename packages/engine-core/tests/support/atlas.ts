import { testSurfaceCatalog } from './look';
import { surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlas';
import { bakeSurfaceTexture } from '../../src/textures/surface/kernel';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type BlockTilePx,
  type AshfoxSettingsOverride,
} from '../../src/settings';
export const testRecord = (id: string) => surfaceOf(testSurfaceCatalog, id);
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
const table = sourceTable(testSurfaceCatalog);
export const testLayer = table.index;
export const records = testSurfaceCatalog.surfaces.map((_, i) => testRecord(table.id(i)));
export const testArchTiles = records
  .filter((r) => r.value.flags.architecture)
  .flatMap((r) => r.value.tiles);
export const testSlotCount = records.length;
export const testSpec = table.draftSpec;
export const testRects = Float64Array.from(
  records.flatMap((_, i) => {
    const { cols, rows } = testSpec;
    const x = i % cols,
      y = Math.floor(i / cols);
    return [x / cols, y / rows, (x + 1) / cols, (y + 1) / rows];
  }),
);
export const testGlassLayer = testLayer('glass');

export const testTile = (id: string, size: BlockTilePx) =>
  bakeSurfaceTexture(testRecord(id).recipe.value, size);
export const testTiles = (size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx) =>
  new Map(
    records.flatMap((record) => {
      const tile = testTile(record.id, size);
      return record.value.tiles.map((id) => [id, tile] as const);
    }),
  );
export const testAtlas = (settings?: AshfoxSettingsOverride) => packSurfaceAtlas(records, settings);

export const testTable = table;

import type { TERRAIN_SURFACE_STRATA } from '../../src/export/targets/gltf/world/worldSurfaceTable';
export const terrainTiles = records
  .filter((r) => r.file.endsWith('/world/surface/terrain.ashfox'))
  .map((r) => r.value.tiles[0]!)
  .filter(
    (id) => !id.startsWith('prop_') && id !== 'grass_top_tropical',
  ) as (keyof typeof TERRAIN_SURFACE_STRATA)[];
export const propRoles = records
  .flatMap((r) => r.value.tiles)
  .filter((id) => id.startsWith('prop_'));
