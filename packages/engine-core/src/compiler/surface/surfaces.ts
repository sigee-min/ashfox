import type { RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';
import { surfaceIndex } from './surfaceLookup';
import type { WorldSurface } from './surfaceLookup';
export type { WorldSurface };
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
  for (const { file, id, value } of records.all('leaf_texture')) {
    if (textures.has(id))
      throw new SourceFailureError([
        {
          file,
          code: 'surface.duplicate',
          message: 'Ambiguous texture ' + id + ' in ' + file + ' and ' + textures.get(id),
        },
      ]);
    const n = value.cluster_layout.length;
    if (
      value.ramp.length !== 6 ||
      ![1, 2, 4, 8, 16].includes(n) ||
      value.cluster_layout.some((row) => row.length !== n || !/^[dmlhgb.]+$/.test(row))
    )
      throw new SourceFailureError([
        {
          file,
          code: 'surface.leaf',
          message: id + ' requires a six-colour ramp and square power-of-two cluster.',
        },
      ]);
    leaves.add(id);
  }
  const surfaces = records.all('surface').map((record) => {
    const id = record.value.texture;
    const schema = leaves.has(id.slice(id.indexOf('.') + 1)) ? 'leaf_texture' : 'surface_texture';
    return { ...record, recipe: records.get(schema, { file: record.file, id }) };
  });
  surfaceIndex({ id: 'surfaces', surfaces });
  return surfaces;
};
