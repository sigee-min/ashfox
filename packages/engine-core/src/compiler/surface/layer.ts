import {
  SURFACE_CLASSES,
  validPomDepth,
  type SurfaceTilePx,
} from '../../../../library/sdk/spec/surface';
import { tileSurfaceNormals } from '../../textures/surface/normals';
import type { AshfoxBlockSettings } from '../../settings';
import { bakePbrSurfaceTile, resolvePbrMapPack } from '../../textures/surface/pbrPack';
import { classifyMaterialSymmetry } from '../../textures/surface/materials/shared';
import { SourceFailureError } from '../../project/source/failure';
import type { SurfaceCatalog } from './surfaceLookup';
type Surface = SurfaceCatalog['surfaces'][number];
type OpticalClass = keyof typeof SURFACE_CLASSES;

const assertUnitField = (file: string, id: string, field: string, value: number | undefined) => {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.range',
        message: `${id}.${field} must be a finite number in [0, 1].`,
      },
    ]);
  }
};

export const resolveLayer = (indices: ReadonlyMap<string, number>, id: string) => {
  const index = indices.get(id);
  if (index === undefined) throw new Error('Missing collected surface ' + id);
  return index;
};

/** Validates and lowers one surface declaration into its typed physical descriptor. */
const lowerDescriptor = (record: Surface) => {
  const { value, recipe, id, file } = record;
  const { flags, material } = value;
  assertUnitField(file, id, 'porosity', value.porosity);
  const reliefDepthM = value.relief_depth ?? recipe.value.relief;
  if (!validPomDepth(reliefDepthM)) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.relief_depth',
        message: `${id} resolved texture relief must be a finite depth in metres within [0, 0.05].`,
      },
    ]);
  }
  const surfaceClass = flags.water
    ? 'glass'
    : flags.foliage
      ? 'foliage'
      : (material as OpticalClass);
  const spec = SURFACE_CLASSES[surfaceClass];
  return {
    surfaceClass,
    reliefDepthM,
    slopeStrength: recipe.value.slope_strength,
    roughness: value.roughness,
    porosity: value.porosity ?? spec.porosity,
    weatheringClass: spec.weatheringClass,
  };
};

// The same immutable binding supplies layer metadata, atlas identity and the bake.
const descriptors = new WeakMap<Surface, ReturnType<typeof lowerDescriptor>>();
export const resolveSurfaceDescriptor = (record: Surface) => {
  let descriptor = descriptors.get(record);
  if (!descriptor) {
    descriptor = lowerDescriptor(record);
    descriptors.set(record, descriptor);
  }
  return descriptor;
};

/** Resolves a surface record's PBR tile from validated map bytes or its procedural/leaf recipe. */
export const resolveSurfaceTile = (
  record: Surface,
  tilePx: SurfaceTilePx,
  blocks: AshfoxBlockSettings,
  descriptor: ReturnType<typeof lowerDescriptor>,
  masonryCap = false,
) => {
  const { recipe, value, pbrMaps } = record;
  const tile = pbrMaps
    ? resolvePbrMapPack(pbrMaps.bytes, tilePx, descriptor.reliefDepthM)
    : bakePbrSurfaceTile(
        { ...recipe.value, relief: descriptor.reliefDepthM },
        tilePx,
        blocks,
        value.material,
        masonryCap,
      );
  if (descriptor.roughness !== undefined) tile.roughness.fill(descriptor.roughness);
  return { ...tile, normals: tileSurfaceNormals(tile, descriptor.slopeStrength) };
};

export const layerMetadata = (record: Surface, indices: ReadonlyMap<string, number>) => {
  const { variation, border, connect, flags } = record.value;
  const descriptor = resolveSurfaceDescriptor(record);
  const symmetry =
    record.recipe.schema === 'leaf_cluster'
      ? 'directional'
      : classifyMaterialSymmetry(record.recipe.value.layers, record.value.material);
  return {
    surfaceClass: descriptor.surfaceClass,
    ...flags,
    ...(record.recipe.schema === 'leaf_cluster'
      ? { translucency: record.recipe.value.translucency }
      : {}),
    triplanar: record.value.tiling === 'world' && (flags.triplanar || symmetry !== 'directional'),
    variation: symmetry === 'directional' ? variation : 'none',
    connectClass: connect,
    borderLayer: border ? resolveLayer(indices, border) : -1,
    weatheringClass: descriptor.weatheringClass,
    reliefDepthM: descriptor.reliefDepthM,
    reliefSteps: record.value.relief_steps,
    reliefFadeStartM: record.value.relief_fade_start,
    reliefFadeEndM: record.value.relief_fade_end,
    patchScaleM: record.value.patch_scale,
    fillThreshold: record.value.fill_threshold,
    wetDarkening: record.value.wet_darkening,
    wetRoughnessFloor: record.value.wet_roughness_floor,
    wallCoating: record.value.wall_coating,
    porosity: descriptor.porosity,
  };
};
