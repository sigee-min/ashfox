import { testSurfaceCatalog } from './look';
import { surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlasCustom';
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
export const leafSpecies = records
  .filter((r) => r.value.leaf_blocks.length > 0)
  .flatMap((r) => r.value.tiles.map((tile) => tile.slice('leaf_'.length)));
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

export const terrainTiles = records
  .filter((r) => r.file.endsWith('/world/surface/terrain.ashfox'))
  .map((r) => r.value.tiles[0]!)
  .filter((id) => !id.startsWith('prop_') && id !== 'grass_top_tropical');
export const propRoles = records
  .flatMap((r) => r.value.tiles)
  .filter((id) => id.startsWith('prop_'));

export const terrainStrata = Object.fromEntries(
  records.flatMap(({ value }) => {
    if (!value.strata) return [];
    const [midLayer, deepLayer = midLayer] = value.strata;
    const topCap = value.tiles[0]!;
    return [[topCap, { topCap, midLayer: midLayer!, deepLayer: deepLayer! }] as const];
  }),
);
