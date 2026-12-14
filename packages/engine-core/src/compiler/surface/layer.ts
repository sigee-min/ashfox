import { SURFACE_CLASSES } from '../../../../library/sdk/spec/surface';
import type { SurfaceCatalog } from './surfaceLookup';
type Surface = SurfaceCatalog['surfaces'][number];
type OpticalClass = keyof typeof SURFACE_CLASSES;
export const resolveLayer = (indices: ReadonlyMap<string, number>, id: string) => {
  const index = indices.get(id);
  if (index === undefined) throw new Error('Missing collected surface ' + id);
  return index;
};

export const layerMetadata = (record: Surface, indices: ReadonlyMap<string, number>) => {
  const { material, variation, border, connect } = record.value;
  const { flags } = record.value;
  const surfaceClass = flags.water
    ? 'glass'
    : flags.foliage
      ? 'foliage'
      : (material as OpticalClass);
  return {
    surfaceClass,
    ...flags,
    triplanar: flags.triplanar && record.value.tiling === 'world',
    variation,
    connectClass: connect,
    borderLayer: border ? resolveLayer(indices, border) : -1,
    weatheringClass: SURFACE_CLASSES[surfaceClass].weatheringClass,
  };
};
