import { testSurfaceCatalog } from './look';
import { sourceTable, surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { packSurfaceAtlas } from '../../src/export/targets/gltf/world/worldAtlasCustom';
import type { AshfoxSettingsOverride } from '../../src/settings';

const table = sourceTable(testSurfaceCatalog);
export const testLayer = table.index;
const records = testSurfaceCatalog.surfaces.map((_, i) =>
  surfaceOf(testSurfaceCatalog, table.id(i)),
);
export const testSpec = table.draftSpec;
export const testAtlas = (settings?: AshfoxSettingsOverride) => packSurfaceAtlas(records, settings);
