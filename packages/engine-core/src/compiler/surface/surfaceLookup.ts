import type { WorldSurface } from './surfaces';
import { SourceFailureError } from '../../project/source/failure';
import { choices, suggestionText } from '@ashfox/internal-contracts';
export type SurfaceCatalog = { readonly id: string; readonly surfaces: readonly WorldSurface[] };
const catalogs = new WeakMap<SurfaceCatalog['surfaces'], ReadonlyMap<string, WorldSurface>>();
const indexSurfaces = (world: SurfaceCatalog) => {
  const byName = new Map<string, WorldSurface>();
  for (const record of world.surfaces) {
    for (const key of new Set([record.id, ...record.value.tiles])) {
      const previous = byName.get(key);
      if (previous)
        throw new SourceFailureError([
          {
            code: 'surface.duplicate',
            file: record.file,
            message: 'Duplicate tile ' + key + ' in ' + previous.file + ' and ' + record.file,
          },
        ]);
      byName.set(key, record);
    }
  }
  return byName;
};
export const surfaceOf = (world: SurfaceCatalog, id: string): WorldSurface => {
  let catalog = catalogs.get(world.surfaces);
  if (!catalog) {
    catalog = indexSurfaces(world);
    catalogs.set(world.surfaces, catalog);
  }
  const record = catalog.get(id);
  if (record) return record;
  const details = choices(id, catalog.keys(), 'surface');
  throw new SourceFailureError([
    {
      ...details,
      code: 'surface.unknown',
      file: world.id,
      message: 'Unknown surface ' + id + suggestionText(id, details.suggestions ?? []),
    },
  ]);
};
