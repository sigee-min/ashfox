import { rampFromProfile } from '../../textures/oklch';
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
import { surfaceIndex, surfaceOf, type SurfaceCatalog } from './surfaceLookup';
import type { WorldSurface } from './surfaceLookup';
export type { WorldSurface };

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
    resolvePbrMapPack(bytes, assertSurfaceTilePx(value.size), value.relief);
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

/** A block face can name a design or a tile published by a surface. */
export const surfaceBinding = (
  records: RecordRegistry,
  owner: RecordEntry<'block' | 'surface'>,
  id: string,
) => {
  const ref = { file: owner.file, span: owner.span, id };
  const surface = records.find('surface', ref);
  if (surface) return records.binding(surface);
  if (!id.includes('.') && records.all('surface').some((row) => row.value.tiles.includes(id)))
    return id;
  return records.binding(records.get('surface', ref));
};

const bindFamilies = (records: RecordRegistry) => {
  const families = records.all('material_family');
  const defaults = families.filter((row) => row.value.implicit);
  const bindings = new Map(
    families.map((row) => {
      const { file, span, value } = row;
      const weather = records.get('weather_response', { file, span, id: value.weather }).value;
      const pigment = records.get('palette_material', { file, span, id: value.pigment }).value;
      const family: WorldSurface['family'] = {
        id: records.binding(row),
        f0: value.f0 ?? 'albedo',
        clearcoat: value.coat,
        clearcoatRoughness: value.coat_roughness,
        microRoughnessAmp: value.micro_roughness,
        foliage: value.foliage,
        weatheringClass: weather.channel,
        response: [...weather.rgb, weather.roughness],
      };
      return [row, { family, pigment, porosity: value.porosity }] as const;
    }),
  );
  return ({ file, span, value }: RecordEntry<'surface'>) => {
    const row =
      value.material === undefined
        ? defaults.length === 1 && defaults[0]
        : records.get('material_family', { file, span, id: value.material });
    if (!row)
      throw new SourceFailureError([
        {
          file,
          code: 'surface.material',
          message: 'A surface without a material needs one implicit material family.',
        },
      ]);
    const binding = bindings.get(row)!;
    return value.pigment
      ? {
          ...binding,
          pigment: records.get('palette_material', { file, span, id: value.pigment }).value,
        }
      : binding;
  };
};

/** The one reading of a block's faces. An overhang on the side names what shows below it. */
export const blockFaces = (
  catalog: SurfaceCatalog,
  { surface, top = surface, bottom }: { surface: string; top?: string; bottom?: string },
) => {
  const side = surfaceOf(catalog, surface).value.side ?? surface;
  const under = surfaceOf(catalog, side).value.substrate;
  return { top, side, bottom: bottom ?? under ?? side, under };
};

type TextureRecord = RecordEntry<'surface_texture' | 'leaf_cluster'>;

const bindSubstrate = (
  record: RecordEntry<'surface'>,
  recipe: WorldSurface['recipe'],
  under: WorldSurface['recipe'] | undefined,
): WorldSurface['recipe'] => {
  const overhang =
    recipe.schema === 'surface_texture' &&
    recipe.value.layers.some((l) => l.kernel === 'overhang' && l.amount > 0);
  if (
    overhang !== !!under ||
    (under &&
      (under.schema !== 'surface_texture' ||
        under.value.source === 'pbr_maps' ||
        under.value.layers.some((l) => l.kernel === 'overhang')))
  )
    throw new SourceFailureError([
      {
        file: record.file,
        code: 'surface.substrate',
        message:
          record.id +
          ' requires a single non-recursive procedural substrate exactly when using overhang.',
      },
    ]);
  if (!under || under.schema !== 'surface_texture' || recipe.schema !== 'surface_texture')
    return recipe;
  return { ...recipe, value: { ...recipe.value, substrate: under.value } };
};

