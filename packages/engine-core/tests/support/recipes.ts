import { testSurfaceCatalog } from './look';
import { surfaceOf } from '../../src/compiler/surface/surfaceLookup';
import { bakeSurfaceTexture } from '../../src/textures/surface/kernel';
export const seededCatalog = (tile: string, seed: number) => {
  const target = surfaceOf(testSurfaceCatalog, tile);
  return {
    ...testSurfaceCatalog,
    surfaces: testSurfaceCatalog.surfaces.map((record) =>
      record === target && record.recipe.schema === 'surface_texture'
        ? { ...record, recipe: { ...record.recipe, value: { ...record.recipe.value, seed } } }
        : record,
    ),
  };
};
export const leafPixels = (species: string) =>
  bakeSurfaceTexture(surfaceOf(testSurfaceCatalog, 'leaf_' + species).recipe.value, 128).rgba;
