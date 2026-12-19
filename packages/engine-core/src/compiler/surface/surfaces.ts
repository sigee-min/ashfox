import type { RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';
import { resolveSurfaceDescriptor } from './layer';
import { surfaceIndex } from './surfaceLookup';
import type { WorldSurface } from './surfaceLookup';
export type { WorldSurface };
export { resolveSurfaceDescriptor };
export const resolveSurfaces = (records: RecordRegistry): readonly WorldSurface[] => {
  for (const { file, id, value } of records.all('surface_texture')) {
    if (value.ramp.length < 2 || !value.layers.some((l) => l.amount > 0))
      throw new SourceFailureError([
        {
          file,
          code: 'surface.recipe',
          message: id + ' needs two or more colours and at least one positive layer weight.',
        },
      ]);
  }
  const leaves = new Set<string>();
  const textures = new Map(records.all('surface_texture').map((r) => [r.id, r.file]));
  for (const { file, id, value } of records.all('leaf_cluster')) {
    if (textures.has(id))
      throw new SourceFailureError([
        {
          file,
          code: 'surface.duplicate',
          message: 'Ambiguous texture ' + id + ' in ' + file + ' and ' + textures.get(id),
        },
      ]);
    if (value.ramp.length < 2)
      throw new SourceFailureError([
        {
          file,
          code: 'surface.leaf',
          message: id + ' requires at least two ramp colours.',
        },
      ]);
    if (value.accent !== 'none' && value.accent_ramp.length < 2)
      throw new SourceFailureError([
        {
          file,
          code: 'surface.leaf',
          message: id + ' accent ' + value.accent + ' requires at least two accent_ramp colours.',
        },
      ]);
    leaves.add(id);
  }
  const surfaces = records.all('surface').map((record) => {
    const id = record.value.texture;
    const schema = leaves.has(id.slice(id.indexOf('.') + 1)) ? 'leaf_cluster' : 'surface_texture';
    const resolved = { ...record, recipe: records.get(schema, { file: record.file, id }) };
    resolveSurfaceDescriptor(resolved);
    return resolved;
  });
  surfaceIndex({ id: 'surfaces', surfaces });
  return surfaces;
};