const bindSurface = (
  records: RecordRegistry,
  record: RecordEntry<'surface'>,
  family: WorldSurface['family'],
) => {
  const { side, border, substrate, finish, relief_pattern, contact } = record.value;
  const ref = (id: string) => ({ file: record.file, span: record.span, id });
  const coating = finish ? records.get('surface_finish', ref(finish)) : undefined;
  const pattern = relief_pattern ? records.get('relief_pattern', ref(relief_pattern)) : undefined;
  const touch = contact ? records.get('contact_profile', ref(contact)) : undefined;
  return {
    ...record,
    id: records.binding(record),
    boundary: touch?.value.boundary,
    value: {
      ...record.value,
      finish: coating && records.binding(coating),
      relief_pattern: pattern && records.binding(pattern),
      contact: touch && records.binding(touch),
      roughness: record.value.roughness ?? coating?.value.roughness,
      relief_depth: record.value.relief_depth ?? pattern?.value.depth,
      material: record.value.material && family.id,
      ...(side && { side: surfaceBinding(records, record, side) }),
      ...(substrate && { substrate: surfaceBinding(records, record, substrate) }),
      ...(border && { border: surfaceBinding(records, record, border) }),
    },
  };
};

export const resolveSurfaces = (
  records: RecordRegistry,
  pbrAssets?: ReadonlyMap<string, WorkspacePbrAsset>,
): readonly WorldSurface[] => {
  const recipes = new Map<TextureRecord, TextureRecord>();
  const resolveRecipe = <T extends TextureRecord>(record: T): T => {
    assertTexelGrid(record);
    const { profile, ramp } = record.value;
    if (profile === undefined) return record;
    if (
      ramp.length !== 1 ||
      (record.schema === 'surface_texture' && record.value.source === 'pbr_maps')
    )
      throw new SourceFailureError([
        {
          file: record.file,
          code: 'surface.recipe',
          message: record.id + ' needs a single procedural base colour with profile.',
        },
      ]);
    const design = records.get('ramp_profile', {
      file: record.file,
      id: profile,
      span: record.span,
      ...(!profile.includes('.') && { target: record.file }),
    });
    const recipe = {
      ...record,
      value: { ...record.value, profile: undefined, ramp: rampFromProfile(ramp[0]!, design.value) },
    };
    recipes.set(record, recipe);
    return recipe;
  };
  const resolvedMapsByTex = new Map<TextureRecord, ResolvedPbrMapSet>();
  for (const source of records.all('surface_texture')) {
    const rec = resolveRecipe(source);
    if (rec.value.source === 'pbr_maps') {
      resolvedMapsByTex.set(source, resolvePbrRecipeMaps(rec, pbrAssets));
    } else {
      validateProceduralRecipe(rec);
    }
  }
  for (const source of records.all('leaf_cluster')) {
    const { file, id, value } = resolveRecipe(source);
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
  }
  const materialOf = bindFamilies(records);
  const bindings = new Map(
    records.all('surface').map((record) => {
      const { family, pigment, porosity } = materialOf(record);
      const source = records.get(['leaf_cluster', 'surface_texture'], {
        file: record.file,
        id: record.value.texture,
        span: record.span,
      });
      const texture = recipes.get(source) ?? source;
      const recipe: WorldSurface['recipe'] = {
        ...texture,
        value: { ...texture.value, pigment },
      } as WorldSurface['recipe'];
      return [
        record,
        { family, recipe, porosity, pbrMaps: resolvedMapsByTex.get(source) },
      ] as const;
    }),
  );
  const surfaces = [...bindings].map(([record, { family, recipe, porosity, pbrMaps }]) => {
    const { substrate } = record.value;
    const under = substrate
      ? bindings.get(
          records.get('surface', { file: record.file, id: substrate, span: record.span }),
        )?.recipe
      : undefined;
    const resolved: WorldSurface = {
      ...bindSurface(records, record, family),
      family,
      porosity: record.value.porosity ?? porosity,
      recipe: bindSubstrate(record, recipe, under),
      pbrMaps,
    };
    resolveSurfaceDescriptor(resolved);
    return resolved;
  });
  surfaceIndex({ id: 'surfaces', surfaces });
  return surfaces;
};
