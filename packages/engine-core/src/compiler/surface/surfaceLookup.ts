import type { RecordEntry } from '../../project/stdlib/records';
import type { ResolvedPbrMapSet } from '../../textures/surface/pbrPack';
export type WorldSurface = RecordEntry<'surface'> & {
  readonly recipe: RecordEntry<'surface_texture' | 'leaf_cluster'>;
  readonly pbrMaps?: ResolvedPbrMapSet;
};

import { SourceFailureError } from '../../project/source/failure';
import { choices, compareText, suggestionText } from '@ashfox/internal-contracts';
export type SurfaceCatalog = { readonly id: string; readonly surfaces: readonly WorldSurface[] };
const catalogs = new WeakMap<SurfaceCatalog['surfaces'], ReadonlyMap<string, WorldSurface>>();
const validateReferences = (record: WorldSurface, byName: ReadonlyMap<string, WorldSurface>) => {
  for (const field of ['side', 'opaque', 'pane_lod', 'border'] as const) {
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
/** True when a surface binds a `leaf_cluster` recipe with the `foliage` flag enabled. */
export const isLeafSurface = (record: WorldSurface): boolean =>
  record.recipe.schema === 'leaf_cluster' && record.value.flags.foliage;

/** Ensures a resolved surface can drive tree foliage; fails with source context otherwise. */
export const assertLeafSurface = (
  record: WorldSurface,
  ownerFile: string,
  subject: string,
): WorldSurface => {
  if (isLeafSurface(record)) return record;
  const reason =
    record.recipe.schema !== 'leaf_cluster'
      ? `recipe ${record.recipe.schema} (expected leaf_cluster)`
      : 'missing flags.foliage = true';
  throw new SourceFailureError([
    {
      code: 'surface.leaf',
      file: ownerFile,
      message: `${subject} cannot use surface ${record.id} (${record.file}): ${reason}`,
    },
  ]);
};

const bindings = new WeakMap<SurfaceCatalog['surfaces'], ReadonlyMap<string, string>>();
export const leafBindings = (surfaces: SurfaceCatalog['surfaces']) => {
  const cached = bindings.get(surfaces);
  if (cached) return cached;
  const map = new Map<string, string>();
  for (const record of surfaces) {
    const { value, id, file } = record;
    for (const name of value.leaf_blocks) {
      const block = name;
      if (!isLeafSurface(record) || map.has(block))
        throw new SourceFailureError([
          {
            code: 'surface.leaf',
            file,
            message:
              id +
              '.leaf_blocks requires unique blocks on a foliage leaf texture. Invalid binding ' +
              block,
          },
        ]);
      map.set(block, id);
    }
  }
  bindings.set(surfaces, map);
  return map as ReadonlyMap<string, string>;
};
const compareSurface = (a: WorldSurface, b: WorldSurface) =>
  compareText(a.file, b.file) || compareText(a.id, b.id);

const validateLeafOwnership = (
  byName: ReadonlyMap<string, WorldSurface>,
  leafMap: ReadonlyMap<string, string>,
) => {
  const conflicts = [...leafMap]
    .filter(([block, ownerId]) => {
      const target = byName.get(block);
      return target !== undefined && target.id !== ownerId;
    })
    .sort(([a], [b]) => compareText(a, b));
  if (conflicts.length === 0) return;
  throw new SourceFailureError(
    conflicts.map(([block, ownerId]) => {
      const owner = byName.get(ownerId)!;
      const target = byName.get(block)!;
      const [first, second] =
        compareSurface(owner, target) <= 0 ? [owner, target] : [target, owner];
      const match = target.id === block ? 'surface' : 'tile';
      return {
        code: 'surface.leaf',
        file: first.file,
        message:
          `Leaf block ${block} conflicts between ${first.id} (${first.file}) and ` +
          `${second.id} (${second.file}); ${match} ${block} must belong to the same surface owner.`,
      };
    }),
  );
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
  validateLeafOwnership(byName, leafBindings(world.surfaces));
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
