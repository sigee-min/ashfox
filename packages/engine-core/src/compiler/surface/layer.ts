import {
  SURFACE_CLASSES,
  validPomDepth,
  type SurfaceTilePx,
} from '../../../../library/sdk/spec/surface';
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
export const resolveSurfaceDescriptor = (record: Surface) => {
  const { value, recipe, id, file } = record;
  const { flags, material } = value;
  assertUnitField(file, id, 'porosity', value.porosity);
  assertUnitField(file, id, 'puddle_affinity', value.puddle_affinity);
  assertUnitField(file, id, 'height', value.height);
  if (value.relief_depth !== undefined && !validPomDepth(value.relief_depth)) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.relief_depth',
        message: `${id}.relief_depth must be a finite depth in metres within (0, 0.05].`,
      },
    ]);
  }
  const reliefDepthM = value.relief_depth ?? recipe.value.relief;
  if (!validPomDepth(reliefDepthM)) {
    throw new SourceFailureError([
      {
        file,
        code: 'surface.relief_depth',
        message: `${id} resolved texture relief must be a finite depth in metres within (0, 0.05].`,
      },
    ]);
  }
  // Keep legacy dimensionless `height` strictly distinct from metric `relief_depth`.
  const legacyHeightScale = value.relief_depth !== undefined ? 1 : (value.height ?? 1);
  const surfaceClass = flags.water
    ? 'glass'
    : flags.foliage
      ? 'foliage'
      : (material as OpticalClass);
  const spec = SURFACE_CLASSES[surfaceClass];
  return {
    surfaceClass,
    reliefDepthM,
    legacyHeightScale,
    porosity: value.porosity ?? spec.porosity,
    puddleAffinity: value.puddle_affinity ?? spec.puddleAffinity,
    weatheringClass: spec.weatheringClass,
  };
};

/** Resolves a surface record's PBR tile from validated map bytes or its procedural/leaf recipe. */
export const resolveSurfaceTile = (
  record: Surface,
  tilePx: SurfaceTilePx,
  blocks: AshfoxBlockSettings,
  descriptor = resolveSurfaceDescriptor(record),
  masonryCap = false,
) => {
  const { recipe, value, pbrMaps } = record;
  if (pbrMaps) {
    return resolvePbrMapPack(
      pbrMaps.bytes,
      tilePx,
      descriptor.reliefDepthM,
      descriptor.legacyHeightScale,
    );
  }
  const bakeScale = (descriptor.reliefDepthM * descriptor.legacyHeightScale) / recipe.value.relief;
  return bakePbrSurfaceTile(recipe.value, tilePx, blocks, bakeScale, value.material, masonryCap);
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
    triplanar: record.value.tiling === 'world' && (flags.triplanar || symmetry !== 'directional'),
    variation: symmetry === 'directional' ? variation : 'none',
    connectClass: connect,
    borderLayer: border ? resolveLayer(indices, border) : -1,
    weatheringClass: descriptor.weatheringClass,
    reliefDepthM: descriptor.reliefDepthM,
    legacyHeightScale: descriptor.legacyHeightScale,
    porosity: descriptor.porosity,
    puddleAffinity: descriptor.puddleAffinity,
  };
};
