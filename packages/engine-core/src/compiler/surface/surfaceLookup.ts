import type { RecordEntry } from '../../project/stdlib/records';
import type { ResolvedPbrMapSet } from '../../textures/surface/pbrPack';
export type WorldSurface = RecordEntry<'surface'> & {
  readonly boundary?: RecordEntry<'contact_profile'>['value']['boundary'];
  readonly family: import('../../../../library/sdk/spec/surface').SurfaceFamily;
  readonly porosity: number;
  readonly recipe: RecordEntry<'surface_texture' | 'leaf_cluster'> & {
    readonly value: {
      readonly pigment: RecordEntry<'palette_material'>['value'];
      readonly substrate?: import('../../textures/surface/surfaceField').RecipeInput;
    };
  };
  readonly pbrMaps?: ResolvedPbrMapSet;
};

import { SourceFailureError } from '../../project/source/failure';
import { choices, suggestionText } from '@ashfox/internal-contracts';
export type SurfaceCatalog = { readonly id: string; readonly surfaces: readonly WorldSurface[] };
const catalogs = new WeakMap<SurfaceCatalog['surfaces'], ReadonlyMap<string, WorldSurface>>();
const validateReferences = (record: WorldSurface, byName: ReadonlyMap<string, WorldSurface>) => {
  for (const field of ['side', 'border'] as const) {
    const id = record.value[field];
    if (id && !byName.has(id))
      throw new SourceFailureError([
        {
          file: record.file,
          code: 'surface.unknown',
          message: record.id + '.' + field + ' references unknown surface ' + id,
          ...choices(id, byName.keys(), 'surface'),
        },
      ]);
  }
};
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
  for (const record of world.surfaces) validateReferences(record, byName);
  return byName;
};
export const surfaceIndex = (world: SurfaceCatalog) => {
  let catalog = catalogs.get(world.surfaces);
  if (!catalog) {
    catalog = indexSurfaces(world);
    catalogs.set(world.surfaces, catalog);
  }
  return catalog;
};
export const surfaceOf = (world: SurfaceCatalog, id: string): WorldSurface => {
  const catalog = surfaceIndex(world);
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
