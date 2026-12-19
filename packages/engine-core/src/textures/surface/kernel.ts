import { bakeLeafCluster } from './leafCluster';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../settings';
import { bakeProceduralSurface } from '../procedural/noise';
import { type Texture, surfaceSampler } from './surfaceField';

export const bakeSurfaceTexture = (
  recipe: Texture,
  size: BlockTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  heightScale = 1,
) =>
  'shape' in recipe
    ? bakeLeafCluster(recipe, size)
    : bakeProceduralSurface(
        size,
        recipe.metallic,
        'surface',
        recipe.relief * heightScale,
        surfaceSampler(recipe, blocks),
      );
