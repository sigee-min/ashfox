import { bakeLeaf } from './leaf';
import type { BlockTilePx } from '../../settings';
import { bakeProceduralSurface } from '../procedural/noise';
import { type Texture, surfaceSampler } from './surfaceField';

export const bakeSurfaceTexture = (recipe: Texture, size: BlockTilePx) =>
  'cluster_layout' in recipe
    ? bakeLeaf(recipe, size)
    : bakeProceduralSurface(
        size,
        recipe.metallic,
        'surface',
        recipe.relief,
        surfaceSampler(recipe),
      );
