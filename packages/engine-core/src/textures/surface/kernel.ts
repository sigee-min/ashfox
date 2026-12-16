import { bakeLeafCluster } from './leafCluster';
import type { BlockTilePx } from '../../settings';
import { bakeProceduralSurface } from '../procedural/noise';
import { type Texture, surfaceSampler } from './surfaceField';

export const bakeSurfaceTexture = (recipe: Texture, size: BlockTilePx) =>
  'shape' in recipe
    ? bakeLeafCluster(recipe, size)
    : bakeProceduralSurface(
        size,
        recipe.metallic,
        'surface',
        recipe.relief,
        surfaceSampler(recipe),
      );
