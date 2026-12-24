import { isSurfaceTilePx } from '../../../../library/sdk/spec/surface';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';
import {
  resolveRelativePbrMapPath,
  type WorkspacePbrAsset,
} from '../../project/workspace/pbrAssets';
import {
  assertSurfaceTilePx,
  PbrPackValidationError,
  resolvePbrMapPack,
  type ResolvedPbrMapSet,
} from '../../textures/surface/pbrPack';
import { resolveSurfaceDescriptor } from './layer';
import { surfaceIndex } from './surfaceLookup';
import type { WorldSurface } from './surfaceLookup';
export type { WorldSurface };
export { resolveSurfaceDescriptor };

const assertTexelGrid = ({
  file,
  id,
  value,
}: RecordEntry<'surface_texture' | 'leaf_cluster'>): void => {
  if (!isSurfaceTilePx(value.size)) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.resolution',
        message: `${id}.size must be one of 16 | 32 | 64 | 128 | 256 | 512, received ${value.size}.`,
      },
    ]);
  }
};

const resolvePbrRecipeMaps = (
  record: RecordEntry<'surface_texture'>,
  pbrAssets: ReadonlyMap<string, WorkspacePbrAsset> | undefined,
): ResolvedPbrMapSet => {
  const { file, id, value } = record;
  if (!value.maps) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.pbr_maps',
        message: `${id} with source = pbr_maps requires maps = { albedo, normal, height, orm }.`,
      },
    ]);
  }
  if (!pbrAssets) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.pbr.missing',
        message: `${id} requires workspace PBR image assets for ${value.maps.albedo}.`,
      },
    ]);
  }
  const fields = ['albedo', 'normal', 'height', 'orm'] as const;
  const paths = {} as Record<(typeof fields)[number], string>;
  const bytes = {} as Record<(typeof fields)[number], Uint8Array>;
  const digests = {} as Record<(typeof fields)[number], string>;
  for (const field of fields) {
    let resolvedPath: string;
    try {
      resolvedPath = resolveRelativePbrMapPath(file, value.maps[field]);
    } catch (error) {
      throw new SourceFailureError([
        {
          file,
          code: 'surface.pbr.path',
          message: `${id}.maps.${field}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ]);
    }
    const asset = pbrAssets.get(resolvedPath);
    if (!asset) {
      throw new SourceFailureError([
        {
          file,
          code: 'surface.pbr.missing',
          message: `${id}.maps.${field} references missing PBR PNG asset: ${resolvedPath}.`,
        },
      ]);
    }
    paths[field] = asset.path;
    bytes[field] = asset.bytes;
    digests[field] = asset.sha256;
  }
  try {
    resolvePbrMapPack(bytes, assertSurfaceTilePx(value.size), value.relief, 1);
  } catch (error) {
    if (error instanceof PbrPackValidationError) {
      throw new SourceFailureError([
        {
          file,
          code: error.code.replace(/^pbr\./u, 'surface.pbr.'),
          message: `${id}: ${error.message}`,
        },
      ]);
    }
    throw error;
  }
  return Object.freeze({ paths, bytes, digests });
};

const validateProceduralRecipe = (record: RecordEntry<'surface_texture'>): void => {
  const { file, id, value } = record;
  if (value.maps !== undefined) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.source',
        message: `${id} with source = procedural must not specify maps.`,
      },
    ]);
  }
  if (
    value.seed === undefined ||
    value.roughness === undefined ||
    !value.ramp ||
    value.ramp.length < 2 ||
    !value.layers ||
    !value.layers.some((l) => l.amount > 0)
  ) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.recipe',
        message:
          id +
          ' needs seed, roughness, two or more colours and at least one positive layer weight.',
      },
    ]);
  }
};

export const resolveSurfaces = (
  records: RecordRegistry,
  pbrAssets?: ReadonlyMap<string, WorkspacePbrAsset>,
): readonly WorldSurface[] => {
  const resolvedMapsByTex = new Map<string, ResolvedPbrMapSet>();
  for (const rec of records.all('surface_texture')) {
    assertTexelGrid(rec);
    if (rec.value.source === 'pbr_maps') {
      resolvedMapsByTex.set(`${rec.file}#${rec.id}`, resolvePbrRecipeMaps(rec, pbrAssets));
    } else {
      validateProceduralRecipe(rec);
    }
  }
  const leaves = new Set<string>();
  const textures = new Map(records.all('surface_texture').map((r) => [r.id, r.file]));
  for (const record of records.all('leaf_cluster')) {
    const { file, id, value } = record;
    assertTexelGrid(record);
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
    const recipe = records.get(schema, { file: record.file, id });
    const pbrMaps =
      recipe.schema === 'surface_texture'
        ? resolvedMapsByTex.get(`${recipe.file}#${recipe.id}`)
        : undefined;
    const resolved: WorldSurface = pbrMaps ? { ...record, recipe, pbrMaps } : { ...record, recipe };
    resolveSurfaceDescriptor(resolved);
    return resolved;
  });
  surfaceIndex({ id: 'surfaces', surfaces });
  return surfaces;
};
